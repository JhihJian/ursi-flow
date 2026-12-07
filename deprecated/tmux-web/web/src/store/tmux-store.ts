import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { ApiError, TmuxApi } from '../api/client'
import { memoryPercent } from '../resource-metrics'
import type { Device, HostMetrics, TmuxPiSession, TmuxSession, TmuxWindow } from '../api/types'

/** 终端目标：attach 哪台设备的哪个 tmux 会话（null = 默认 ssh-main）。 */
export interface TerminalTarget {
  /** 设备名，即位置契约 `ssh://<设备名>/path` 的那一节。大小写敏感。 */
  device: string
  tmuxSession: string | null
  /**
   * 远端初始目录（设备内绝对路径）。只在标签首次打开（建 WS）时生效；
   * 已打开的标签再被 openTerminal 命中只是激活，不会改它的 cwd。
   */
  cwd?: string
}

/** 一个打开的终端标签：同一 (设备, tmux 会话) 只允许一个标签。 */
export interface TerminalTab extends TerminalTarget {
  /** 稳定标识：`{device}/{tmuxSession ?? '__default__'}`，不含 cwd。 */
  key: string
  /** 终端生命周期：openTerminal 置 connecting，TerminalPane 按 WS/事件推进，卸载落 closed。 */
  state: TerminalState
}

/** 终端生命周期，驱动标签事件条展示。 */
export type TerminalState =
  /** WS 建立中 */
  | 'connecting'
  /** WS 已建立并可交互 */
  | 'live'
  /** 远端会话正常结束 */
  | 'ended'
  /** 连接失败 */
  | 'error'
  /** 未打开 */
  | 'closed'

export function terminalKey(device: string, tmuxSession: string | null): string {
  return `${device}/${tmuxSession ?? '__default__'}`
}

/** 落盘的标签形状：只保留重开所需的最小信息，运行态（state、window 列表）不存。 */
interface StoredTerminal {
  key: string
  device: string
  tmuxSession: string | null
  cwd?: string
}

interface StoredTabs {
  tabs: StoredTerminal[]
  activeKey: string | null
}

/**
 * 打开的标签集合需要跨卸载存活：模块折叠即卸载，store 随之销毁，
 * 而远端 tmux 会话仍在跑。不记住标签的话，用户切走再切回会看到一片空白，
 * 只能凭记忆重新从侧栏找回同一个会话。
 */
function readStoredTabs(storageKey: string): StoredTabs | null {
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredTabs>
    const parsedTabs = Array.isArray(parsed.tabs)
      ? parsed.tabs.filter(
          (tab): tab is StoredTerminal =>
            typeof tab?.key === 'string' &&
            typeof tab?.device === 'string' &&
            (tab.tmuxSession === null || typeof tab.tmuxSession === 'string'),
        )
      : []
    const tabs = parsedTabs.map((tab) => ({ ...tab, key: terminalKey(tab.device, tab.tmuxSession) }))
    const activeStoredKey = typeof parsed.activeKey === 'string' ? parsed.activeKey : null
    const activeTab = tabs.find(
      (tab, index) => tab.key === activeStoredKey || parsedTabs[index]?.key === activeStoredKey,
    )
    const activeKey = activeTab?.key ?? tabs[0]?.key ?? null
    return { tabs, activeKey }
  } catch {
    return null
  }
}

function writeStoredTabs(storageKey: string, tabs: TerminalTab[], activeKey: string | null): void {
  try {
    const payload: StoredTabs = {
      tabs: tabs.map(({ key, device, tmuxSession, cwd }) => ({ key, device, tmuxSession, cwd })),
      activeKey,
    }
    window.localStorage.setItem(storageKey, JSON.stringify(payload))
  } catch {
    // 隐私模式或配额满：记不住标签不影响当前会话可用。
  }
}

/** 单台设备的 tmux 会话列表状态：sessions 为 null 表示远端无 tmux，error 为查询失败原因。 */
export interface SessionsState {
  loading: boolean
  sessions: TmuxSession[] | null
  error: string | null
}

/** 面板走势线上的一个采样点；分母缺失的指标为 null，画线时跳过。 */
export interface MetricsPoint {
  cpuPercent: number | null
  memoryPercent: number | null
  latencyMs: number | null
}

