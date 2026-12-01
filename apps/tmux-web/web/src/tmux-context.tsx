import { createContext, useContext, useEffect, type ReactNode } from 'react'
import { parse } from '@ursi/location'
import { useStore, type StoreApi, type UseBoundStore } from 'zustand'
import { TmuxApi } from './api/client'
import type { TerminalEvent } from './terminal/bridge'
import { createTmuxStore, type TmuxStoreState, type TerminalState } from './store/tmux-store'

/** 宿主注入给 tmux-web 的跨模块能力：文件栏联动（不 import fs-web）。 */
export interface TmuxHostBindings {
  /** 被动同步当前激活终端的远端工作目录（位置 URI）。 */
  syncFilesLocation?: (target: { uri: string; source?: string; label?: string } | null) => void
  /** 主动在文件栏打开指定目录或终端输出里的文件路径。 */
  openInFiles?: (target: { uri: string; source?: string; label?: string; filePath?: string }) => Promise<void>
  /** 读取 fs-web 当前选中的目录位置 URI（file:///... 或 ssh://<device>/...）。 */
  getSelectedLocation?: () => string | null
}

/**
 * 从 fs-web 选中的位置 URI 解析出匹配指定设备的设备内目录路径；
 * 设备不匹配或未选中时返回 undefined。
 */
export function resolveSelectedCwdForDevice(
  device: string,
  getSelectedLocation?: () => string | null,
): string | undefined {
  const uri = getSelectedLocation?.()
  if (!uri) return undefined
  try {
    const loc = parse(uri)
    if (loc.scheme === 'ssh' && loc.device === device) return loc.path
    if (loc.scheme === 'file' && device === 'local') return loc.path
    return undefined
  } catch {
    return undefined
  }
}

const NO_HOST: TmuxHostBindings = {}
const HostContext = createContext<TmuxHostBindings>(NO_HOST)

export function useTmuxHost(): TmuxHostBindings {
  return useContext(HostContext)
}

/** tmux-web 的一条运行实例：API 通道 + store。工厂创建，一页一个实例。 */
export interface TmuxController {
  api: TmuxApi
  store: UseBoundStore<StoreApi<TmuxStoreState>>
}

export interface TmuxControllerOptions {
  /** API 前缀。缺省 `/api`（独立入口）；嵌入工作区由宿主注入 `/api/tmux-web`。与 todo/fs 模块的字段名一致。 */
  apiBaseUrl?: string
  /** 亮暗主题 localStorage 键。缺省 `tmux.terminal-light`。 */
  storageKey?: string
  /** 宿主注入的跨模块能力。 */
  host?: TmuxHostBindings
}

export function createTmuxController(options: TmuxControllerOptions = {}): TmuxController {
  const api = new TmuxApi({ baseUrl: options.apiBaseUrl })
  const store = createTmuxStore({ api, storageKey: options.storageKey })
  return { api, store }
}

const ControllerContext = createContext<TmuxController | null>(null)

export function TmuxControllerProvider({
  controller,
  children,
}: {
  controller: TmuxController
  children?: ReactNode
}) {
  return <ControllerContext.Provider value={controller}>{children}</ControllerContext.Provider>
}

export function useTmuxController(): TmuxController {
  const controller = useContext(ControllerContext)
  if (!controller) throw new Error('tmux-web: 缺少 TmuxControllerProvider')
  return controller
}

/** 组件侧的 store 钩子：与模块级单例时代的 `useTmuxStore(selector)` 用法一致。 */
export function useTmuxStore<T>(selector: (state: TmuxStoreState) => T): T {
  const { store } = useTmuxController()
  return useStore(store, selector)
}

/**
 * 模块 Provider：一个 controller + 一次设备清单加载，侧边栏与工作区共用。
 * 必须是纯上下文组件，不能渲染布局 DOM。
 */
export function TmuxModuleProvider({
  controller,
  host = NO_HOST,
  children,
}: {
  controller: TmuxController
  host?: TmuxHostBindings
  children?: ReactNode
}) {
  return (
    <HostContext.Provider value={host}>
      <TmuxControllerProvider controller={controller}>
        <TmuxBootstrap>{children}</TmuxBootstrap>
      </TmuxControllerProvider>
    </HostContext.Provider>
  )
}

function TmuxBootstrap({ children }: { children?: ReactNode }) {
  const { store } = useTmuxController()
  const loadDevices = store((state) => state.loadDevices)
  // loadDevices 自己把失败写成 notice：清单拉不到时树留空，页面照常可用。
  useEffect(() => {
    void loadDevices()
  }, [loadDevices])
  return (
    <>
      <TmuxMetricsPolling />
      {children}
    </>
  )
}

/** 指标轮询间隔：兼顾状态栏新鲜度与每次采样一条 ssh 的成本。 */
const METRICS_POLL_MS = 15_000

/**
 * 只给「有 live 终端」的设备采样。live 集合变化才重建定时器，
 * 没有连接中设备时一次请求都不发（折叠模块后终端卸载，集合自然清空）。
 */
function TmuxMetricsPolling() {
  const { store } = useTmuxController()
  // 设备名是大小写敏感的标识，按码位序排，不折叠大小写；用换行拼键（设备名不含换行）。
  const liveKey = useTmuxStore((state) =>
    Array.from(
      new Set(state.terminals.filter((tab) => tab.state === 'live').map((tab) => tab.device)),
    )
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      .join('\n'),
  )
  // 打开面板时立即补一轮，不用等下一个周期。
  const resourcesOpen = useTmuxStore((state) => state.resourcesOpen)

  useEffect(() => {
    const devices = liveKey ? liveKey.split('\n') : []
    store.getState().retainMetrics(devices)
    if (devices.length === 0) return
    let cancelled = false
    const tick = (): void => {
      if (cancelled) return
      for (const device of devices) void store.getState().refreshMetrics(device)
    }
    tick()
    const timer = setInterval(tick, METRICS_POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [liveKey, resourcesOpen, store])

  return null
}

/** 模块根容器（.tmux-embed）：右键菜单的 portal 目标与绝对定位坐标系。 */
const ContainerContext = createContext<HTMLElement | null>(null)

export const TmuxContainerProvider = ContainerContext.Provider

export function useTmuxContainer(): HTMLElement | null {
  return useContext(ContainerContext)
}

/** 把 WS 事件映射到 store 的终端生命周期：closed 事件即 ended，不是卸载。 */
export function terminalStateTo(event: TerminalEvent): TerminalState {
  return event.kind === 'error' ? 'error' : 'ended'
}
