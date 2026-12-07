import type { SessionEntity, SessionRow } from './api'
import { toRow } from './api'

/** 测试用的活跃会话实体夹具。 */
export function entity(over: Partial<SessionEntity> = {}): SessionEntity {
  return {
    id: '01a20000-0000-7000-8000-000000000001',
    state: 'discovered',
    kind: 'cli',
    filePath: '/root/proj-a/session.jsonl',
    cwd: '/demo/alpha',
    title: null,
    firstMessage: '第一条用户消息',
    parentFile: null,
    originated: null,
    error: null,
    capabilities: { occupied: false },
    model: null,
    seenAt: Date.parse('2026-01-05T10:05:00.000Z'),
    origin: { kind: 'home', homeId: 'h', homePath: '/pi' },
    runtimes: [],
    ...over,
  }
}

/** 侧栏行走真实的 toRow：不手写一份，免得字段漂移。 */
export const row = (over: Partial<SessionRow> = {}): SessionRow => ({ ...toRow(entity()), ...over })
