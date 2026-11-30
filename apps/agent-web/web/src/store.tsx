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
  applyPiCollectionFrame,
  parsePiCollectionFrame,
  toPiSessionCard,
  type PiCollectionState,
  type PiRawSession,
} from './pi-source'
import { sortSessionCards, type AgentSessionCardModel } from './types'

const POLL_INTERVAL_MS = 10_000
const FIRST_FRAME_TIMEOUT_MS = 6_000

export type PhaseFilter = 'all' | 'output' | 'wait'

export interface AgentStoreValue {
  cards: AgentSessionCardModel[]
  filteredCards: AgentSessionCardModel[]
  loading: boolean
  error: string | null
  sourceMode: 'stream' | 'poll'
  heartbeatDetected: boolean
  filter: PhaseFilter
  setFilter: (filter: PhaseFilter) => void
  agentFilter: string
  setAgentFilter: (agent: string) => void
  query: string
  setQuery: (query: string) => void
  reload: () => void
}

const AgentStoreContext = createContext<AgentStoreValue | null>(null)

export function AgentProvider({
  piApiBaseUrl = '/api/pi',
  extraCards = [],
  children,
}: {
  piApiBaseUrl?: string
  /** 预留给其它 Agent 数据源（如 agy）注入的卡片列表 */
  extraCards?: AgentSessionCardModel[]
  children: ReactNode
}) {
  const base = piApiBaseUrl.replace(/\/+$/, '')
  const [piCards, setPiCards] = useState<AgentSessionCardModel[]>([])
  const [heartbeatDetected, setHeartbeatDetected] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [sourceMode, setSourceMode] = useState<'stream' | 'poll'>('stream')

  const [filter, setFilter] = useState<PhaseFilter>('all')
  const [agentFilter, setAgentFilter] = useState<string>('all')
  const [query, setQuery] = useState('')

  const collectionRef = useRef<PiCollectionState | null>(null)
  const revisionRef = useRef<number | undefined>(undefined)
  const streamingRef = useRef(false)
  const [polling, setPolling] = useState(false)

  const fetchSnapshot = useCallback(
    async (background = false) => {
      if (!background) setLoading(true)
      try {
        const sinceQuery =
          background && revisionRef.current !== undefined ? `?since=${revisionRef.current}` : ''
        const res = await fetch(`${base}/api/sessions${sinceQuery}`, {
          headers: { Accept: 'application/json' },
        })
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`)
        }
        const payload = (await res.json()) as {
          notModified?: boolean
          revision?: number
          heartbeatDetected?: boolean
          sessions?: PiRawSession[]
        }
        setError(null)
        if (payload.notModified) return
        revisionRef.current = payload.revision ?? 0
        setHeartbeatDetected(payload.heartbeatDetected === true)
        const list = (payload.sessions ?? []).map(toPiSessionCard)
        setPiCards(list)
        setSourceMode('poll')
      } catch (err) {
        if (!background) {
          setError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (!background) setLoading(false)
      }
    },
    [base],
  )

  useEffect(() => {
    void fetchSnapshot(false)
  }, [fetchSnapshot])

  useEffect(() => {
    if (!polling) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchSnapshot(true)
      }
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [polling, fetchSnapshot])

  useEffect(() => {
    if (typeof EventSource === 'undefined') {
      setPolling(true)
      return
    }
    const es = new EventSource(`${base}/api/sessions/events`)
    let gotSnapshot = false
    const timeout = setTimeout(() => {
      if (!gotSnapshot) setPolling(true)
    }, FIRST_FRAME_TIMEOUT_MS)

    es.onerror = () => {
      streamingRef.current = false
      setPolling(true)
    }

    es.onmessage = (event: MessageEvent<string>) => {
      const frame = parsePiCollectionFrame(event.data)
      if (!frame) return
      if (frame.type === 'snapshot') {
        gotSnapshot = true
        clearTimeout(timeout)
        streamingRef.current = true
        setPolling(false)
        setError(null)
        setLoading(false)
      }
      if (!streamingRef.current && frame.type !== 'snapshot') return
      const next = applyPiCollectionFrame(collectionRef.current, frame)
      if (!next) return
      collectionRef.current = next
      revisionRef.current = next.revision
      setHeartbeatDetected(next.heartbeatDetected)
      setPiCards([...next.byId.values()])
      setSourceMode('stream')
    }

    return () => {
      clearTimeout(timeout)
      es.close()
      streamingRef.current = false
    }
  }, [base])

  const cards = useMemo(
    () => sortSessionCards([...piCards, ...extraCards]),
    [piCards, extraCards],
  )

  const filteredCards = useMemo(() => {
    const q = query.trim().toLowerCase()
    return cards.filter((card) => {
      if (filter === 'output' && card.phase.category !== 'output') return false
      if (filter === 'wait' && card.phase.category !== 'wait') return false
      if (agentFilter !== 'all' && card.agentType !== agentFilter) return false
      if (q) {
        const hay = [
          card.agentType,
          card.sessionId,
          card.title,
          card.description,
          card.firstPrompt,
          card.cwd,
          card.projectName,
          card.model ?? '',
          card.phase.substate,
        ]
          .join(' ')
          .toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [cards, filter, agentFilter, query])

  const reload = useCallback(() => {
    void fetchSnapshot(false)
  }, [fetchSnapshot])

  const value = useMemo<AgentStoreValue>(
    () => ({
      cards,
      filteredCards,
      loading,
      error,
      sourceMode,
      heartbeatDetected,
      filter,
      setFilter,
      agentFilter,
      setAgentFilter,
      query,
      setQuery,
      reload,
    }),
    [
      cards,
      filteredCards,
      loading,
      error,
      sourceMode,
      heartbeatDetected,
      filter,
      agentFilter,
      query,
      reload,
    ],
  )

  return <AgentStoreContext.Provider value={value}>{children}</AgentStoreContext.Provider>
}

export function useAgentStore(): AgentStoreValue {
  const value = useContext(AgentStoreContext)
  if (!value) throw new Error('useAgentStore 必须在 AgentProvider 内使用')
  return value
}
