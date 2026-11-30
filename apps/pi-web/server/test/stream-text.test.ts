import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import test from 'node:test'
import { createStaticHandler } from '../src/http/static.ts'
import { createSessionService } from '../src/sessions/service.ts'
import { defaultTelemetry, type PiSession } from '../src/sessions/registry.ts'
import { HomeError } from '../src/shared/pi-home.ts'

function makeSession(filePath: string | null): PiSession {
  return {
    id: 'test-session-id',
    identitySource: 'header',
    origin: { kind: 'home', homeId: 'h1', homePath: '/tmp' },
    kind: 'cli',
    parentFile: null,
    persistence: filePath ? 'file' : 'memory',
    filePath,
    cwd: '/tmp',
    title: null,
    firstMessage: null,
    latestMessage: null,
    telemetry: defaultTelemetry(),
    disk: null,
    state: 'discovered',
    stateSince: Date.now(),
    error: null,
    runtimes: [],
    model: null,
    queue: 0,
    interactions: 0,
    execution: null,
    profileRevision: 0,
    originated: null,
    seenAt: Date.now(),
  }
}

async function runHttp(handler: (res: http.ServerResponse) => Promise<void>): Promise<{
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}> {
  const server = http.createServer((_req, res) => {
    void handler(res).catch((error) => {
      if (res.headersSent) {
        res.destroy()
        return
      }
      const status = error instanceof HomeError ? error.status : 500
      const code = error instanceof HomeError ? error.code : 'internal'
      const message = error instanceof Error ? error.message : String(error)
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code, message } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  try {
    return await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${address.port}/`, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      })
      req.on('error', reject)
    })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('streamText：文件不存在时返回 404 session_absent，不崩溃也不写 200', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-stream-missing-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const service = await createSessionService()
  const missing = join(dir, 'missing.jsonl')

  const result = await runHttp((res) => service.streamText(makeSession(missing), res, 'gzip, deflate'))
  assert.equal(result.status, 404)
  const payload = JSON.parse(result.body.toString('utf8')) as { error?: { code?: string } }
  assert.equal(payload.error?.code, 'session_absent')
})

test('streamText：未落盘会话返回 409 session_memory_only', async () => {
  const service = await createSessionService()
  const result = await runHttp((res) => service.streamText(makeSession(null), res, 'gzip'))
  assert.equal(result.status, 409)
  const payload = JSON.parse(result.body.toString('utf8')) as { error?: { code?: string } }
  assert.equal(payload.error?.code, 'session_memory_only')
})

test('streamText：正常文件支持 gzip 与明文流式转换', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-stream-ok-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'ok.jsonl')
  await writeFile(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'test-session-id', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp' }),
      JSON.stringify({ type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
    ].join('\n') + '\n',
  )
  const service = await createSessionService()

  const gzipped = await runHttp((res) => service.streamText(makeSession(file), res, 'gzip, deflate'))
  assert.equal(gzipped.status, 200)
  assert.equal(gzipped.headers['content-encoding'], 'gzip')
  const decoded = gunzipSync(gzipped.body).toString('utf8')
  assert.match(decoded, /"type":"session"/)
  assert.match(decoded, /"text":"hi"/)

  const plain = await runHttp((res) => service.streamText(makeSession(file), res, ''))
  assert.equal(plain.status, 200)
  assert.equal(plain.headers['content-encoding'], undefined)
  assert.equal(plain.body.toString('utf8'), decoded)
})

test('createStaticHandler：正常文件返回 200，文件与兜底都缺失时返回 404 不崩溃', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-static-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'hello.txt'), 'ok')

  const serve = createStaticHandler(dir)
  const server = http.createServer((req, res) => {
    void serve(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const fetchPath = (path: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      http.get(`http://127.0.0.1:${address.port}${path}`, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      }).on('error', reject)
    })

  const hit = await fetchPath('/hello.txt')
  assert.equal(hit.status, 200)
  assert.equal(hit.body, 'ok')

  const miss = await fetchPath('/missing.txt')
  assert.equal(miss.status, 404)
})