/**
 * 单台设备的采样状态。error 不覆盖最后一次成功的 sample：
 * 链路抖一下时状态栏继续显示上一轮数值，面板另行说明采样失败。
 */
export interface DeviceMetrics {
  sample: HostMetrics | null
  error: string | null
  /** 该设备不提供资源采样（远端不是 Linux）：界面上不显示这一节，也不报错。 */
  unsupported?: boolean
  history: MetricsPoint[]
  /** 两次采样之间的网卡速率（字节/秒）；首轮没有上一样本时为 null。 */
  throughput: { rxBps: number; txBps: number } | null
}

/** 走势线保留的采样点数（15s 一轮，约 7.5 分钟）。 */
export const METRICS_HISTORY_LIMIT = 30

export interface TmuxStoreDeps {
  api: TmuxApi
  /** 亮暗主题的 localStorage 键；嵌入工作区时带模块前缀注入。 */
  storageKey?: string
}

export interface TmuxStoreState {
  /** 设备清单，来自 fs-web（本模块不持有连接数据）。按名称码位序排。 */
  devices: Device[]
  /** 树中选中的设备名；决定刷新设备清单时自动刷新哪台设备的 tmux 会话子级。 */
  activeDevice: string | null
  /** 打开的终端标签，顺序即标签栏顺序。 */
  terminals: TerminalTab[]
  /** 当前激活的标签 key；null 表示全部关闭（显示占位）。 */
  activeTerminalKey: string | null
  /** 新建 tmux 会话表单是否展开（提交目标为 activeDevice）。 */
  sessionFormOpen: boolean
  /** 已查询设备的 tmux 会话列表缓存（仅按需检索选中设备），键为设备名。 */
  sessionsByDevice: Record<string, SessionsState>
  /** 打开中标签的 window 列表：键为终端标签 key。仅远端有 tmux 的标签有列表。 */
  windowsByTab: Record<string, { loading: boolean; windows: TmuxWindow[]; error: string | null }>
  /** 终端经 OSC 7 上报的最新 cwd：键为终端标签 key（tmux 不可用时的补充来源）。 */
  oscCwdByTab: Record<string, string>
  /** 连接中设备的最近一次采样与走势；键为设备名。 */
  metricsByDevice: Record<string, DeviceMetrics>
  /** 资源面板是否展开；状态栏指标不受它影响。 */
  resourcesOpen: boolean
  notice: string | null
  /** 终端面板亮色（白底）主题，跨刷新保留。 */
  terminalLight: boolean

  /** 加载设备清单；若已有选中设备则仅自动刷新该设备的 tmux 会话列表。 */
  loadDevices: () => Promise<void>
  /** 手动刷新设备清单：与 loadDevices 同一条路径，仅同步刷新当前选中设备的会话列表。 */
  refreshDevices: () => Promise<void>
  /** 选中设备：切换树选中并刷新该设备的 tmux 会话列表，不影响已打开的标签。 */
  selectDevice: (device: string) => Promise<void>
  /**
   * 打开（或激活）一个终端标签：attach 指定 tmux 会话（null = 默认 ssh-main）。
   * 同一 (设备, 会话) 已打开时只激活，不改它的 cwd；新开时带上 cwd 作为远端初始目录。
   */
  openTerminal: (device: string, tmuxSession: string | null, cwd?: string) => void
  /** 激活已打开的标签。 */
  activateTerminal: (key: string) => void
  /** 关闭标签（断开 WS；远端 tmux 会话保留），激活相邻标签。 */
  closeTerminal: (key: string) => void
  /** 由 TerminalPane 推进对应标签的生命周期。 */
  setTerminalState: (key: string, state: TerminalState) => void
  openSessionForm: () => void
  closeSessionForm: () => void
  /** 刷新指定设备（缺省为当前选中设备）的 tmux 会话列表。 */
  refreshTmuxSessions: (device?: string) => Promise<void>
  /** 拉取指定终端标签的 window 列表。仅远端有 tmux 的标签有意义。 */
  refreshTmuxWindows: (tabKey: string, device: string, session: string) => Promise<void>
  /** 切换会话的当前 window，成功后刷新列表；作用在远端 tmux server 上。 */
  selectTmuxWindow: (tabKey: string, device: string, session: string, index: number) => Promise<boolean>
  /** 新建 window（名称可空），成功后刷新列表。 */
  createTmuxWindow: (tabKey: string, device: string, session: string, name?: string) => Promise<boolean>
  /** 关闭 window，成功后刷新列表。 */
  killTmuxWindow: (tabKey: string, device: string, session: string, index: number) => Promise<boolean>
  /** 标签关闭时清掉它的 window 状态。 */
  dropTmuxWindows: (tabKey: string) => void
  /** 记录终端经 OSC 7 上报的当前工作目录。 */
  setTabOscCwd: (tabKey: string, cwd: string) => void
  /** 移除远端 tmux 会话：kill-session 后刷新列表，打开中的标签一并关闭（其中进程随会话结束）。 */
  killTmuxSession: (device: string, session: string) => Promise<void>
  /** 采样指定设备的资源；同一设备同一时间只跑一轮。 */
  refreshMetrics: (device: string) => Promise<void>
  /** 只保留这些设备的采样状态（已无 live 终端的设备被丢弃）。 */
  retainMetrics: (devices: string[]) => void
  setResourcesOpen: (open: boolean) => void
  toggleResources: () => void
  setNotice: (message: string | null) => void
  toggleTerminalLight: () => void
}

function toMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 设备清单拉取失败时的文案：`fs_unavailable` 是唯一需要换说法的场景
 * （用户看到的不是 ssh 问题，而是清单源不可用），其余原样回传服务端消息。
 */
function deviceListError(error: unknown): string {
  if (error instanceof ApiError && error.code === 'fs_unavailable') {
    return '连不上 fs-web，设备清单不可用'
  }
  return toMessage(error)
}

/** 设备名只有 [A-Za-z0-9._-]，码位序在各运行环境一致，不受 locale 影响，也不能 toLowerCase 折叠大小写。 */
function compareDevice(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** 两次采样之间的网卡速率：计数器回绕或时间不变时按 0 处理。 */
function throughputBetween(
  previous: HostMetrics | null,
  next: HostMetrics,
): { rxBps: number; txBps: number } | null {
  if (!previous) return null
  const seconds = (Date.parse(next.sampled_at) - Date.parse(previous.sampled_at)) / 1000
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  const grow = (before: number, after: number): number => (after >= before ? after - before : 0)
  return {
    rxBps: grow(previous.net_rx_bytes, next.net_rx_bytes) / seconds,
    txBps: grow(previous.net_tx_bytes, next.net_tx_bytes) / seconds,
  }
}

/** 关闭一组标签后选出新的激活标签：优先保持原激活位置，否则取最后一个。 */
function nextActiveKey(terminals: TerminalTab[], closedKeys: Set<string>, activeKey: string | null): string | null {
  const remaining = terminals.filter((tab) => !closedKeys.has(tab.key))
  if (remaining.length === 0) return null
  if (activeKey !== null && !closedKeys.has(activeKey)) return activeKey
  const closedIndex = terminals.findIndex((tab) => closedKeys.has(tab.key))
  return remaining[Math.min(closedIndex, remaining.length - 1)]?.key ?? null
}

/**
 * 创建一条 tmux-web store。store 不是模块级单例：api 前缀与 storage 键都由工厂注入，
 * 一页一个实例（工作区 registry 单实例成立），第二个实例会共享 localStorage 但各自持内存状态。
 */
export function createTmuxStore(
  deps: TmuxStoreDeps,
): UseBoundStore<StoreApi<TmuxStoreState>> {
  const { api } = deps
  const storageKey = deps.storageKey ?? 'tmux.terminal-light'
  /** 标签集合另存一个键：亮暗偏好是用户设置，标签是工作现场，生命周期不同。 */
  const tabsKey = `${storageKey}.tabs`
  /** 同一时刻同一设备只允许一轮采样；token 用于阻止设备移除后旧响应回写。 */
  const metricsInFlight = new Map<string, number>()
  const requestSequence = { value: 0 }
  const sessionRequests = new Map<string, number>()
  const windowRequests = new Map<string, number>()

  const readLight = (): boolean => {
    try {
      // 默认亮色：模块整体是白底出版物风格，只有显式选过暗色才关掉。
      return window.localStorage.getItem(storageKey) !== 'false'
    } catch {
      return true
    }
  }

  // 上一次的标签集合：折叠卸载前的现场，重新展开时原样恢复。
  const restored = readStoredTabs(tabsKey)

  return create<TmuxStoreState>((set, get) => ({
    devices: [],
    activeDevice: restored?.tabs.find((tab) => tab.key === restored.activeKey)?.device ?? null,
    // 恢复出来的标签一律从 connecting 起：真正的连接由挂载后的 TerminalPane 重建。
    terminals: (restored?.tabs ?? []).map((tab) => ({ ...tab, state: 'connecting' as const })),
    activeTerminalKey: restored?.activeKey ?? null,
    sessionFormOpen: false,
    sessionsByDevice: {},
    windowsByTab: {},
    oscCwdByTab: {},
    metricsByDevice: {},
    resourcesOpen: false,
    notice: null,
    terminalLight: readLight(),

    loadDevices: async () => {
      let devices: Device[]
      try {
        devices = (await api.listDevices()).devices
      } catch (error) {
        set({ notice: deviceListError(error) })
        return
      }
      devices.sort((left, right) => compareDevice(left.name, right.name))
      const currentActive = get().activeDevice
      const activeExists =
        currentActive !== null && devices.some((device) => device.name === currentActive)
      const nextActive = activeExists ? currentActive : null
      const names = new Set(devices.map((device) => device.name))
      for (const name of sessionRequests.keys()) {
        if (!names.has(name)) sessionRequests.delete(name)
      }
      set((state) => {
        const sessionsByDevice: Record<string, SessionsState> = {}
        for (const [name, value] of Object.entries(state.sessionsByDevice)) {
          if (names.has(name)) sessionsByDevice[name] = value
        }
        return {
          devices,
          activeDevice: nextActive,
          sessionsByDevice,
          notice: null,
        }
      })
      // 默认不批量检索全部设备，只自动刷新当前选中的设备。
      if (nextActive !== null) {
        await get().refreshTmuxSessions(nextActive)
      }
    },

    refreshDevices: async () => {
      await get().loadDevices()
    },

    selectDevice: async (device) => {
      if (get().activeDevice !== device) set({ activeDevice: device })
      await get().refreshTmuxSessions(device)
    },

    openTerminal: (device, tmuxSession, cwd) => {
      const key = terminalKey(device, tmuxSession)
      const { terminals } = get()
      if (terminals.some((tab) => tab.key === key)) {
        set({ activeTerminalKey: key, activeDevice: device, sessionFormOpen: false })
        return
      }
      const nextTabs = [...terminals, { key, device, tmuxSession, cwd, state: 'connecting' as const }]
      set({
        terminals: nextTabs,
        activeTerminalKey: key,
        activeDevice: device,
        sessionFormOpen: false,
        notice: null,
      })
      writeStoredTabs(tabsKey, nextTabs, key)
    },

    activateTerminal: (key) => {
      set({ activeTerminalKey: key })
      writeStoredTabs(tabsKey, get().terminals, key)
    },

    closeTerminal: (key) => {
      const { terminals, activeTerminalKey } = get()
      const next = nextActiveKey(terminals, new Set([key]), activeTerminalKey)
      get().dropTmuxWindows(key)
      const nextTabs = terminals.filter((tab) => tab.key !== key)
      set({
        terminals: nextTabs,
        activeTerminalKey: next,
        sessionFormOpen: false,
      })
      writeStoredTabs(tabsKey, nextTabs, next)
    },

    setTerminalState: (key, state) =>
      set((current) => ({
        terminals: current.terminals.map((tab) =>
          tab.key === key ? { ...tab, state } : tab,
        ),
      })),

    openSessionForm: () => set({ sessionFormOpen: true }),
    closeSessionForm: () => set({ sessionFormOpen: false }),

    refreshTmuxSessions: async (device) => {
      const target = device ?? get().activeDevice
      if (target === null) return
      const requestId = ++requestSequence.value
      sessionRequests.set(target, requestId)
      set((current) => ({
        sessionsByDevice: {
          ...current.sessionsByDevice,
          [target]: {
            loading: true,
            sessions: current.sessionsByDevice[target]?.sessions ?? null,
            error: null,
          },
        },
      }))
      try {
        const { sessions } = await api.listTmuxSessions(target)
        if (sessionRequests.get(target) !== requestId) return
        set((current) => ({
          sessionsByDevice: {
            ...current.sessionsByDevice,
            [target]: { loading: false, sessions, error: null },
          },
        }))
      } catch (error) {
        if (sessionRequests.get(target) !== requestId) return
        set((current) => ({
          sessionsByDevice: {
            ...current.sessionsByDevice,
            [target]: {
              loading: false,
              sessions: current.sessionsByDevice[target]?.sessions ?? null,
              error: toMessage(error),
            },
          },
        }))
      }
    },

    refreshTmuxWindows: async (tabKey, device, session) => {
      const requestId = ++requestSequence.value
      windowRequests.set(tabKey, requestId)
      const current = get().windowsByTab[tabKey]
      // 已有列表时保留旧数据做占位，避免每次轮询闪烁。
      set((state) => ({
        windowsByTab: {
          ...state.windowsByTab,
          [tabKey]: { loading: true, windows: current?.windows ?? [], error: null },
        },
      }))
      try {
        const { windows } = await api.listTmuxWindows(device, session)
        // 标签可能已在拉取期间关闭，别给死标签写状态。
        if (windowRequests.get(tabKey) !== requestId || !get().terminals.some((tab) => tab.key === tabKey)) return
        set((state) => ({
          windowsByTab: {
            ...state.windowsByTab,
            [tabKey]: { loading: false, windows: windows ?? [], error: null },
          },
        }))
      } catch (error) {
        if (windowRequests.get(tabKey) !== requestId || !get().terminals.some((tab) => tab.key === tabKey)) return
        set((state) => ({
          windowsByTab: {
            ...state.windowsByTab,
            [tabKey]: {
              loading: false,
              windows: current?.windows ?? [],
              error: toMessage(error),
            },
          },
        }))
      }
    },

    selectTmuxWindow: async (tabKey, device, session, index) => {
      try {
        await api.selectTmuxWindow(device, session, index)
        await get().refreshTmuxWindows(tabKey, device, session)
        return true
      } catch (error) {
        get().setNotice(toMessage(error))
        return false
      }
    },

    createTmuxWindow: async (tabKey, device, session, name = '') => {
      try {
        await api.createTmuxWindow(device, session, name)
        await get().refreshTmuxWindows(tabKey, device, session)
        return true
      } catch (error) {
        get().setNotice(toMessage(error))
        return false
      }
    },

    killTmuxWindow: async (tabKey, device, session, index) => {
      try {
        await api.killTmuxWindow(device, session, index)
        await get().refreshTmuxWindows(tabKey, device, session)
        return true
      } catch (error) {
        get().setNotice(toMessage(error))
        return false
      }
    },

    dropTmuxWindows: (tabKey) => {
      set((state) => {
        const hasWin = tabKey in state.windowsByTab
        const hasOsc = tabKey in state.oscCwdByTab
        if (!hasWin && !hasOsc) return state
      const nextWindows = hasWin ? { ...state.windowsByTab } : state.windowsByTab
        const nextOsc = hasOsc ? { ...state.oscCwdByTab } : state.oscCwdByTab
        windowRequests.delete(tabKey)
        if (hasWin) delete nextWindows[tabKey]
        if (hasOsc) delete nextOsc[tabKey]
        return { windowsByTab: nextWindows, oscCwdByTab: nextOsc }
      })
    },

    setTabOscCwd: (tabKey, cwd) => {
      set((state) => {
        if (state.oscCwdByTab[tabKey] === cwd) return state
        return { oscCwdByTab: { ...state.oscCwdByTab, [tabKey]: cwd } }
      })
    },

    killTmuxSession: async (device, session) => {
      await api.killTmuxSession(device, session)
      await get().refreshTmuxSessions(device)
      // 会话内进程已随 kill-session 结束，打开中的对应标签一并关闭。
      const { terminals, activeTerminalKey } = get()
      const closed = new Set(
        terminals
          .filter((tab) => tab.device === device && (tab.tmuxSession ?? 'ssh-main') === session)
          .map((tab) => tab.key),
      )
      if (closed.size > 0) {
        for (const key of closed) get().dropTmuxWindows(key)
        const nextTabs = terminals.filter((tab) => !closed.has(tab.key))
        const nextActive = nextActiveKey(terminals, closed, activeTerminalKey)
        set({ terminals: nextTabs, activeTerminalKey: nextActive })
        writeStoredTabs(tabsKey, nextTabs, nextActive)
      }
    },

    refreshMetrics: async (device) => {
      if (metricsInFlight.has(device)) return
      const requestId = ++requestSequence.value
      metricsInFlight.set(device, requestId)
      try {
        const sample = await api.getMetrics(device)
        if (metricsInFlight.get(device) !== requestId || !get().devices.some((item) => item.name === device)) return
        set((current) => {
          const previous = current.metricsByDevice[device]
          const through = throughputBetween(previous?.sample ?? null, sample)
          const history = [
            ...(previous?.history ?? []),
            {
              cpuPercent: sample.cpu_percent,
              memoryPercent: memoryPercent(sample),
              latencyMs: sample.latency_ms,
            },
          ].slice(-METRICS_HISTORY_LIMIT)
          return {
            metricsByDevice: {
              ...current.metricsByDevice,
              [device]: { sample, error: null, history, throughput: through },
            },
          }
        })
      } catch (error) {
        if (metricsInFlight.get(device) !== requestId || !get().devices.some((item) => item.name === device)) return
        // 这台设备就是没有资源面板，不该在界面上挂一条故障提示。
        const unsupported = error instanceof ApiError && error.code === 'metrics_unsupported'
        set((current) => {
          const previous = current.metricsByDevice[device]
          return {
            metricsByDevice: {
              ...current.metricsByDevice,
              [device]: {
                sample: previous?.sample ?? null,
                error: unsupported ? null : toMessage(error),
                unsupported,
                history: previous?.history ?? [],
                throughput: previous?.throughput ?? null,
              },
            },
          }
        })
      } finally {
        if (metricsInFlight.get(device) === requestId) metricsInFlight.delete(device)
      }
    },

    retainMetrics: (devices) => {
      const keep = new Set(devices)
      for (const device of metricsInFlight.keys()) {
        if (!keep.has(device)) metricsInFlight.delete(device)
      }
      set((current) => {
        const next: Record<string, DeviceMetrics> = {}
        let changed = false
        for (const [device, value] of Object.entries(current.metricsByDevice)) {
          if (keep.has(device)) next[device] = value
          else changed = true
        }
        return changed ? { metricsByDevice: next } : {}
      })
    },

    setResourcesOpen: (open) => set({ resourcesOpen: open }),
    toggleResources: () => set((state) => ({ resourcesOpen: !state.resourcesOpen })),

    setNotice: (message) => set({ notice: message }),
    toggleTerminalLight: () =>
      set((state) => {
        const terminalLight = !state.terminalLight
        try {
          window.localStorage.setItem(storageKey, String(terminalLight))
        } catch {
          // 无 localStorage 时只在当前会话生效。
        }
        return { terminalLight }
      }),
  }))
}

/** 解析某个终端标签当前的远端工作目录：tmux active window 的 pane_current_path > OSC 7 > 初始 cwd。 */
export function resolveTabCwd(
  tab: TerminalTab,
  windows: TmuxWindow[] | undefined,
  oscCwd: string | undefined,
): string | null {
  if (windows && windows.length > 0) {
    const active = windows.find((window) => window.active)
    if (active?.cwd) return active.cwd
  }
  return oscCwd ?? tab.cwd ?? null
}

/** 返回当前激活 tmux window 关联的 Pi 会话（若有）。 */
export function resolveTabPiSession(windows: TmuxWindow[] | undefined): TmuxPiSession | null {
  if (!windows || windows.length === 0) return null
  return windows.find((window) => window.active)?.pi_session ?? null
}
