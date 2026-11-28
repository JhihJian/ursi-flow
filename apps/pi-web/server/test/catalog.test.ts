import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { scanRoot } from '../src/sessions/catalog.ts'

/** 造一个 pi 会话文件：头 + 可选中间行 + 尾。 */
function sessionFile(dir: string, name: string, lines: string[]): string {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, lines.join('\n') + '\n')
  return path
}

const header = (id: string, cwd: string, extra = '') =>
  `{"type":"session","version":3,"id":"${id}","timestamp":"2026-11-20T00:00:00.000Z","cwd":"${cwd}"${extra}}`
const user = (id: string, text: string, at: string) =>
  `{"type":"message","id":"${id}","parentId":null,"timestamp":"${at}","message":{"role":"user","content":[{"type":"text","text":"${text}"}]}}`
const assistant = (id: string, at: string) =>
  `{"type":"message","id":"${id}","parentId":"u1","timestamp":"${at}","message":{"role":"assistant","content":[{"type":"text","text":"答"}]}}`

async function withRoot(t: TestContext, tag: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), `pi-web-catalog-${tag}-`))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('只收 pi 格式；cwd 变成项目键与目录名；首条 user 行与首尾时间从头尾窗口取', async (t) => {
  const root = await withRoot(t, 'fields')
  const dir = join(root, '--data-dev-x--')
  sessionFile(dir, 'a.jsonl', [
    header('a', '/data/dev/x', ',"parentSession":"/pi/sessions/p.jsonl"'),
    `{"type":"message","id":"sys","parentId":null,"timestamp":"2026-11-20T00:00:00.100Z","message":{"role":"system","content":""}}`,
    `{"type":"session_info","id":"i","parentId":"sys","timestamp":"2026-11-20T00:00:00.200Z","name":"  我的会话 "}`,
    user('u1', '  第一条   问题  ', '2026-11-20T00:00:01.000Z'),
    assistant('a1', '2026-11-20T23:59:59.000Z'),
  ])
  // 非 pi 格式（Claude Code 的任务队列转储）与 subagents/ 都不收
  sessionFile(dir, 'queue.jsonl', [`{"type":"queue-operation","operation":"enqueue"}`])
  sessionFile(join(dir, 'subagents'), 's.jsonl', [header('s', '/s')])
  writeFileSync(join(dir, 'notes.txt'), 'not jsonl')

  const entries = scanRoot(root)
  assert.equal(entries.length, 1)
  const e = entries[0]!
  assert.equal(e.id, 'a')
  assert.equal(e.cwd, '/data/dev/x')
  assert.equal(e.projectKey, '/data/dev/x')
  assert.equal(e.projectName, 'x')
  assert.equal(e.projectDir, '--data-dev-x--')
  assert.equal(e.parentFile, '/pi/sessions/p.jsonl')
  assert.equal(e.name, '我的会话', 'name 去首尾空白')
  assert.equal(e.firstMessage, '第一条 问题', '折叠空白')
  assert.equal(e.created, Date.parse('2026-11-20T00:00:00.000Z'))
  assert.equal(e.modified, Date.parse('2026-11-20T23:59:59.000Z'))
  assert.equal(e.format, 'pi')
  assert.equal(e.size, (await import('node:fs')).statSync(e.path).size)
  assert.match(e.fingerprint, /^\d+:\d+:\d+:[0-9a-f]{32}$/, "size:mtime_ns:ctime_ns:尾 4KB 的 blake3 前 16 字节")
})

test('首条 user 行前隔 200KB 的 system 行也能命中：头窗口是 256KB', async (t) => {
  const root = await withRoot(t, 'head-window')
  const dir = join(root, '--p--')
  sessionFile(dir, 'big.jsonl', [
    header('big', '/p'),
    // 首条 user 行在 200KB 之后
    `{"type":"message","id":"sys","parentId":null,"timestamp":"2026-11-20T00:00:00.100Z","message":{"role":"system","content":"${'x'.repeat(200 * 1024)}"}}`,
    user('u1', '很靠后的第一句', '2026-11-20T00:00:01.000Z'),
    assistant('a1', '2026-11-20T00:00:02.000Z'),
  ])
  const e = scanRoot(root)[0]!
  assert.equal(e.firstMessage, '很靠后的第一句')
})

test('首条 user 行超过 200 字截到 200 字，按字符数不按字节数', async (t) => {
  const root = await withRoot(t, 'trunc')
  sessionFile(join(root, '--p--'), 'x.jsonl', [header('x', '/p'), user('u', '字'.repeat(500), '2026-11-20T00:00:01.000Z')])
  assert.equal(scanRoot(root)[0]!.firstMessage.length, 200)
})

test('目录不存在返回空数组，不抛', async (t) => {
  const root = await withRoot(t, 'missing')
  assert.deepEqual(scanRoot(join(root, 'nope')), [])
})

test('文件被外部删掉后再扫：list() 把实体从注册表摘掉；重扫不重复登记', async (t) => {
  const state = await withRoot(t, 'state')
  const previous = process.env.PI_WEB_STATE
  process.env.PI_WEB_STATE = state
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_STATE
    else process.env.PI_WEB_STATE = previous
  })
  const root = await withRoot(t, 'root')
  const dir = join(root, '--p--')
  const path = sessionFile(dir, 'gone.jsonl', [header('gone', '/p'), user('u', 'hi', '2026-11-20T00:00:01.000Z')])

  const { createSessionService } = await import('../src/sessions/service.ts')
  const { externalOrigin, entityCount, listEntities } = await import('../src/sessions/registry.ts')
  const service = await createSessionService()
  const origin = externalOrigin(root)

  const first = await service.list(origin)
  assert.deepEqual(first.sessions.map((s) => s.id), ['gone'])
  assert.equal(listEntities({ origin })[0]!.disk!.firstMessage, 'hi')

  // 同一个作用域再扫一次：实体不重复，disk 刷新
  const before = entityCount()
  const again = await service.list(origin)
  assert.equal(entityCount(), before)
  assert.equal(again.sessions.length, 1)

  rmSync(path)
  const after = await service.list(origin)
  assert.deepEqual(after.sessions, [], '文件没了实体也要没')
  assert.equal(entityCount(), before - 1)
})
