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

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((next) => {
    resolve = next
  })
  return { promise, resolve }
}
test('killTmuxSession 移除默认 ssh-main 会话时关闭对应默认标签并清理 window 状态', async () => {
  const api = fakeApi({
    listTmuxSessions: vi.fn(async () => ({ sessions: [{ name: 'work', attached: 0, created: 1 }] })),
  })
  const store = createTmuxStore({ api })

  store.getState().openTerminal('nm105', null)
  store.getState().openTerminal('nm105', 'work')
  store.getState().setTabOscCwd('nm105/__default__', '/srv/app')

  await store.getState().killTmuxSession('nm105', 'ssh-main')

  expect(api.killTmuxSession).toHaveBeenCalledWith('nm105', 'ssh-main')
  expect(store.getState().terminals.map((t) => t.key)).toEqual(['nm105/work'])
  expect(store.getState().activeTerminalKey).toBe('nm105/work')
  expect(store.getState().oscCwdByTab['nm105/__default__']).toBeUndefined()
})

test('refreshTmuxSessions 只接受最后一轮响应', async () => {
  const first = deferred<{ sessions: { name: string; attached: number; created: number }[] }>()
  const second = deferred<{ sessions: { name: string; attached: number; created: number }[] }>()
  const listTmuxSessions = vi
    .fn()
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise)
  const store = createTmuxStore({ api: fakeApi({ listTmuxSessions }) })

  const oldRequest = store.getState().refreshTmuxSessions('nm105')
  const newRequest = store.getState().refreshTmuxSessions('nm105')
  second.resolve({ sessions: [{ name: 'new', attached: 0, created: 2 }] })
  await newRequest
  first.resolve({ sessions: [{ name: 'old', attached: 0, created: 1 }] })
  await oldRequest

  expect(store.getState().sessionsByDevice.nm105.sessions?.[0]?.name).toBe('new')
})
test('默认终端 key 与真实名为 main 的 tmux 会话不冲突', () => {
  const api = fakeApi()
  const store = createTmuxStore({ api })

  store.getState().openTerminal('nm105', null)
  store.getState().openTerminal('nm105', 'main')

  expect(store.getState().terminals.map((tab) => tab.key)).toEqual([
    'nm105/__default__',
    'nm105/main',
  ])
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

// ---- 标签集合跨卸载存活 ----
// 模块声明 keepMounted: false，切走模块即卸载工作区。远端 tmux 会话还在跑，
// 用户切回来必须看到同一批标签，而不是一片空白后自己重新找会话。

function memoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => void map.delete(key),
    setItem: (key, value) => void map.set(key, value),
  }
}

function withStorage<T>(run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const storage = memoryStorage()
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: storage },
  })
  try {
    return run()
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else Reflect.deleteProperty(globalThis, 'window')
  }
}

test('打开的标签与当前标签写入存储，重建 store 后原样恢复', () => {
  withStorage(() => {
    const api = fakeApi()
    const first = createTmuxStore({ api, storageKey: 'tmux.test' })
    first.getState().openTerminal('nm105', 'ces')
    first.getState().openTerminal('nm105', 'pi-abc')
    first.getState().activateTerminal('nm105/ces')

    // 模拟模块卸载后重新挂载：同一个 storageKey 新建一份 store。
    const revived = createTmuxStore({ api, storageKey: 'tmux.test' })
    const state = revived.getState()
    expect(state.terminals.map((tab) => tab.key)).toEqual(['nm105/ces', 'nm105/pi-abc'])
    expect(state.activeTerminalKey).toBe('nm105/ces')
    expect(state.activeDevice).toBe('nm105')
    // 恢复的标签一律从 connecting 起，真正的连接由挂载后的终端面板重建。
    expect(state.terminals.every((tab) => tab.state === 'connecting')).toBe(true)
  })
})

test('关闭标签同步落盘：切回来时不会再冒出已关掉的标签', () => {
  withStorage(() => {
    const api = fakeApi()
    const first = createTmuxStore({ api, storageKey: 'tmux.test' })
    first.getState().openTerminal('nm105', 'ces')
    first.getState().openTerminal('nm105', 'pi-abc')
    first.getState().closeTerminal('nm105/ces')

    const revived = createTmuxStore({ api, storageKey: 'tmux.test' })
    expect(revived.getState().terminals.map((tab) => tab.key)).toEqual(['nm105/pi-abc'])
    expect(revived.getState().activeTerminalKey).toBe('nm105/pi-abc')
  })
})

test('存储里是坏数据时当作没有标签，不影响模块可用', () => {
  withStorage(() => {
    window.localStorage.setItem('tmux.test.tabs', '{不是 JSON')
    const store = createTmuxStore({ api: fakeApi(), storageKey: 'tmux.test' })
    expect(store.getState().terminals).toEqual([])
    expect(store.getState().activeTerminalKey).toBeNull()
  })
})
