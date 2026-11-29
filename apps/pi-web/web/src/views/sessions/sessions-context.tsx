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
import {
  createSessionsApi,
  NO_ROWS,
  type Prefs,
  type SessionsApi,
  type SessionRow,
  type SessionRuntime,
} from './api'
import { useSessions } from './hooks/useSessions'
import { indexRuntimesByFile } from './live'

export type NoticeKind = 'info' | 'error'

export interface Notice {
  kind: NoticeKind
  message: string
}

export interface SessionsControllerOptions {
  apiBaseUrl?: string
  storageKey?: string
  initialRoot?: string
  onNotice?: (notice: Notice) => void
  onDeleted?: (sessionId: string) => void
  onEvict?: (sessionId: string) => Promise<void>
}

export interface SessionsController {
  api: SessionsApi
  root: string | null
  query: string
  setQuery: (query: string) => void
  pinnedProjects: string[]
  togglePin: (projectKey: string, pinned: boolean) => void
  deleteSession: (row: SessionRow) => void
  evictSession: (sessionId: string) => Promise<void>
  notice: Notice | null
  clearNotice: () => void
  notify: (notice: Notice) => void
  listing: ReturnType<typeof useSessions>['listing']
  loading: boolean
  error: string | null
  reload: () => void
  runtimeByPath: Map<string, SessionRuntime[]>
  heartbeatDetected: boolean
}

export function SessionsProvider({
  options,
  children,
}: {
  options: SessionsControllerOptions
  children: ReactNode
}) {
  const api = useMemo(() => createSessionsApi(options.apiBaseUrl ?? '/api'), [options.apiBaseUrl])
  const root = options.initialRoot ?? null
  const [query, setQuery] = useState('')
  const [pinnedProjects, setPinnedProjects] = useState<string[]>([])
  const [notice, setNotice] = useState<Notice | null>(null)

  const lastRoot = useRef(root)
  useEffect(() => {
    if (lastRoot.current === root) return
    lastRoot.current = root
    setQuery('')
  }, [root])

  const notify = useCallback(
    (next: Notice) => {
      if (options.onNotice) options.onNotice(next)
      else setNotice(next)
    },
    [options.onNotice],
  )

  useEffect(() => {
    void api
      .fetchPrefs()
      .then((prefs: Prefs) => setPinnedProjects(prefs.pinnedProjects))
      .catch(() => setPinnedProjects([]))
  }, [api])

  const { listing, loading, error, reload } = useSessions(root, api)
  const runtimeByPath = useMemo(() => indexRuntimesByFile(listing?.sessions ?? NO_ROWS), [listing])

  const pinnedRef = useRef(pinnedProjects)
  pinnedRef.current = pinnedProjects
  const togglePin = useCallback(
    (projectKey: string, pinned: boolean) => {
      const previous = pinnedRef.current
      const next = pinned
        ? [projectKey, ...previous.filter((key) => key !== projectKey)]
        : previous.filter((key) => key !== projectKey)
      setPinnedProjects(next)
      void api
        .updatePrefs(pinned ? { pin: projectKey } : { unpin: projectKey })
        .then((prefs) => setPinnedProjects(prefs.pinnedProjects))
        .catch((failure: unknown) => {
          setPinnedProjects(previous)
          notify({ kind: 'error', message: `无法保存关注设置：${errorText(failure)}` })
        })
    },
    [api, notify],
  )

  const deleteSession = useCallback(
    (row: SessionRow) => {
      if (!root) return
      void api
        .deleteSession(root, row.id)
        .then(() => {
          options.onDeleted?.(row.id)
          reload()
        })
        .catch((failure: unknown) =>
          notify({ kind: 'error', message: `删除失败：${errorText(failure)}` }),
        )
    },
    [api, root, reload, notify, options.onDeleted],
  )

  const evictSession = useCallback(
    async (sessionId: string) => {
      try {
        await options.onEvict?.(sessionId)
      } catch (failure) {
        notify({ kind: 'error', message: `释放失败：${errorText(failure)}` })
      }
    },
    [notify, options.onEvict],
  )

  const value: SessionsController = {
    api,
    root,
    query,
    setQuery,
    pinnedProjects,
    togglePin,
    deleteSession,
    evictSession,
    notice,
    clearNotice: () => setNotice(null),
    notify,
    listing,
    loading,
    error,
    reload,
    runtimeByPath,
    heartbeatDetected: listing?.heartbeatDetected ?? false,
  }

  return <SessionsContext.Provider value={value}>{children}</SessionsContext.Provider>
}

const SessionsContext = createContext<SessionsController | null>(null)

export function useSessionsController(): SessionsController {
  const value = useContext(SessionsContext)
  if (!value) throw new Error('useSessionsController 必须在 SessionsProvider 内使用')
  return value
}

export function errorText(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure)
}
