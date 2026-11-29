import { expect, test, vi } from 'vitest'
import type { TmuxApi } from '../api/client'
import { createTmuxStore } from './tmux-store'

function fakeApi(overrides: Partial<TmuxApi> = {}): TmuxApi {
  return {
    baseUrl: '/api',
    health: vi.fn(async () => 'ok'),
    listDevices: vi.fn(async () => ({ devices: [{ name: 'nm105', command: 'ssh nm105' }] })),
    listTmuxSessions: vi.fn(async () => ({ sessions: [] })),
    killTmuxSession: vi.fn(async () => ({ success: true })),
    listTmuxWindows: vi.fn(async () => ({ windows: [] })),
    createTmuxWindow: vi.fn(async () => ({ success: true })),
    selectTmuxWindow: vi.fn(async () => ({ success: true })),
    killTmuxWindow: vi.fn(async () => ({ success: true })),
    getMetrics: vi.fn(async () => {
      throw new Error('unused')
    }),
    terminalWsUrl: vi.fn(() => 'ws://localhost/ws'),
    ...overrides,
  } as unknown as TmuxApi
}

test('killTmuxSession 移除默认 ssh-main 会话时关闭对应默认标签并清理 window 状态', async () => {
  const api = fakeApi({
    listTmuxSessions: vi.fn(async () => ({ sessions: [{ name: 'work', attached: 0, created: 1 }] })),
  })
  const store = createTmuxStore({ api })

  store.getState().openTerminal('nm105', null)
  store.getState().openTerminal('nm105', 'work')
  store.getState().setTabOscCwd('nm105/main', '/srv/app')

  await store.getState().killTmuxSession('nm105', 'ssh-main')

  expect(api.killTmuxSession).toHaveBeenCalledWith('nm105', 'ssh-main')
  expect(store.getState().terminals.map((t) => t.key)).toEqual(['nm105/work'])
  expect(store.getState().activeTerminalKey).toBe('nm105/work')
  expect(store.getState().oscCwdByTab['nm105/main']).toBeUndefined()
})

test('killTmuxSession 移除具名会话时关闭对应标签并刷新会话列表', async () => {
  const listTmuxSessions = vi.fn(async () => ({ sessions: [] }))
  const api = fakeApi({ listTmuxSessions })
  const store = createTmuxStore({ api })

  store.getState().openTerminal('nm105', 'dev')
  await store.getState().killTmuxSession('nm105', 'dev')

  expect(api.killTmuxSession).toHaveBeenCalledWith('nm105', 'dev')
  expect(listTmuxSessions).toHaveBeenCalledWith('nm105')
  expect(store.getState().terminals).toEqual([])
  expect(store.getState().activeTerminalKey).toBeNull()
})
