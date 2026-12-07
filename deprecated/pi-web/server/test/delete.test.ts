import assert from 'node:assert/strict'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { deleteSessionFile } from '../src/sessions/delete.ts'
import { CANONICAL_ID, makeFixtureRoot } from './fixtures.ts'

test('删除会话同时删掉同名 subagent 目录', async (t) => {
  const root = await makeFixtureRoot()
  t.after(() => rm(root, { recursive: true, force: true }))
  const sessionPath = join(root, 'proj-alpha', `2026-01-05T10-00-00-000Z_${CANONICAL_ID}.jsonl`)
  const subagentDir = sessionPath.replace(/\.jsonl$/, '')
  await mkdir(join(subagentDir, 'subagents'), { recursive: true })
  await writeFile(join(subagentDir, 'subagents', 'agent-a.jsonl'), '{}\n')

  const result = await deleteSessionFile({ path: sessionPath, root })
  assert.equal(result.error, undefined)
  assert.deepEqual(result.removed, [sessionPath, subagentDir])
  assert.equal(await stat(sessionPath).catch(() => null), null)
  assert.equal(await stat(subagentDir).catch(() => null), null)
  // 同一个项目目录里的其它会话不受影响
  assert.ok(await readFile(join(root, 'proj-gamma', 'broken.jsonl'), 'utf8'))
})

test('没有同名目录时只删文件；文件已不存在返回 404', async (t) => {
  const root = await makeFixtureRoot()
  t.after(() => rm(root, { recursive: true, force: true }))
  const sessionPath = join(root, 'proj-gamma', 'broken.jsonl')

  const result = await deleteSessionFile({ path: sessionPath, root })
  assert.deepEqual(result.removed, [sessionPath])

  const again = await deleteSessionFile({ path: sessionPath, root })
  assert.equal(again.error[0], 404)
})

test('根目录之外的路径与非 jsonl 文件都拒绝删除', async (t) => {
  const root = await makeFixtureRoot()
  t.after(() => rm(root, { recursive: true, force: true }))

  const outside = await deleteSessionFile({ path: '/tmp/evil.jsonl', root })
  assert.equal(outside.error[0], 400)

  const notes = await deleteSessionFile({ path: join(root, 'proj-gamma', 'notes.md'), root })
  assert.equal(notes.error[0], 400)
  assert.ok(await stat(join(root, 'proj-gamma', 'notes.md')))
})
