import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPaneApi, type PaneConfigSummary, type PaneSessionEntity, type PaneSseMessage } from './api.ts'

export interface PendingLaunch {
  id: string
  configId: string
  cwd: string
  isNew: boolean
  options?: Record<string, string>
}

interface PaneStoreValue {
  configs: PaneConfigSummary[]
  panes: PaneSessionEntity[]
  activeId: string | null
  pendingLaunches: Record<string, PendingLaunch>
  error: string | null
  selectPane: (id: string) => void
  openPane: (opts: { configId?: string; cwd?: string; id?: string; options?: Record<string, string> }) => string
  closePane: (id: string) => Promise<void>
  refresh: () => Promise<void>
  api: ReturnType<typeof createPaneApi>
}

const PaneContext = createContext<PaneStoreValue | null>(null)

export function usePaneStore(): PaneStoreValue {
  const ctx = useContext(PaneContext)
  if (!ctx) throw new Error('usePaneStore must be used inside PaneProvider')
  return ctx
}

function makeShortUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function PaneProvider({
  baseUrl = '',
  defaultCwd = '',
  children,
}: {
  baseUrl?: string
  defaultCwd?: string
  children: ReactNode
}) {
  const api = useMemo(() => createPaneApi(baseUrl), [baseUrl])
  const [configs, setConfigs] = useState<PaneConfigSummary[]>([])
  const [panes, setPanes] = useState<PaneSessionEntity[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [pendingLaunches, setPendingLaunches] = useState<Record<string, PendingLaunch>>({})
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    try {
      const [cfgs, synced] = await Promise.all([api.listConfigs(), api.syncPanes()])
      if (!mountedRef.current) return
      setConfigs(cfgs)
      setPanes(synced.panes)
      setError(null)
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [api])

  useEffect(() => {
    void refresh()
    const es = new EventSource(api.eventsUrl())
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as PaneSseMessage
        if (msg.type === 'snapshot' && Array.isArray(msg.panes)) {
          setPanes(msg.panes)
        } else if (msg.type === 'delta') {
          setPanes((prev) => {
            const map = new Map(prev.map((p) => [p.id, p]))
            for (const id of msg.removed ?? []) map.delete(id)
            for (const item of msg.upserted ?? []) map.set(item.id, item)
            return [...map.values()].sort(
              (a, b) => a.locationUri.localeCompare(b.locationUri) || a.id.localeCompare(b.id),
            )
          })
          if ((msg.removed ?? []).length > 0) {
            setPendingLaunches((prev) => {
              const next = { ...prev }
              let changed = false
              for (const id of msg.removed ?? []) {
                if (next[id]) {
                  delete next[id]
                  changed = true
                }
              }
              return changed ? next : prev
            })
          }
        }
      } catch {
        // ignore bad SSE frame
      }
    }
    return () => es.close()
  }, [api, refresh])

  const selectPane = useCallback((id: string) => {
    setActiveId(id)
  }, [])

  const openPane = useCallback(
    (opts: { configId?: string; cwd?: string; id?: string; options?: Record<string, string> }) => {
      const id = opts.id || makeShortUuid()
      const configId = opts.configId || configs[0]?.id || 'shell'
      const cwd = opts.cwd || defaultCwd || '/'
      setPendingLaunches((prev) => ({
        ...prev,
        [id]: { id, configId, cwd, isNew: !opts.id, options: opts.options },
      }))
      setActiveId(id)
      return id
    },
    [configs, defaultCwd],
  )

  const closePane = useCallback(
    async (id: string) => {
      const target = panes.find((p) => p.id === id)
      setPendingLaunches((prev) => {
        if (!prev[id]) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
      if (activeId === id) setActiveId(null)
      try {
        await api.killPane(id, target?.configId, target?.locationUri)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [activeId, api, panes],
  )

  const value = useMemo<PaneStoreValue>(
    () => ({
      configs,
      panes,
      activeId,
      pendingLaunches,
      error,
      selectPane,
      openPane,
      closePane,
      refresh,
      api,
    }),
    [activeId, closePane, configs, error, openPane, panes, pendingLaunches, refresh, selectPane, api],
  )

  return <PaneContext.Provider value={value}>{children}</PaneContext.Provider>
}
