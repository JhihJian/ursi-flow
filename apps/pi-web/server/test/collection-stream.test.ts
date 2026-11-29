import assert from 'node:assert/strict'
import http from 'node:http'
import test, { type TestContext } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApiHandler } from '../src/http/router.ts'
import {
  detachRuntime,
  flushChanges,
  removeEntity,
  syncProcessRuntimes,
  syncRuntime,
  type RuntimeSnapshot,
} from '../src/sessions/registry.ts'
import '../src/sessions/routes.ts'

/**
 * 集合流走真实 HTTP：处理器持有响应对象，进程内直接调不到。
 * 每个用例起一个只挂 API 的服务，用 fetch 读 SSE。
 */

function startServer() {
  const api = createApiHandler()
  const server = http.createServer((req, res) => {
    void api(req, res, new URL(req.url ?? '/', 'http://x').pathname).catch(() => res.destroy())
  })
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections()
            server.close(() => done())
          }),
      })
    })
  })
}

const snap = (id: string, homePath = '/pi'): RuntimeSnapshot => ({
  sessionId: id,
  kind: 'chat',
  homePath,
  filePath: `${homePath}/sessions/${id}.jsonl`,
  cwd: '/demo/alpha',
  toState: 'ready',
  instanceId: `inst-${id}`,
})

type Frame = { type: string; [key: string]: any }

function openStream(url: string): Promise<{ next: () => Promise<Frame>; close: () => void }> {
  const queued: Frame[] = []
  const waiting: Array<(frame: Frame) => void> = []
  let buffer = ''
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      try {
        assert.equal(res.statusCode, 200)
        assert.match(String(res.headers['content-type'] ?? ''), /text\/event-stream/)
      } catch (error) {
        reject(error)
        req.destroy()
        return
      }
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        buffer += chunk
        for (;;) {
          const at = buffer.indexOf('\n\n')
          if (at < 0) break
          const block = buffer.slice(0, at)
          buffer = buffer.slice(at + 2)
          const line = block.split('\n').find((item) => item.startsWith('data: '))
          if (!line) continue
          const frame = JSON.parse(line.slice(6)) as Frame
          const deliver = waiting.shift()
          if (deliver) deliver(frame)
          else queued.push(frame)
        }
      })
      resolve({
        next: () => (queued.length ? Promise.resolve(queued.shift()!) : new Promise((done) => waiting.push(done))),
        close: () => req.destroy(),
      })
    })
    req.on('error', () => undefined)
  })
}

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-web-stream-'))
  process.env.PI_WEB_STATE = dir
  writeFileSync(join(dir, 'homes.json'), JSON.stringify({ homes: [] }))
  const { createSessionService } = await import('../src/sessions/service.ts')
  const { setSessionService } = await import('../src/sessions/routes.ts')
  setSessionService(await createSessionService())
  const server = await startServer()
  t.after(async () => {
    await server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return server.url
}

test('连接即推快照；之后的变化按 upserted 与 removed 推', async (t) => {
  const url = await setup(t)
  const present = syncRuntime(snap('stream-present'))
  flushChanges()
  const stream = await openStream(`${url}/api/sessions/events`)
  t.after(() => stream.close())

  const snapshot = await stream.next()
  assert.equal(snapshot.type, 'snapshot')
  assert.equal(snapshot.reason, 'connected')
  const sessions = snapshot.sessions as Array<{ id: string; state: string }>
  assert.ok(sessions.some((item) => item.id === present.id && item.state === 'ready'))

  const added = syncRuntime(snap('stream-added'))
  const upserted = await stream.next()
  assert.equal(upserted.type, 'upserted')
  assert.deepEqual((upserted.sessions as Array<{ id: string }>).map((item) => item.id), [added.id])
  assert.ok((upserted.revision as number) > (snapshot.revision as number))

  removeEntity(added.id)
  const removed = await stream.next()
  assert.equal(removed.type, 'removed')
  assert.deepEqual(removed.ids, [added.id])
  detachRuntime(present.id, 'inst-stream-present')
})

test('带 ?home= 的连接只收该作用域：快照只含它，别的 home 的变化不推', async (t) => {
  const url = await setup(t)
  const mkHome = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    writeFileSync(join(dir, 'settings.json'), '{}')
    return dir
  }
  const mineDir = mkHome('pi-web-mine-')
  const otherDir = mkHome('pi-web-other-')
  t.after(() => {
    rmSync(mineDir, { recursive: true, force: true })
    rmSync(otherDir, { recursive: true, force: true })
  })
  syncProcessRuntimes([
    {
      sessionId: 'scope-mine',
      fact: { instanceId: 'process:h:1:scope-mine', origin: 'process', host: 'h', pid: 1, status: 'idle', updatedAt: 10 },
      hint: { homePath: mineDir, sessionFile: `${mineDir}/sessions/scope-mine.jsonl`, cwd: '/demo/alpha' },
    },
    {
      sessionId: 'scope-other',
      fact: { instanceId: 'process:h:1:scope-other', origin: 'process', host: 'h', pid: 1, status: 'idle', updatedAt: 10 },
      hint: { homePath: otherDir, sessionFile: `${otherDir}/sessions/scope-other.jsonl`, cwd: '/demo/alpha' },
    },
  ])

  const stream = await openStream(`${url}/api/sessions/events?home=${encodeURIComponent(mineDir)}`)
  t.after(() => stream.close())
  const snapshot = await stream.next()
  assert.equal(snapshot.type, 'snapshot')
  assert.deepEqual((snapshot.sessions as Array<{ id: string }>).map((item) => item.id), ['scope-mine'])

  syncRuntime(snap('scope-other-2', otherDir))
  syncRuntime(snap('scope-mine-2', mineDir))
  const frame = await stream.next()
  assert.equal(frame.type, 'upserted')
  assert.deepEqual((frame.sessions as Array<{ id: string }>).map((item) => item.id), ['scope-mine-2'])

  removeEntity('scope-other-2')
  removeEntity('scope-mine-2')
  const removed = await stream.next()
  assert.equal(removed.type, 'removed')
  assert.deepEqual(removed.ids, ['scope-mine-2'])
  syncProcessRuntimes([])
})
