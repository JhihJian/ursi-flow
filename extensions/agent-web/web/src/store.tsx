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
  applyAgyCollectionFrame,
  parseAgyCollectionFrame,
  toAgySessionCard,
  type AgyRawSession,
} from './agy-source'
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
  agyApiBaseUrl = '/api/agy',
  extraCards = [],
  children,
}: {
  piApiBaseUrl?: string
  agyApiBaseUrl?: string
  /** 预留给其它 Agent 数据源注入的卡片列表 */
  extraCards?: AgentSessionCardModel[]
  children: ReactNode
}) {
  const piBase = piApiBaseUrl.replace(/\/+$/, '')
  const agyBase = agyApiBaseUrl.replace(/\/+$/, '')

  const [piCards, setPiCards] = useState<AgentSessionCardModel[]>([])
  const [agyCards, setAgyCards] = useState<AgentSessionCardModel[]>([])
  const [heartbeatDetected, setHeartbeatDetected] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [sourceMode, setSourceMode] = useState<'stream' | 'poll'>('stream')

  const [filter, setFilter] = useState<PhaseFilter>('all')
  const [agentFilter, setAgentFilter] = useState<string>('all')
  const [query, setQuery] = useState('')

  const piCollectionRef = useRef<PiCollectionState | null>(null)
  const piRevisionRef = useRef<number | undefined>(undefined)
  const piStreamingRef = useRef(false)
  const [piPolling, setPiPolling] = useState(false)

  const agyCollectionRef = useRef<PiCollectionState | null>(null)
  const agyRevisionRef = useRef<number | undefined>(undefined)
  const agyStreamingRef = useRef(false)
  const [agyPolling, setAgyPolling] = useState(false)

  const fetchPiSnapshot = useCallback(
    async (background = false) => {
      if (!background) setLoading(true)
      try {
        const sinceQuery =
          background && piRevisionRef.current !== undefined ? `?since=${piRevisionRef.current}` : ''
        const res = await fetch(`${piBase}/api/sessions${sinceQuery}`, {
          headers: { Accept: 'application/json' },
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const payload = (await res.json()) as {
          notModified?: boolean
          revision?: number
          heartbeatDetected?: boolean
          sessions?: PiRawSession[]
        }
        setError(null)
        if (payload.notModified) return
        piRevisionRef.current = payload.revision ?? 0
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
    [piBase],
  )

  const fetchAgySnapshot = useCallback(
    async (background = false) => {
      if (!agyBase) return
      try {
        const sinceQuery =
          background && agyRevisionRef.current !== undefined
            ? `?since=${agyRevisionRef.current}`
            : ''
        const res = await fetch(`${agyBase}/api/sessions${sinceQuery}`, {
          headers: { Accept: 'application/json' },
        })
        if (!res.ok) return
        const payload = (await res.json()) as {
          notModified?: boolean
          revision?: number
          sessions?: AgyRawSession[]
        }
        if (payload.notModified) return
        agyRevisionRef.current = payload.revision ?? 0
        const list = (payload.sessions ?? []).map(toAgySessionCard)
        setAgyCards(list)
      } catch {
        // agy-web 未启动时静默降级，不阻塞 pi-web 卡片展示
      }
    },
    [agyBase],
  )

  useEffect(() => {
    void fetchPiSnapshot(false)
    void fetchAgySnapshot(false)
  }, [fetchPiSnapshot, fetchAgySnapshot])

  useEffect(() => {
    if (!piPolling && !agyPolling) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        if (piPolling) void fetchPiSnapshot(true)
        if (agyPolling) void fetchAgySnapshot(true)
      }
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [piPolling, agyPolling, fetchPiSnapshot, fetchAgySnapshot])

  // Pi SSE 集合流订阅
  useEffect(() => {
    if (typeof EventSource === 'undefined') {
      setPiPolling(true)
      return
    }
    const es = new EventSource(`${piBase}/api/sessions/events`)
    let gotSnapshot = false
    const timeout = setTimeout(() => {
      if (!gotSnapshot) setPiPolling(true)
    }, FIRST_FRAME_TIMEOUT_MS)

    es.onerror = () => {
      piStreamingRef.current = false
      setPiPolling(true)
    }

    es.onmessage = (event: MessageEvent<string>) => {
      const frame = parsePiCollectionFrame(event.data)
      if (!frame) return
      if (frame.type === 'snapshot') {
        gotSnapshot = true
        clearTimeout(timeout)
        piStreamingRef.current = true
        setPiPolling(false)
        setError(null)
        setLoading(false)
      }
      if (!piStreamingRef.current && frame.type !== 'snapshot') return
      const next = applyPiCollectionFrame(piCollectionRef.current, frame)
      if (!next) return
      piCollectionRef.current = next
      piRevisionRef.current = next.revision
      setHeartbeatDetected(next.heartbeatDetected)
      setPiCards([...next.byId.values()])
      setSourceMode('stream')
    }

    return () => {
      clearTimeout(timeout)
      es.close()
      piStreamingRef.current = false
    }
  }, [piBase])

  // Agy SSE 集合流订阅
  useEffect(() => {
    if (!agyBase || typeof EventSource === 'undefined') {
      setAgyPolling(true)
      return
    }
    const es = new EventSource(`${agyBase}/api/sessions/events`)
    let gotSnapshot = false
    const timeout = setTimeout(() => {
      if (!gotSnapshot) setAgyPolling(true)
    }, FIRST_FRAME_TIMEOUT_MS)

    es.onerror = () => {
      agyStreamingRef.current = false
      setAgyPolling(true)
    }

    es.onmessage = (event: MessageEvent<string>) => {
      const frame = parseAgyCollectionFrame(event.data)
      if (!frame) return
      if (frame.type === 'snapshot') {
        gotSnapshot = true
        clearTimeout(timeout)
        agyStreamingRef.current = true
        setAgyPolling(false)
      }
      if (!agyStreamingRef.current && frame.type !== 'snapshot') return
      const next = applyAgyCollectionFrame(agyCollectionRef.current, frame)
      if (!next) return
      agyCollectionRef.current = next
      agyRevisionRef.current = next.revision
      setAgyCards([...next.byId.values()])
    }

    return () => {
      clearTimeout(timeout)
      es.close()
      agyStreamingRef.current = false
    }
  }, [agyBase])

  const cards = useMemo(
    () => sortSessionCards([...piCards, ...agyCards, ...extraCards]),
    [piCards, agyCards, extraCards],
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
    void fetchPiSnapshot(false)
    void fetchAgySnapshot(false)
  }, [fetchPiSnapshot, fetchAgySnapshot])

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
