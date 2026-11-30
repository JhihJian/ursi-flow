import assert from 'node:assert/strict'
import test from 'node:test'
import {
  collectionCursor,
  detachRuntime,
  flushChanges,
  getEntity,
  noteHeartbeatSync,
  onChange,
  removeEntity,
  syncProcessRuntimes,
  syncRuntime,
  transition,
  type RegistryChange,
  type RuntimeSnapshot,
} from '../src/sessions/registry.ts'

/**
 * 注册表的变化通知：写入口登记受影响的会话，离开前合并成一帧。
 * 集合流靠它推增量，所以「同一轮多次写只通知一次」与「删除与更新分流」都要成立。
 */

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
  syncProcessRuntimes([
    {
      sessionId: 'merge-one-tick',
      fact: { instanceId: 'process:h:1:m', origin: 'process', host: 'h', pid: 1, status: 'idle', updatedAt: 1 },
      hint: { homePath: '/pi', sessionFile: '/pi/sessions/merge-one-tick.jsonl', cwd: '/demo/alpha' },
    },
  ])
  const entity = getEntity('merge-one-tick')!
  const before = collectionCursor().revision
  const frames = collect(
    (list) => list.length > 0,
    () => {
      transition(entity.id, 'loading')
      syncRuntime(snap(entity.id))
    },
  )
  assert.ok(collectionCursor().revision >= before + 2)
  assert.ok(frames.length >= 2)
  for (const frame of frames) {
    assert.deepEqual(frame.removed, [])
    assert.ok(frame.upserted.every((id) => id === entity.id))
  }
  detachRuntime(entity.id, 'inst-merge-one-tick')
  syncProcessRuntimes([])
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
      const entity = syncRuntime(snap('vanishing'))
      removeEntity(entity.id)
    },
  )
  const removedAt = frames.findIndex((frame) => frame.removed.length > 0)
  assert.ok(removedAt >= 0)
  assert.deepEqual(frames[removedAt].removed, ['vanishing'])
  assert.ok(frames.slice(removedAt + 1).every((frame) => !frame.upserted.includes('vanishing')))
})

test('心跳合流逐实体通知：新建、变更推送 upserted，心跳消失推送 removed', () => {
  const existing = syncRuntime(snap('beat-existing'))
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
          hint: { homePath: '/pi', sessionFile: '/pi/sessions/beat-fresh.jsonl', cwd: '/demo/x' },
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
    ...(sessionId === 'beat-fresh' ? { hint: { homePath: '/pi', sessionFile: '/pi/sessions/beat-fresh.jsonl', cwd: '/demo/x' } } : {}),
  })

  // 心跳续写 updatedAt 不是语义变化：什么都不推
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

  // 心跳消失：本地运行时还在的推 upserted（process 运行态被摘），纯外部心跳实体推 removed 并摘除
  const gone = collect(
    (list) => list.length > 0,
    () => syncProcessRuntimes([]),
  )
  assert.deepEqual(gone.flatMap((frame) => frame.upserted), ['beat-existing'])
  assert.deepEqual(gone.flatMap((frame) => frame.removed), ['beat-fresh'])
  assert.equal(getEntity('beat-fresh'), null)
  detachRuntime('beat-existing', 'inst-beat-existing')
  assert.equal(getEntity('beat-existing'), null)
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
  detachRuntime('activity-track', 'inst-activity-track')
})

test('心跳 hint.firstMessage 写入实体并在更新时同步推送 upserted', () => {
  const frames1 = collect(
    (list) => list.length > 0,
    () => {
      syncProcessRuntimes([
        {
          sessionId: 'beat-title',
          fact: { instanceId: 'process:h:3:beat-title', origin: 'process', host: 'other', pid: 3, status: 'idle', updatedAt: 1 },
          hint: { homePath: '/pi', sessionFile: '/pi/sessions/beat-title.jsonl', cwd: '/demo/alpha', firstMessage: '修复心跳标题' },
        },
      ])
    },
  )
  assert.ok(frames1.flatMap((f) => f.upserted).includes('beat-title'))
  assert.equal(getEntity('beat-title')?.firstMessage, '修复心跳标题')

  const frames2 = collect(
    (list) => list.length > 0,
    () => {
      syncProcessRuntimes([
        {
          sessionId: 'beat-title',
          fact: { instanceId: 'process:h:3:beat-title', origin: 'process', host: 'other', pid: 3, status: 'running', updatedAt: 2 },
          hint: { homePath: '/pi', sessionFile: '/pi/sessions/beat-title.jsonl', cwd: '/demo/alpha', firstMessage: '更新后的首条提问' },
        },
      ])
    },
  )
  assert.ok(frames2.flatMap((f) => f.upserted).includes('beat-title'))
  assert.equal(getEntity('beat-title')?.firstMessage, '更新后的首条提问')
  syncProcessRuntimes([])
})
