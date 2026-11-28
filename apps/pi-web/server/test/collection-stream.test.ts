import assert from 'node:assert/strict'
import http from 'node:http'
import test, { type TestContext } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApiHandler } from '../src/http/router.ts'
import { homes } from '../src/config/registry.ts'
import {
  homeOrigin,
  removeEntity,
  upsertDisk,
  type DiskRow,
  flushChanges,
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
        // SSE 连接永远不结束，closeAllConnections 让 close 不必等它们。
        close: () => new Promise<void>((done) => {
          server.closeAllConnections()
          server.close(() => done())
        }),
      })
    })
  })
}

const disk = (id: string, modified = 1): DiskRow => ({
  id,
  path: `/pi/sessions/${id}.jsonl`,
  projectDir: 'alpha',
  projectKey: '/demo/alpha',
  projectName: 'alpha',
  cwd: '/demo/alpha',
  parentFile: null,
  firstMessage: '你好',
  created: modified,
  modified,
  size: 100,
  format: 'pi',
})

type Frame = { type: string; [key: string]: any }

/** 连上集合流，把帧按条解析出来；`next()` 取下一帧。 */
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
    // 主动断开后服务端会重置连接，这不是错误。
    req.on('error', () => undefined)
  })
}

/** 测试专用：临时状态目录 + 空 home 清单，免得读到本机真实的会话。 */
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-web-stream-'))
  process.env.PI_WEB_STATE = dir
  writeFileSync(join(dir, 'homes.json'), JSON.stringify({ homes: [] }))
  const { createSessionService } = await import('../src/sessions/service.ts')
  const { setSessionService } = await import('../src/sessions/routes.ts')
  setSessionService(await createSessionService())
  const server = await startServer()
  // 关服务前先断开所有流：server.close 会等连接结束，而 SSE 永远不结束。
  t.after(async () => {
    await server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return server.url
}

test('连接即推快照；之后的变化按 upserted 与 removed 推', async (t) => {
  const url = await setup(t)
  const origin = homeOrigin('/pi')
  const present = upsertDisk(origin, disk('stream-present', 10))
  flushChanges()
  const stream = await openStream(`${url}/api/sessions/events`)
  t.after(() => stream.close())

  const snapshot = await stream.next()
  assert.equal(snapshot.type, 'snapshot')
  assert.equal(snapshot.reason, 'connected')
  const sessions = snapshot.sessions as Array<{ id: string; state: string }>
  assert.ok(sessions.some((item) => item.id === present.id && item.state === 'discovered'))

  // 新登记一条：只推这一条，不是整份
  const added = upsertDisk(origin, disk('stream-added', 20))
  flushChanges()
  const upserted = await stream.next()
  assert.equal(upserted.type, 'upserted')
  assert.deepEqual((upserted.sessions as Array<{ id: string }>).map((item) => item.id), [added.id])
  assert.ok((upserted.revision as number) > (snapshot.revision as number))

  // 删掉：只推 id
  removeEntity(added.id)
  const removed = await stream.next()
  assert.equal(removed.type, 'removed')
  assert.deepEqual(removed.ids, [added.id])
})

test('带 ?home= 的连接只收该作用域：快照只含它，别的 home 的变化不推', async (t) => {
  const url = await setup(t)
  // ?home= 会校验目录像 pi home：得有 settings.json。
  const mkHome = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    writeFileSync(join(dir, 'settings.json'), '{}')
    return { origin: homeOrigin(dir), dir }
  }
  const mine = mkHome('pi-web-mine-')
  const other = mkHome('pi-web-other-')
  t.after(() => {
    rmSync(mine.dir, { recursive: true, force: true })
    rmSync(other.dir, { recursive: true, force: true })
  })
  upsertDisk(mine.origin, disk('scope-mine', 10))
  upsertDisk(other.origin, disk('scope-other', 10))
  flushChanges()

  const stream = await openStream(`${url}/api/sessions/events?home=${encodeURIComponent(mine.dir)}`)
  t.after(() => stream.close())
  const snapshot = await stream.next()
  assert.equal(snapshot.type, 'snapshot')
  assert.deepEqual((snapshot.sessions as Array<{ id: string }>).map((item) => item.id), ['scope-mine'])

  // 别的 home 新增：这条连接不该收到
  upsertDisk(other.origin, disk('scope-other-2', 20))
  upsertDisk(mine.origin, disk('scope-mine-2', 20))
  flushChanges()
  const frame = await stream.next()
  assert.equal(frame.type, 'upserted')
  assert.deepEqual((frame.sessions as Array<{ id: string }>).map((item) => item.id), ['scope-mine-2'])
  // 删除同样按作用域过滤：别的 home 的删除不推，只推自己的
  removeEntity('scope-other-2')
  removeEntity('scope-mine-2')
  const removed = await stream.next()
  assert.equal(removed.type, 'removed')
  assert.deepEqual(removed.ids, ['scope-mine-2'])
})
