import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { parse } from '@ursi/location'
import type {
  AgyCliConfig,
  AgyEffortLevel,
  AgyModeId,
  AgyPromptOptions,
  AgySession,
  AgySessionTaskResult,
  AgyTerminalTab,
  AgyUsage,
} from './types'

export interface AgyStoreController {
  apiBaseUrl: string
  openSession: (target: {
    sessionId: string
    cwd?: string
    title?: string
    isNew?: boolean
    model?: string
    mode?: string
    effort?: string
    initialPrompt?: string
  }) => void
  prompt: (options: AgyPromptOptions) => Promise<{
    sessionId: string
    answer: string | null
    structured: unknown | null
    task: AgySessionTaskResult
  }>
}

export interface AgyContextValue {
  apiBaseUrl: string
  sessions: AgySession[]
  activeSessions: AgySession[]
  loading: boolean
  error: string | null
  clearError: () => void
  tabs: AgyTerminalTab[]
  activeSessionId: string | null
  selectedCwd: string
  setSelectedCwd: (cwd: string) => void
  cliConfig: AgyCliConfig | null
  refreshCliConfig: () => Promise<void>
  usage: AgyUsage | null
  refreshUsage: (force?: boolean) => Promise<void>
  selectedModel: string
  setSelectedModel: (model: string) => void
  selectedMode: AgyModeId
  setSelectedMode: (mode: AgyModeId) => void
  selectedEffort: '' | AgyEffortLevel
  setSelectedEffort: (effort: '' | AgyEffortLevel) => void
  terminalLight: boolean
  toggleTerminalLight: () => void
  openSessionTab: (target: {
    sessionId: string
    cwd?: string
    title?: string
    isNew?: boolean
    model?: string
    mode?: string
    effort?: string
    initialPrompt?: string
  }) => void
  createNewSessionTab: (options?: { cwd?: string; initialPrompt?: string }) => Promise<void>
  closeSessionTab: (sessionId: string, killTmux?: boolean) => Promise<void>
  setActiveSessionId: (sessionId: string | null) => void
  updateTabStatus: (sessionId: string, status: AgyTerminalTab['status']) => void
  runPromptTask: (options: AgyPromptOptions) => Promise<{
    sessionId: string
    answer: string | null
    structured: unknown | null
    task: AgySessionTaskResult
  }>
  reloadSessions: () => Promise<void>
}

const AgyContext = createContext<AgyContextValue | null>(null)
const USAGE_POLL_MS = 5 * 60_000

