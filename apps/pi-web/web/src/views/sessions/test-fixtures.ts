import type { SessionEntity, SessionRow } from './api'
import { toRow } from './api'

/** 测试用的一条磁盘态会话实体：有头、已落盘、没人占用。 */
export function entity(over: Partial<SessionEntity> = {}): SessionEntity {
  return {
    id: '01a20000-0000-7000-8000-000000000001',
    state: 'discovered',
    kind: 'cli',
    filePath: '/root/proj-a/session.jsonl',
    cwd: '/demo/alpha',
    title: null,
    parentFile: null,
    persistence: 'file',
    error: null,
    capabilities: {
      canLoad: true,
      canTurn: false,
      canEvict: false,
      canDelete: true,
      canContinue: true,
      occupied: false,
    },
    model: null,
    seenAt: Date.parse('2026-01-05T10:00:00.000Z'),
    origin: { kind: 'home', homeId: 'h', homePath: '/pi' },
    disk: {
      size: 2048,
      mtime: Date.parse('2026-01-05T10:05:00.000Z'),
      format: 'pi',
      messageCount: 3,
      firstMessage: '第一条用户消息',
      createdAt: Date.parse('2026-01-05T10:00:00.000Z'),
      updatedAt: Date.parse('2026-01-05T10:05:00.000Z'),
      projectKey: '/demo/alpha',
      projectName: 'alpha',
      projectDir: 'proj-a',
    },
    runtimes: [],
    ...over,
  }
}

/** 侧栏行走真实的 toRow：不手写一份，免得字段漂移。 */
export const row = (over: Partial<SessionRow> = {}): SessionRow => ({ ...toRow(entity()), ...over })
