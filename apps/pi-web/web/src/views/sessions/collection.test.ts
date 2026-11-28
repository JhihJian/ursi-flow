import { describe, expect, test } from 'vitest'
import type { CollectionFrame } from './collection'
import { applyFrame } from './collection'
import { entity, row } from './test-fixtures'

const snapshot = (revision: number, ids: string[]): CollectionFrame => ({
  type: 'snapshot',
  epoch: 'e1',
  revision,
  sessions: ids.map((id) => row({ id })),
  heartbeatDetected: true,
  pendingDetails: 0,
  truncated: false,
})

describe('applyFrame', () => {
  test('首帧快照整份替换；之后 upserted 按 id 合并、removed 按 id 删', () => {
    const first = applyFrame(null, snapshot(10, ['a', 'b', 'c']))!
    expect([...first.byId.keys()].sort()).toEqual(['a', 'b', 'c'])
    expect(first.revision).toBe(10)

    // 更新 b、新增 d：其余不动
    const merged = applyFrame(first, {
      type: 'upserted',
      revision: 11,
      sessions: [row({ id: 'b', name: '改名' }), row({ id: 'd' })],
    })!
    expect([...merged.byId.keys()].sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(merged.byId.get('b')?.name).toBe('改名')
    expect(merged.revision).toBe(11)

    // 删 a：只剩 b、c、d
    const pruned = applyFrame(merged, { type: 'removed', revision: 12, ids: ['a', '不存在'] })!
    expect([...pruned.byId.keys()].sort()).toEqual(['b', 'c', 'd'])
    expect(pruned.revision).toBe(12)
  })

  test('revision 不更大的帧丢掉：重复、乱序都不盖回旧数据', () => {
    const first = applyFrame(null, snapshot(10, ['a']))!
    const stale = applyFrame(first, { type: 'upserted', revision: 10, sessions: [row({ id: 'z' })] })!
    expect(stale).toBe(first)
    expect(stale.byId.has('z')).toBe(false)
    const older = applyFrame(first, { type: 'removed', revision: 9, ids: ['a'] })!
    expect(older.byId.has('a')).toBe(true)
  })

  test('快照之前的帧全部丢掉：流总是先给快照', () => {
    expect(applyFrame(null, { type: 'upserted', revision: 99, sessions: [row()] })).toBeNull()
    expect(applyFrame(null, { type: 'heartbeat', revision: 99 })).toBeNull()
  })

  test('meta 只改 heartbeatDetected；heartbeat 什么都不动', () => {
    let c = applyFrame(null, snapshot(10, ['a']))!
    c = applyFrame(c, { type: 'meta', revision: 11, heartbeatDetected: false })!
    expect(c.heartbeatDetected).toBe(false)
    const before = c
    c = applyFrame(c, { type: 'heartbeat', revision: 12 })!
    expect(c).toBe(before)
    expect(c.heartbeatDetected).toBe(false)
  })

  test('epoch 变了（服务端重启）下一帧快照直接整份替换，不用客户端做什么', () => {
    const c = applyFrame(null, snapshot(10, ['a', 'b']))!
    const restarted = applyFrame(c, { ...snapshot(3, ['x']), epoch: 'e2' } as CollectionFrame)!
    expect(restarted.epoch).toBe('e2')
    expect([...restarted.byId.keys()]).toEqual(['x'])
    expect(restarted.revision).toBe(3)
  })
})

describe('toRow 的进展字段', () => {
  test('只看本进程运行时：心跳进程给了 activity 也不算', async () => {
    const { toRow } = await import('./api')
    expect(
      toRow(
        entity({
          runtimes: [
            { origin: 'process', status: 'running', host: 'h', pid: 1, updatedAt: 1, activity: { tool: 'Bash', compacting: false } },
          ],
        }),
      ).activity,
    ).toBeNull()
  })

  test('本进程运行时的 activity 投到行上；省略的字段补成空值', async () => {
    const { toRow } = await import('./api')
    const r = toRow(
      entity({
        runtimes: [
          { origin: 'local', status: 'running', host: 'h', pid: 2, updatedAt: 1, activity: { tool: 'Bash', retry: { attempt: 2, maxAttempts: 3 }, compacting: true } },
        ],
      }),
    )
    expect(r.activity).toEqual({ tool: 'Bash', retry: { attempt: 2, maxAttempts: 3 }, compacting: true })
    expect(r.state).toBe('discovered')
    expect(r.capabilities.occupied).toBe(false)
  })
})
