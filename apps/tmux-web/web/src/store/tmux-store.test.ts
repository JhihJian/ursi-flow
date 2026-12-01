import { expect, test, vi } from 'vitest'
import type { TmuxApi } from '../api/client'
import { createTmuxStore } from './tmux-store'
import { resolveSelectedCwdForDevice } from '../tmux-context'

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

test('loadDevices 未选中设备时不检索任何设备的 session 列表', async () => {
  const listTmuxSessions = vi.fn(async () => ({ sessions: [] }))
  const api = fakeApi({
    listDevices: vi.fn(async () => ({
      devices: [
        { name: 'nm106', command: 'ssh nm106' },
        { name: 'nm105', command: 'ssh nm105' },
      ],
    })),
    listTmuxSessions,
  })
  const store = createTmuxStore({ api })

  await store.getState().loadDevices()

  expect(store.getState().devices.map((d) => d.name)).toEqual(['nm105', 'nm106'])
  expect(store.getState().activeDevice).toBeNull()
  expect(listTmuxSessions).not.toHaveBeenCalled()
  expect(store.getState().sessionsByDevice).toEqual({})
})

test('selectDevice 只检索所选设备，refreshDevices 只自动刷新当前选中设备的 session 列表', async () => {
  const listTmuxSessions = vi.fn(async (device: string) => ({
    sessions: [{ name: `${device}-main`, attached: 0, created: 1 }],
  }))
  const api = fakeApi({
    listDevices: vi.fn(async () => ({
      devices: [
        { name: 'nm105', command: 'ssh nm105' },
        { name: 'nm106', command: 'ssh nm106' },
      ],
    })),
    listTmuxSessions,
  })
  const store = createTmuxStore({ api })

  await store.getState().loadDevices()
  expect(listTmuxSessions).not.toHaveBeenCalled()

  await store.getState().selectDevice('nm106')
  expect(store.getState().activeDevice).toBe('nm106')
  expect(listTmuxSessions).toHaveBeenCalledTimes(1)
  expect(listTmuxSessions).toHaveBeenCalledWith('nm106')
  expect(Object.keys(store.getState().sessionsByDevice)).toEqual(['nm106'])

  listTmuxSessions.mockClear()
  await store.getState().refreshDevices()
  expect(listTmuxSessions).toHaveBeenCalledTimes(1)
  expect(listTmuxSessions).toHaveBeenCalledWith('nm106')
})

test('refreshDevices 时若当前选中设备已被移除，则清空 activeDevice 与过期会话缓存且不再查询', async () => {
  const listDevices = vi
    .fn()
    .mockResolvedValueOnce({
      devices: [
        { name: 'nm105', command: 'ssh nm105' },
        { name: 'nm106', command: 'ssh nm106' },
      ],
    })
    .mockResolvedValueOnce({
      devices: [{ name: 'nm105', command: 'ssh nm105' }],
    })
  const listTmuxSessions = vi.fn(async () => ({ sessions: [] }))
  const api = fakeApi({ listDevices, listTmuxSessions })
  const store = createTmuxStore({ api })

  await store.getState().loadDevices()
  await store.getState().selectDevice('nm106')
  listTmuxSessions.mockClear()

  await store.getState().refreshDevices()

  expect(store.getState().activeDevice).toBeNull()
  expect(store.getState().sessionsByDevice.nm106).toBeUndefined()
  expect(listTmuxSessions).not.toHaveBeenCalled()
})

test('resolveSelectedCwdForDevice 仅在 fs-web 选中位置匹配当前设备时返回目录路径', () => {
  expect(resolveSelectedCwdForDevice('nm105', () => 'ssh://nm105/srv/app')).toBe('/srv/app')
  expect(resolveSelectedCwdForDevice('nm106', () => 'ssh://nm105/srv/app')).toBeUndefined()
  expect(resolveSelectedCwdForDevice('local', () => 'file:///data/dev/ursi-flow')).toBe('/data/dev/ursi-flow')
  expect(resolveSelectedCwdForDevice('nm105', () => 'file:///data/dev/ursi-flow')).toBeUndefined()
  expect(resolveSelectedCwdForDevice('nm105', () => null)).toBeUndefined()
})