export function createAgyController(apiBaseUrl: string, storageKey = 'ursi.agy') {
  const base = apiBaseUrl.replace(/\/+$/, '')
  let openListener: ((target: {
    sessionId: string
    cwd?: string
    title?: string
    isNew?: boolean
    model?: string
    mode?: string
    effort?: string
    initialPrompt?: string
  }) => void) | null = null
  let pendingOpen: {
    sessionId: string
    cwd?: string
    title?: string
    isNew?: boolean
    model?: string
    mode?: string
    effort?: string
    initialPrompt?: string
  } | null = null

  const prompt = async (options: AgyPromptOptions) => {
    const res = await fetch(`${base}/api/session-tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ...options, wait: options.wait ?? true }),
    })
    if (!res.ok) {
      const payload = (await res.json().catch(() => ({}))) as {
        error?: { message?: string }
      }
      throw new Error(payload.error?.message ?? `发起 Agy 任务失败 (HTTP ${res.status})`)
    }
    const data = (await res.json()) as { task: AgySessionTaskResult }
    return {
      sessionId: data.task.sessionId,
      answer: data.task.answer,
      structured: data.task.structured,
      task: data.task,
    }
  }

  return {
    apiBaseUrl: base,
    storageKey,
    openSession(target: {
      sessionId: string
      cwd?: string
      title?: string
      isNew?: boolean
      model?: string
      mode?: string
      effort?: string
      initialPrompt?: string
    }) {
      if (openListener) {
        openListener(target)
      } else {
        pendingOpen = target
      }
    },
    prompt,
    bindOpenListener(
      fn: ((target: {
        sessionId: string
        cwd?: string
        title?: string
        isNew?: boolean
        model?: string
        mode?: string
        effort?: string
        initialPrompt?: string
      }) => void) | null,
    ) {
      openListener = fn
      if (fn && pendingOpen) {
        const target = pendingOpen
        pendingOpen = null
        fn(target)
      }
    },
  }
}

/**
 * 文件栏选中位置 → agy 工作目录。返回服务端 `resolveCwdUri` 认得的形态：
 * 本机目录返回绝对路径，远程目录原样返回 `ssh://<设备>/abs/path`，文件 URI 取所在目录。
 */
export function resolveAgyCwdFromUri(uri: string | null | undefined): string {
  if (!uri) return ''
  try {
    const loc = parse(uri)
    if (loc.scheme === 'ssh') return loc.uri
    return loc.scheme === 'file' ? loc.path : ''
  } catch {
    return ''
  }
}

export interface AgyFsSelectionBindings {
  getSelectedLocation?: () => string | null
  subscribeSelectedLocation?: (listener: (uri: string | null) => void) => () => void
}

export function AgyProvider({
  controller,
  fsSelection,
  children,
}: {
  controller: ReturnType<typeof createAgyController>
  fsSelection?: AgyFsSelectionBindings
  children: ReactNode
}) {
  const { apiBaseUrl, storageKey } = controller
  const hasFsSelection = Boolean(fsSelection?.subscribeSelectedLocation || fsSelection?.getSelectedLocation)
  const [sessions, setSessions] = useState<AgySession[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tabs, setTabs] = useState<AgyTerminalTab[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)

  const [fsCwd, setFsCwd] = useState<string>(() =>
    resolveAgyCwdFromUri(fsSelection?.getSelectedLocation?.()),
  )
  const getSelectedLocation = fsSelection?.getSelectedLocation
  const subscribeSelectedLocation = fsSelection?.subscribeSelectedLocation

  useEffect(() => {
    if (!subscribeSelectedLocation && !getSelectedLocation) return
    if (getSelectedLocation) {
      setFsCwd(resolveAgyCwdFromUri(getSelectedLocation()))
    }
    if (!subscribeSelectedLocation) return
    return subscribeSelectedLocation((uri) => {
      setFsCwd(resolveAgyCwdFromUri(uri))
    })
  }, [getSelectedLocation, subscribeSelectedLocation])

  const [selectedCwdState, setSelectedCwdState] = useState<string>(() => {
    if (hasFsSelection) return ''
    try {
      return localStorage.getItem(`${storageKey}.cwd`)?.trim() ?? ''
    } catch {
      return ''
    }
  })

  const selectedCwd = hasFsSelection ? fsCwd : selectedCwdState

  const setSelectedCwd = useCallback(
    (cwd: string) => {
      if (hasFsSelection) return
      const next = cwd.trim()
      setSelectedCwdState(next)
      try {
        if (next) localStorage.setItem(`${storageKey}.cwd`, next)
        else localStorage.removeItem(`${storageKey}.cwd`)
      } catch {
        // ignore
      }
    },
    [hasFsSelection, storageKey],
  )

  const clearError = useCallback(() => setError(null), [])
  const [cliConfig, setCliConfig] = useState<AgyCliConfig | null>(null)
  const [usage, setUsage] = useState<AgyUsage | null>(null)
  const [selectedModel, setSelectedModelState] = useState<string>('')
  const [selectedMode, setSelectedModeState] = useState<AgyModeId>('auto')
  const [selectedEffort, setSelectedEffort] = useState<'' | AgyEffortLevel>('')
  const modelTouchedRef = useRef(false)
  const modeTouchedRef = useRef(false)

  const setSelectedModel = useCallback((model: string) => {
    modelTouchedRef.current = true
    setSelectedModelState(model)
  }, [])

  const setSelectedMode = useCallback((mode: AgyModeId) => {
    modeTouchedRef.current = true
    setSelectedModeState(mode)
  }, [])
  const [terminalLight, setTerminalLight] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(`${storageKey}.terminal-light`)
      return saved === null ? true : saved === '1'
    } catch {
      return true
    }
  })

  const toggleTerminalLight = useCallback(() => {
    setTerminalLight((prev) => {
      const next = !prev
      try {
        localStorage.setItem(`${storageKey}.terminal-light`, next ? '1' : '0')
      } catch {
        // ignore
      }
      return next
    })
  }, [storageKey])

  const sessionsRef = useRef<AgySession[]>([])
  sessionsRef.current = sessions

  const reloadSessions = useCallback(async () => {
    try {
      const res = await fetch(`${apiBaseUrl}/api/sessions`, {
        headers: { Accept: 'application/json' },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const payload = (await res.json()) as { sessions?: AgySession[] }
      const list = payload.sessions ?? []
      setSessions(list)
      setError(null)
      if (!hasFsSelection && list.length > 0 && list[0].cwd) {
        setSelectedCwdState((prev) => prev || list[0].cwd)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [apiBaseUrl])

  const refreshCliConfig = useCallback(async (force = false) => {
    try {
      const qs = force ? '?refresh=1' : ''
      const res = await fetch(`${apiBaseUrl}/api/config${qs}`, {
        headers: { Accept: 'application/json' },
      })
      if (!res.ok) return
      const cfg = (await res.json()) as AgyCliConfig
      setCliConfig(cfg)
      if (!hasFsSelection && cfg.defaultCwd) {
        setSelectedCwdState((prev) => prev || cfg.defaultCwd || '')
      }
      if (!modelTouchedRef.current && cfg.defaults.model) {
        setSelectedModelState(cfg.defaults.model)
      }
      if (!modeTouchedRef.current) {
        setSelectedModeState(cfg.defaults.mode)
      }
    } catch {
      // ignore
    }
  }, [apiBaseUrl])

  const refreshUsage = useCallback(
    async (force = false) => {
      try {
        const qs = force ? '?refresh=1' : ''
        const res = await fetch(`${apiBaseUrl}/api/usage${qs}`, {
          headers: { Accept: 'application/json' },
        })
        if (!res.ok) return
        setUsage((await res.json()) as AgyUsage)
      } catch {
        // 额度只是辅助信息，读不到就保留上次结果
      }
    },
    [apiBaseUrl],
  )

  useEffect(() => {
    void reloadSessions()
    void refreshCliConfig(false)
    void refreshUsage()
  }, [reloadSessions, refreshCliConfig, refreshUsage])

  // 服务端缓存 5 分钟并合并并发请求，这里只需定时读取；页面不可见时跳过，回到前台立刻补读。
  useEffect(() => {
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refreshUsage()
      }
    }, USAGE_POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshUsage()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refreshUsage])

  // 订阅 SSE 集合流实时更新活跃会话，收到 removed 时直接从侧边栏与终端实例中移除
  useEffect(() => {
    if (typeof EventSource === 'undefined') return
    const es = new EventSource(`${apiBaseUrl}/api/sessions/events`)
    es.onmessage = (event: MessageEvent<string>) => {
      try {
        const frame = JSON.parse(event.data) as {
          type?: string
          sessions?: AgySession[]
          ids?: string[]
        }
        if (frame.type === 'snapshot') {
          const incoming = frame.sessions ?? []
          const aliveIds = new Set(incoming.map((item) => item.id))
          setSessions(
            [...incoming].sort((a, b) => b.telemetry.startedAt - a.telemetry.startedAt),
          )
          setTabs((prev) => {
            const next = prev.filter((item) => aliveIds.has(item.sessionId))
            setActiveSessionId((curr) =>
              curr && !aliveIds.has(curr) ? (next[next.length - 1]?.sessionId ?? null) : curr,
            )
            return next
          })
        } else if (frame.type === 'upserted') {
          const incoming = frame.sessions ?? []
          setSessions((prev) => {
            const byId = new Map(prev.map((item) => [item.id, item]))
            for (const item of incoming) {
              byId.set(item.id, item)
            }
            return [...byId.values()].sort(
              (a, b) => b.telemetry.startedAt - a.telemetry.startedAt,
            )
          })
        } else if (frame.type === 'removed' && Array.isArray(frame.ids)) {
          const removedSet = new Set(frame.ids)
          setSessions((prev) => prev.filter((item) => !removedSet.has(item.id)))
          setTabs((prev) => {
            const next = prev.filter((item) => !removedSet.has(item.sessionId))
            setActiveSessionId((curr) =>
              curr && removedSet.has(curr) ? (next[next.length - 1]?.sessionId ?? null) : curr,
            )
            return next
          })
        }
      } catch {
        // ignore
      }
    }
    return () => es.close()
  }, [apiBaseUrl])

  const openSessionTab = useCallback(
    (target: {
      sessionId: string
      cwd?: string
      title?: string
      isNew?: boolean
      model?: string
      mode?: string
      effort?: string
      initialPrompt?: string
    }) => {
      const found = sessionsRef.current.find((s) => s.id === target.sessionId)
      const resolvedCwd = target.cwd || found?.cwd || selectedCwd
      const resolvedTitle =
        target.title ||
        found?.title ||
        found?.firstMessage ||
        `Agy #${target.sessionId.slice(0, 8)}`
      const isExternal = found !== undefined && found.originated !== 'web' && !target.isNew

      if (!isExternal) {
        setTabs((prev) => {
          if (prev.some((tab) => tab.sessionId === target.sessionId)) {
            return prev
          }
          return [
            ...prev,
            {
              sessionId: target.sessionId,
              isNew: target.isNew === true,
              cwd: resolvedCwd,
              title: resolvedTitle,
              model: target.model,
              mode: target.mode,
              effort: target.effort,
              initialPrompt: target.initialPrompt,
              status: 'connecting',
            },
          ]
        })
      }
      setActiveSessionId(target.sessionId)
      if (resolvedCwd) setSelectedCwd(resolvedCwd)
    },
    [selectedCwd],
  )

  useEffect(() => {
    controller.bindOpenListener(openSessionTab)
    return () => controller.bindOpenListener(null)
  }, [controller, openSessionTab])

  const createNewSessionTab = useCallback(
    async (options?: { cwd?: string; initialPrompt?: string }) => {
      const cwd = options?.cwd || selectedCwd
      if (!cwd) {
        setError(hasFsSelection ? '请先在右侧文件栏选择工作目录' : '请先选择工作目录')
        return
      }
      try {
        const res = await fetch(`${apiBaseUrl}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            cwd,
            model: selectedModel || undefined,
            mode: selectedMode || undefined,
            effort: selectedEffort || undefined,
            initialPrompt: options?.initialPrompt,
          }),
        })
        if (!res.ok) {
          const errPayload = (await res.json().catch(() => ({}))) as {
            error?: { message?: string }
          }
          throw new Error(errPayload.error?.message ?? `新建会话失败 (HTTP ${res.status})`)
        }
        const data = (await res.json()) as { session: AgySession }
        setError(null)
        openSessionTab({
          sessionId: data.session.id,
          cwd: data.session.cwd,
          title: data.session.title ?? `新会话 · ${data.session.projectName}`,
          isNew: true,
          model: selectedModel || undefined,
          mode: selectedMode || undefined,
          effort: selectedEffort || undefined,
          initialPrompt: options?.initialPrompt,
        })
        await reloadSessions()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [apiBaseUrl, hasFsSelection, openSessionTab, reloadSessions, selectedCwd, selectedEffort, selectedMode, selectedModel],
  )

  const closeSessionTab = useCallback(
    async (sessionId: string, killTmux = false) => {
      const target = sessionsRef.current.find((s) => s.id === sessionId)
      const isManagedWeb = !target || target.originated === 'web'
      if (killTmux && isManagedWeb) {
        await fetch(`${apiBaseUrl}/api/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'DELETE',
        }).catch(() => undefined)
        setSessions((prev) => prev.filter((item) => item.id !== sessionId))
      }
      setTabs((prev) => {
        const next = prev.filter((item) => item.sessionId !== sessionId)
        setActiveSessionId((curr) =>
          curr === sessionId ? (next[next.length - 1]?.sessionId ?? null) : curr,
        )
        return next
      })
      if (killTmux && isManagedWeb) await reloadSessions()
    },
    [apiBaseUrl, reloadSessions],
  )

  const updateTabStatus = useCallback(
    (sessionId: string, status: AgyTerminalTab['status']) => {
      if (status === 'ended') {
        void closeSessionTab(sessionId, true)
        return
      }
      setTabs((prev) =>
        prev.map((tab) => (tab.sessionId === sessionId ? { ...tab, status } : tab)),
      )
    },
    [closeSessionTab],
  )

  const runPromptTask = useCallback(
    async (options: AgyPromptOptions) => {
      const cwd = options.cwd || selectedCwd
      if (!cwd) {
        throw new Error(hasFsSelection ? '请先在右侧文件栏选择工作目录' : '请先选择工作目录')
      }
      const result = await controller.prompt({
        ...options,
        cwd,
        model: options.model || selectedModel || undefined,
        mode: options.mode || (selectedMode || undefined),
        effort: options.effort || (selectedEffort || undefined),
      })
      await reloadSessions()
      return result
    },
    [controller, hasFsSelection, reloadSessions, selectedCwd, selectedEffort, selectedMode, selectedModel],
  )

  const activeSessions = useMemo(
    () => sessions.filter((s) => s.runtimes.length > 0 || s.state === 'running'),
    [sessions],
  )

  const value = useMemo<AgyContextValue>(
    () => ({
      apiBaseUrl,
      sessions,
      activeSessions,
      loading,
      error,
      clearError,
      tabs,
      activeSessionId,
      selectedCwd,
      setSelectedCwd,
      cliConfig,
      refreshCliConfig: () => refreshCliConfig(true),
      usage,
      refreshUsage,
      selectedModel,
      setSelectedModel,
      selectedMode,
      setSelectedMode,
      selectedEffort,
      setSelectedEffort,
      terminalLight,
      toggleTerminalLight,
      openSessionTab,
      createNewSessionTab,
      closeSessionTab,
      setActiveSessionId,
      updateTabStatus,
      runPromptTask,
      reloadSessions,
    }),
    [
      apiBaseUrl,
      sessions,
      activeSessions,
      loading,
      error,
      clearError,
      tabs,
      activeSessionId,
      selectedCwd,
      cliConfig,
      refreshCliConfig,
      usage,
      refreshUsage,
      selectedModel,
      selectedMode,
      selectedEffort,
      terminalLight,
      toggleTerminalLight,
      openSessionTab,
      createNewSessionTab,
      closeSessionTab,
      updateTabStatus,
      runPromptTask,
      reloadSessions,
    ],
  )

  return <AgyContext.Provider value={value}>{children}</AgyContext.Provider>
}

export function useAgyStore(): AgyContextValue {
  const ctx = useContext(AgyContext)
  if (!ctx) throw new Error('useAgyStore 必须在 AgyProvider 内使用')
  return ctx
}
