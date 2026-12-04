import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyFrame, parseFrame, type Collection, type CollectionFrame } from '../src/frames.ts'

interface Row {
  id: string
  name?: string
}

const idOf = (row: Row): string => row.id

const snapshot = (revision: number, ids: string[]): CollectionFrame<Row> => ({
  type: 'snapshot',
  epoch: 'e1',
  revision,
  sessions: ids.map((id) => ({ id })),
  heartbeatDetected: true,
})

test('首帧快照整份替换；之后 upserted 按 id 合并、removed 按 id 删', () => {
  const first = applyFrame<Row>(null, snapshot(10, ['a', 'b', 'c']), { idOf })!
  assert.deepEqual([...first.byId.keys()].sort(), ['a', 'b', 'c'])
  assert.equal(first.revision, 10)

  const merged = applyFrame(
    first,
    { type: 'upserted', revision: 11, sessions: [{ id: 'b', name: '改名' }, { id: 'd' }] },
    { idOf },
  )!
  assert.deepEqual([...merged.byId.keys()].sort(), ['a', 'b', 'c', 'd'])
  assert.equal(merged.byId.get('b')?.name, '改名')

  const pruned = applyFrame(merged, { type: 'removed', revision: 12, ids: ['a', '不存在'] }, { idOf })!
  assert.deepEqual([...pruned.byId.keys()].sort(), ['b', 'c', 'd'])
})

test('revision 不更大的帧丢掉：重复、乱序都不盖回旧数据', () => {
  const first = applyFrame<Row>(null, snapshot(10, ['a']), { idOf })!
  const stale = applyFrame(first, { type: 'upserted', revision: 10, sessions: [{ id: 'z' }] }, { idOf })!
  assert.equal(stale, first)
  assert.equal(stale.byId.has('z'), false)
  const older = applyFrame(first, { type: 'removed', revision: 9, ids: ['a'] }, { idOf })!
  assert.equal(older.byId.has('a'), true)
})

test('快照之前的帧全部丢掉：流总是先给快照', () => {
  assert.equal(applyFrame<Row>(null, { type: 'upserted', revision: 99, sessions: [{ id: 'a' }] }, { idOf }), null)
  assert.equal(applyFrame<Row>(null, { type: 'heartbeat', revision: 99 }, { idOf }), null)
})

test('meta 只改 heartbeatDetected；heartbeat 什么都不动', () => {
  let collection = applyFrame<Row>(null, snapshot(10, ['a']), { idOf })!
  collection = applyFrame(collection, { type: 'meta', revision: 11, heartbeatDetected: false }, { idOf })!
  assert.equal(collection.heartbeatDetected, false)
  // heartbeat 只推进 revision：它是一条保活帧，不改任何实体。
  collection = applyFrame(collection, { type: 'heartbeat', revision: 12 }, { idOf })!
  assert.equal(collection.revision, 12)
  assert.equal(collection.heartbeatDetected, false)
  assert.equal(collection.byId.size, 1)
})

test('epoch 变了（服务端重启）下一帧快照直接整份替换', () => {
  const collection = applyFrame<Row>(null, snapshot(10, ['a', 'b']), { idOf })!
  const restarted = applyFrame(
    collection,
    { type: 'snapshot', epoch: 'e2', revision: 3, sessions: [{ id: 'x' }], heartbeatDetected: false },
    { idOf },
  )!
  assert.equal(restarted.epoch, 'e2')
  assert.deepEqual([...restarted.byId.keys()], ['x'])
  assert.equal(restarted.revision, 3)
})

test('默认不改动传入的集合；mutate 时才原地改', () => {
  const first = applyFrame<Row>(null, snapshot(10, ['a']), { idOf })!
  const copied = applyFrame(first, { type: 'upserted', revision: 11, sessions: [{ id: 'b' }] }, { idOf })!
  assert.equal(copied.byId.has('b'), true)
  assert.equal(first.byId.has('b'), false)

  const mutated = applyFrame(
    copied,
    { type: 'upserted', revision: 12, sessions: [{ id: 'c' }] },
    { idOf, mutate: true },
  )!
  assert.equal(mutated, copied)
  assert.equal(copied.byId.has('c'), true)
})

test('parseFrame 只认已知形状，投影交给调用方', () => {
  const project = (item: unknown): Row => {
    const raw = item as { id: string; name?: string }
    return { id: raw.id, name: raw.name }
  }
  const parsed = parseFrame('{"type":"snapshot","epoch":"e1","revision":5,"heartbeatDetected":true,"sessions":[{"id":"a"}]}', project)
  assert.deepEqual(parsed, {
    type: 'snapshot',
    epoch: 'e1',
    revision: 5,
    heartbeatDetected: true,
    sessions: [{ id: 'a', name: undefined }],
  })
  assert.equal(parseFrame('{"type":"unknown"}', project), null)
  assert.equal(parseFrame('not json', project), null)
  assert.equal(parseFrame('null', project), null)
})

test('Collection 类型可被调用方按自己的实体实例化', () => {
  const collection: Collection<Row> = { epoch: 'e', revision: 1, byId: new Map(), heartbeatDetected: false }
  assert.equal(collection.revision, 1)
})
