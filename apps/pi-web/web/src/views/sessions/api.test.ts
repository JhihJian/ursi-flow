import { afterEach, expect, test } from 'vitest'
import { createSessionsApi } from './api'

afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch
})

function entity(over: Record<string, unknown>) {
  return {
    id: '01a20000-0000-7000-8000-000000000001',
    state: 'ready',
    kind: 'chat',
    filePath: null,
    cwd: '/demo/alpha',
    title: null,
    seenAt: Date.parse('2026-01-05T10:00:00.000Z'),
    origin: { kind: 'home', homeId: 'h', homePath: '/home' },
    runtimes: [{ origin: 'local', status: 'idle', host: 'x', pid: 1, updatedAt: 1 }],
    ...over,
  }
}

test('新会话按 seenAt 计算活动时间，telemetry.startedAt 优先作为创建时间', async () => {
  const seenAt = Date.parse('2026-01-05T10:05:00.000Z')
  const startedAt = Date.parse('2026-01-05T10:00:00.000Z')
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        epoch: 'e',
        revision: 1,
        sessions: [
          entity({
            seenAt,
            telemetry: {
              startedAt,
              completedTurns: 1,
              tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, contextTokens: null },
              phase: { category: 'wait', substate: 'wait_user', since: seenAt, interactionKind: 'idle' },
              tmuxPane: null,
            },
          }),
        ],
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      },
    )) as typeof fetch

  const listing = await createSessionsApi('').fetchSessions('/home')
  expect(listing?.sessions).toHaveLength(1)
  expect(listing?.sessions[0].modified).toBe(seenAt)
  expect(listing?.sessions[0].created).toBe(startedAt)
})

test('给 EventSource 的流地址按 home 过滤并携带宿主 apiBaseUrl 前缀', () => {
  const api = createSessionsApi('/api/pi/')
  expect(api.collectionStreamUrl('/home/u/.pi/agent')).toBe(
    '/api/pi/api/sessions/events?home=%2Fhome%2Fu%2F.pi%2Fagent',
  )
})
