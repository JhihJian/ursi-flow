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
  type SessionsApi,
  type SessionRow,
} from './api'
import { useSessions } from './hooks/useSessions'

export type NoticeKind = 'info' | 'error'

export interface Notice {
  kind: NoticeKind
  message: string
}

export interface SessionsControllerOptions {
  apiBaseUrl?: string
  home?: string | null
  onNotice?: (notice: Notice) => void
  onDeleted?: (sessionId: string) => void
  onEvict?: (sessionId: string) => Promise<void>
}

export interface SessionsController {
  api: SessionsApi
  home: string | null
  query: string
  setQuery: (query: string) => void
  deleteSession: (row: SessionRow) => void
  evictSession: (sessionId: string) => Promise<void>
  notice: Notice | null
  clearNotice: () => void
  notify: (notice: Notice) => void
  listing: ReturnType<typeof useSessions>['listing']
  loading: boolean
  error: string | null
  reload: () => void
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
  const home = options.home ?? null
  const [query, setQuery] = useState('')
  const [notice, setNotice] = useState<Notice | null>(null)

  const lastHome = useRef(home)
  useEffect(() => {
    if (lastHome.current === home) return
    lastHome.current = home
    setQuery('')
  }, [home])

  const notify = useCallback(
    (next: Notice) => {
      if (options.onNotice) options.onNotice(next)
      else setNotice(next)
    },
    [options.onNotice],
  )

  const { listing, loading, error, reload } = useSessions(home, api)

  const deleteSession = useCallback(
    (row: SessionRow) => {
      void api
        .deleteSession(row.id)
        .then(() => {
          options.onDeleted?.(row.id)
          reload()
        })
        .catch((failure: unknown) =>
          notify({ kind: 'error', message: `删除失败：${errorText(failure)}` }),
        )
    },
    [api, reload, notify, options.onDeleted],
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
    home,
    query,
    setQuery,
    deleteSession,
    evictSession,
    notice,
    clearNotice: () => setNotice(null),
    notify,
    listing,
    loading,
    error,
    reload,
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
