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
import type {
  AgyPromptOptions,
  AgySession,
  AgySessionTaskResult,
  AgyTerminalTab,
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
  tabs: AgyTerminalTab[]
  activeSessionId: string | null
  selectedCwd: string
  setSelectedCwd: (cwd: string) => void
  selectedModel: string
  setSelectedModel: (model: string) => void
  selectedMode: 'auto' | 'accept-edits' | 'plan'
  setSelectedMode: (mode: 'auto' | 'accept-edits' | 'plan') => void
  selectedEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  setSelectedEffort: (effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max') => void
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

export function AgyProvider({
  controller,
  children,
}: {
  controller: ReturnType<typeof createAgyController>
  children: ReactNode
}) {
  const { apiBaseUrl, storageKey } = controller
  const [sessions, setSessions] = useState<AgySession[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tabs, setTabs] = useState<AgyTerminalTab[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)

  const [selectedCwd, setSelectedCwd] = useState<string>('/data/dev/ursi-flow')
  const [selectedModel, setSelectedModel] = useState<string>('pro')
  const [selectedMode, setSelectedMode] = useState<'auto' | 'accept-edits' | 'plan'>('auto')
  const [selectedEffort, setSelectedEffort] = useState<'low' | 'medium' | 'high' | 'xhigh' | 'max'>('medium')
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
      if (list.length > 0 && list[0].cwd) {
        setSelectedCwd((prev) => prev || list[0].cwd)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [apiBaseUrl])

  useEffect(() => {
    void reloadSessions()
  }, [reloadSessions])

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
      const res = await fetch(`${apiBaseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          cwd,
          model: selectedModel,
          mode: selectedMode,
          effort: selectedEffort,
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
      openSessionTab({
        sessionId: data.session.id,
        cwd: data.session.cwd,
        title: data.session.title ?? `新会话 · ${data.session.projectName}`,
        isNew: true,
        model: selectedModel,
        mode: selectedMode,
        effort: selectedEffort,
        initialPrompt: options?.initialPrompt,
      })
      await reloadSessions()
    },
    [apiBaseUrl, openSessionTab, reloadSessions, selectedCwd, selectedEffort, selectedMode, selectedModel],
  )

  const closeSessionTab = useCallback(
    async (sessionId: string, killTmux = false) => {
      if (killTmux) {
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
      if (killTmux) await reloadSessions()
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
      const result = await controller.prompt({
        cwd: options.cwd || selectedCwd,
        model: options.model || selectedModel,
        mode: options.mode || selectedMode,
        effort: options.effort || selectedEffort,
        ...options,
      })
      await reloadSessions()
      return result
    },
    [controller, reloadSessions, selectedCwd, selectedEffort, selectedMode, selectedModel],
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
      tabs,
      activeSessionId,
      selectedCwd,
      setSelectedCwd,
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
      tabs,
      activeSessionId,
      selectedCwd,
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
