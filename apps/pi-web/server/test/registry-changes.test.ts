import assert from 'node:assert/strict'
import test from 'node:test'
import {
  collectionCursor,
  externalOrigin,
  flushChanges,
  homeOrigin,
  noteHeartbeatSync,
  onChange,
  removeEntity,
  syncProcessRuntimes,
  syncRuntime,
  transition,
  upsertDisk,
  type DiskRow,
  type RegistryChange,
  type RuntimeSnapshot,
} from '../src/sessions/registry.ts'

/**
 * 注册表的变化通知：写入口登记受影响的会话，离开前合并成一帧。
 * 集合流靠它推增量，所以「同一轮多次写只通知一次」与「删除与更新分流」都要成立。
 */

const disk = (id: string): DiskRow => ({
  id,
  path: `/pi/sessions/${id}.jsonl`,
  projectDir: 'alpha',
  projectKey: '/demo/alpha',
  projectName: 'alpha',
  cwd: '/demo/alpha',
  parentFile: null,
  firstMessage: '你好',
  messageCount: 1,
  created: 1,
  modified: 1,
  size: 100,
  format: 'pi',
  detailsPending: false,
})

const snap = (sessionId: string, over: Partial<RuntimeSnapshot> = {}): RuntimeSnapshot => ({
  sessionId,
  kind: 'chat',
  homePath: '/pi',
  filePath: `/pi/sessions/${sessionId}.jsonl`,
  cwd: '/demo/alpha',
  toState: 'ready',
  instanceId: `inst-${sessionId}`,
  ...over,
})

/** 订阅并收集，直到谓词满足或轮次用尽；返回期间收到的全部帧。 */
function collect(until: (frames: RegistryChange[]) => boolean, run: () => void): RegistryChange[] {
  const frames: RegistryChange[] = []
  const stop = onChange((change) => frames.push(change))
  try {
    run()
    let guard = 0
    while (!until(frames) && guard < 5) {
      flushChanges()
      guard += 1
    }
  } finally {
    stop()
  }
  return frames
}

test('每个写入口离开时通知一次，同一会话的多帧都指向它且不会被误判成 removed', () => {
  const entity = upsertDisk(homeOrigin('/pi'), disk('merge-one-tick'))
  const before = collectionCursor().revision
  const frames = collect(
    (list) => list.length > 0,
    () => {
      transition(entity.id, 'loading')
      syncRuntime(snap(entity.id))
    },
  )
  // 过渡态（loading）也会被订阅者看到，这是有意的：侧栏要能显示「装配中」。
  // 关键是每一帧都指向这条会话，且没有任何一帧把它误判成 removed。
  assert.ok(collectionCursor().revision >= before + 2)
  assert.ok(frames.length >= 2)
  for (const frame of frames) {
    assert.deepEqual(frame.removed, [])
    assert.ok(frame.upserted.every((id) => id === entity.id))
  }
})

test('没变化时 flush 不发；心跳插件的开关变化走 meta，不带 id', () => {
  const frames = collect(
    (list) => list.length > 0,
    () => {
      noteHeartbeatSync(true)
    },
  )
  assert.equal(frames.length, 1)
  assert.equal(frames[0].meta, true)
  assert.deepEqual(frames[0].upserted, [])
  // 已经是 true，再同步一次没有变化
  const again = collect(
    () => true,
    () => {
      noteHeartbeatSync(true)
    },
  )
  assert.equal(again.length, 0)
})

test('removeEntity 与 detachRuntime 之后，通知把它分到 removed', () => {
  const frames = collect(
    (list) => list.some((frame) => frame.removed.length > 0),
    () => {
      const entity = upsertDisk(homeOrigin('/pi'), disk('vanishing'))
      removeEntity(entity.id)
    },
  )
  const removedAt = frames.findIndex((frame) => frame.removed.length > 0)
  assert.ok(removedAt >= 0)
  assert.deepEqual(frames[removedAt].removed, ['vanishing'])
  // 删除之后它不该再以 upserted 的样子出现
  assert.ok(frames.slice(removedAt + 1).every((frame) => !frame.upserted.includes('vanishing')))
})

test('心跳合流逐实体通知：新建占位与已有实体的运行态变化都带上 id', () => {
  const existing = upsertDisk(homeOrigin('/pi'), disk('beat-existing'))
  const before = collectionCursor().revision
  const frames = collect(
    (list) => list.length > 0,
    () => {
      syncProcessRuntimes([
        {
          sessionId: 'beat-existing',
          fact: {
            instanceId: 'process:h:1:beat-existing',
            origin: 'process',
            host: 'other-host',
            pid: 1,
            status: 'running',
            updatedAt: 1,
          },
        },
        {
          sessionId: 'beat-fresh',
          fact: {
            instanceId: 'process:h:2:beat-fresh',
            origin: 'process',
            host: 'other-host',
            pid: 2,
            status: 'idle',
            updatedAt: 1,
          },
          hint: { sessionFile: '/pi/sessions/beat-fresh.jsonl', cwd: '/demo/x' },
        },
      ])
    },
  )
  assert.ok(collectionCursor().revision > before)
  const ids = frames.flatMap((frame) => frame.upserted)
  assert.ok(ids.includes('beat-existing'))
  assert.ok(ids.includes('beat-fresh'))
  assert.equal(existing.runtimes.filter((item) => item.origin === 'process').length, 1)
  const beat = (sessionId: string, status: 'running' | 'idle', updatedAt: number) => ({
    sessionId,
    fact: {
      instanceId: `process:h:${sessionId === 'beat-existing' ? 1 : 2}:${sessionId}`,
      origin: 'process' as const,
      host: 'other-host',
      pid: sessionId === 'beat-existing' ? 1 : 2,
      status: status as 'running' | 'idle',
      updatedAt,
    },
    ...(sessionId === 'beat-fresh' ? { hint: { sessionFile: '/pi/sessions/beat-fresh.jsonl', cwd: '/demo/x' } } : {}),
  })

  // 心跳续写 updatedAt 不是语义变化：同一批心跳换了个时刻再来，什么都不推
  const quiet = collect(
    () => true,
    () => syncProcessRuntimes([beat('beat-existing', 'running', 999), beat('beat-fresh', 'idle', 999)]),
  )
  assert.equal(quiet.length, 0)

  // 状态从 running 变 idle 才是变化：只推这一条
  const flipped = collect(
    (list) => list.length > 0,
    () => syncProcessRuntimes([beat('beat-existing', 'idle', 1000), beat('beat-fresh', 'idle', 1000)]),
  )
  assert.deepEqual(flipped.flatMap((frame) => frame.upserted), ['beat-existing'])

  // 心跳消失（进程退出）：运行态被摘掉，也算变化
  const gone = collect(
    (list) => list.length > 0,
    () => syncProcessRuntimes([]),
  )
  assert.deepEqual(gone.flatMap((frame) => frame.upserted), ['beat-existing', 'beat-fresh'])
  assert.equal(existing.runtimes.length, 0)
})

test('运行态的 activity 变化算实质变化：会通知并刷 seenAt', () => {
  const entity = syncRuntime(snap('activity-track'))
  const born = entity.seenAt
  const frames = collect(
    (list) => list.some((frame) => frame.upserted.includes('activity-track')),
    () => {
      syncRuntime(
        snap('activity-track', { activity: { compacting: false, tool: 'bash' } }),
      )
    },
  )
  assert.ok(frames.length >= 1)
  assert.equal(entity.runtimes[0].activity?.tool, 'bash')
  assert.ok(entity.seenAt >= born)
})
