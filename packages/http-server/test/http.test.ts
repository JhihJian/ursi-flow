import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createStaticHandler, readBody, readJsonBody, sendError, sendJson } from '../src/index.ts'

/** 发一条不做路径规范化的原始请求：测越界防护时 `fetch` 会替我们抹掉 `..`。 */
function rawStatus(base: string, rawPath: string): Promise<number> {
  const url = new URL(base)
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: url.hostname, port: url.port, path: rawPath, method: 'GET' },
      (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode ?? 0))
      },
    )
    request.on('error', reject)
    request.end()
  })
}

/** 起一个真服务，用真 HTTP 客户端测，避免手搓 req/res 假对象。 */
async function withServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
  run: (base: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => void handler(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    await run(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('sendJson 统一 no-store 与 Content-Length', async () => {
  await withServer(
    async (_req, res) => sendJson(res, 201, { ok: true }),
    async (base) => {
      const response = await fetch(base)
      assert.equal(response.status, 201)
      assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await response.json(), { ok: true })
    },
  )
})

test('sendError 不带 details 时不写该字段，带了才写', async () => {
  await withServer(
    async (req, res) => {
      if (req.url === '/plain') sendError(res, 404, 'not_found', '找不到')
      else sendError(res, 422, 'bad', '不合格', { field: 'cwd' })
    },
    async (base) => {
      assert.deepEqual(await (await fetch(`${base}/plain`)).json(), {
        error: { code: 'not_found', message: '找不到' },
      })
      assert.deepEqual(await (await fetch(`${base}/detail`)).json(), {
        error: { code: 'bad', message: '不合格', details: { field: 'cwd' } },
      })
    },
  )
})

test('readBody 超过上限立刻抛错', async () => {
  await withServer(
    async (req, res) => {
      try {
        await readBody(req, 8)
        sendJson(res, 200, { ok: true })
      } catch (error) {
        sendError(res, 413, 'too_large', (error as Error).message)
      }
    },
    async (base) => {
      const response = await fetch(base, { method: 'POST', body: 'x'.repeat(64) })
      assert.equal(response.status, 413)
    },
  )
})

test('readJsonBody 空体当空对象，坏 JSON 抛 SyntaxError', async () => {
  await withServer(
    async (req, res) => {
      try {
        sendJson(res, 200, await readJsonBody(req, 1024))
      } catch (error) {
        sendError(res, 400, error instanceof SyntaxError ? 'bad_json' : 'internal', '读不懂')
      }
    },
    async (base) => {
      assert.deepEqual(await (await fetch(base, { method: 'POST', body: '' })).json(), {})
      assert.equal((await fetch(base, { method: 'POST', body: '{oops' })).status, 400)
      assert.deepEqual(await (await fetch(base, { method: 'POST', body: '{"a":1}' })).json(), { a: 1 })
    },
  )
})

test('静态托管：命中文件、目录回退 index、未知路径回退 index、越界 403', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'http-server-'))
  await writeFile(path.join(root, 'index.html'), '<h1>home</h1>')
  await mkdir(path.join(root, 'assets'))
  await writeFile(path.join(root, 'assets', 'app.js'), 'console.log(1)')
  await mkdir(path.join(root, 'docs'))
  await writeFile(path.join(root, 'docs', 'index.html'), '<h1>docs</h1>')

  const serve = createStaticHandler(root)
  await withServer(serve, async (base) => {
    const index = await fetch(`${base}/`)
    assert.equal(index.status, 200)
    assert.equal(await index.text(), '<h1>home</h1>')
    assert.equal(index.headers.get('cache-control'), 'no-cache')

    const asset = await fetch(`${base}/assets/app.js`)
    assert.equal(await asset.text(), 'console.log(1)')
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable')

    assert.equal(await (await fetch(`${base}/docs`)).text(), '<h1>docs</h1>')
    assert.equal(await (await fetch(`${base}/no/such/page`)).text(), '<h1>home</h1>')
    // URL 解析器会把裸 `..` 与 `%2e%2e` 一并规范化掉，只有编码过的分隔符
    // (`%2f`) 能让 `..` 活到 decodeURIComponent 之后，这正是越界守卫要挡的形态。
    assert.equal(await rawStatus(base, '/..%2f..%2fetc/passwd'), 403)
  })
})

test('静态托管：HEAD 只回头不返体', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'http-server-head-'))
  await writeFile(path.join(root, 'index.html'), '<h1>home</h1>')
  await withServer(createStaticHandler(root), async (base) => {
    const response = await fetch(`${base}/`, { method: 'HEAD' })
    assert.equal(response.status, 200)
    assert.equal(await response.text(), '')
  })
})
