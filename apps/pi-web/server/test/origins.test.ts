import assert from 'node:assert/strict'
import { readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createOrigins, normalizeIds } from '../src/sessions/origins.ts'
import { makeFixtureRoot } from './fixtures.ts'

test('清单去掉非法项与重复项，保留首次出现的顺序', () => {
  assert.deepEqual(normalizeIds(['a', 'b', 'a', 1, null, '', 'c']), ['a', 'b', 'c'])
  assert.deepEqual(normalizeIds('nope'), [])
  assert.deepEqual(normalizeIds(Array.from({ length: 6000 }, (_, i) => `id-${i}`)).length, 5000)
})

test('记下的 id 写盘后能读回，删掉后不再命中', async (t) => {
  const root = await makeFixtureRoot()
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'state', 'origins.json')

  const first = createOrigins({ file: () => file })
  assert.equal(first.has('01a20000-0000-7000-8000-000000000001'), false)
  assert.equal(first.mark('01a20000-0000-7000-8000-000000000001'), true)
  // 重复记同一条不重写文件。
  assert.equal(first.mark('01a20000-0000-7000-8000-000000000001'), false)

  const second = createOrigins({ file: () => file })
  assert.equal(second.has('01a20000-0000-7000-8000-000000000001'), true)

  assert.equal(second.forget('01a20000-0000-7000-8000-000000000001'), true)
  assert.equal(second.forget('01a20000-0000-7000-8000-000000000001'), false)

  const third = createOrigins({ file: () => file })
  assert.equal(third.has('01a20000-0000-7000-8000-000000000001'), false)
})

test('清单损坏或不存在都当空清单，不抛错', async (t) => {
  const root = await makeFixtureRoot()
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'missing', 'origins.json')

  const absent = createOrigins({ file: () => file })
  assert.deepEqual(absent.all(), [])

  await mkdir(join(root, 'missing'), { recursive: true })
  await writeFile(file, 'not json')
  const broken = createOrigins({ file: () => file })
  assert.deepEqual(broken.all(), [])
})

test('清单只记最近 5000 条，最旧的被丢掉', async (t) => {
  const root = await makeFixtureRoot()
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'state', 'origins.json')
  const origins = createOrigins({ file: () => file })
  for (let i = 0; i < 5002; i += 1) origins.mark(`id-${i}`)
  const ids = origins.all()
  assert.equal(ids.length, 5000)
  // 后记的在最前，最先记的两条被挤掉。
  assert.deepEqual(ids.slice(0, 2), ['id-5001', 'id-5000'])
  assert.equal(origins.has('id-0'), false)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).ids.length, 5000)
})

test('状态目录不可写时不抛错：本次进程内仍按界面发起', async (t) => {
  const root = await makeFixtureRoot()
  t.after(() => rm(root, { recursive: true, force: true }))
  // 父路径是个文件，mkdir 必定失败。
  const blocked = join(root, 'blocked')
  await writeFile(blocked, '')
  const origins = createOrigins({ file: () => join(blocked, 'state', 'origins.json') })
  assert.equal(origins.mark('01a20000-0000-7000-8000-000000000009'), true)
  assert.equal(origins.has('01a20000-0000-7000-8000-000000000009'), true)
})
