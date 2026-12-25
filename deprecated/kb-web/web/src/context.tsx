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
import { useOptionalWorkspace } from '@ursi/workspace-shell'
import type { KbClient } from './api'
import { normalizeLocalKbUri } from './location'
import type {
  CardDetailResponse,
  CardSummary,
  CheckResponse,
  ImplicitRelation,
  IssueCounts,
  KbModuleHost,
  SearchResponse,
} from './types'

export type KbViewMode = 'card' | 'search' | 'check'

export interface CreateCardInput {
  title: string
  body: string
  cues?: string[]
  refs?: string[]
  relation?: ImplicitRelation | null
  rationale?: string
}

export interface KbContextValue {
  client: KbClient
  host?: KbModuleHost
  storageKey: string

  locationUri: string
  initialized: boolean
  headSha: string | null
  cards: CardSummary[]
  issueCounts: IssueCounts
  loadingList: boolean
  listError: string | null
  initializing: boolean

  sidebarFilter: string
  setSidebarFilter: (value: string) => void

  viewMode: KbViewMode
  setViewMode: (mode: KbViewMode) => void

  selectedCardId: string | null
  cardDetail: CardDetailResponse | null
  loadingCard: boolean
  cardError: string | null

  searchQuery: string
  setSearchQuery: (value: string) => void
  searchResult: SearchResponse | null
  searching: boolean
  searchError: string | null

  checkResult: CheckResponse | null
  checking: boolean
  checkError: string | null

  createDialogOpen: boolean
  createDialogTargetId: string | null
  openCreateDialog: (defaultTargetId?: string | null) => void
  closeCreateDialog: () => void
  createCard: (input: CreateCardInput) => Promise<string>

  refreshCards: () => Promise<void>
  switchLocation: (input: string) => Promise<string>
  initializeKb: () => Promise<void>
  selectCard: (id: string) => Promise<void>
  runSearch: (query?: string, limit?: number) => Promise<void>
  runCheck: () => Promise<void>
}

const KbContext = createContext<KbContextValue | null>(null)

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export interface KbProviderProps {
  client: KbClient
  host?: KbModuleHost
  storageKey?: string
  children: ReactNode
}

export function KbProvider({ client, host, storageKey = 'ursi.kb', children }: KbProviderProps) {
  const workspace = useOptionalWorkspace()
  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace

  const [locationUri, setLocationUri] = useState('')
  const [initialized, setInitialized] = useState(true)
  const [headSha, setHeadSha] = useState<string | null>(null)
  const [cards, setCards] = useState<CardSummary[]>([])
  const [issueCounts, setIssueCounts] = useState<IssueCounts>({ error: 0, warn: 0 })
  const [loadingList, setLoadingList] = useState(true)
  const [listError, setListError] = useState<string | null>(null)
  const [initializing, setInitializing] = useState(false)

  const [sidebarFilter, setSidebarFilter] = useState('')
  const [viewMode, setViewMode] = useState<KbViewMode>('card')

  const [selectedCardId, setSelectedCardId] = useState<string | null>(null)
  const [cardDetail, setCardDetail] = useState<CardDetailResponse | null>(null)
  const [loadingCard, setLoadingCard] = useState(false)
  const [cardError, setCardError] = useState<string | null>(null)

  const [searchQuery, setSearchQuery] = useState('')
  const [searchResult, setSearchResult] = useState<SearchResponse | null>(null)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)

  const [checkResult, setCheckResult] = useState<CheckResponse | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState<string | null>(null)

  const [createDialogOpen, setCreateDialogOpen] = useState(false)
  const [createDialogTargetId, setCreateDialogTargetId] = useState<string | null>(null)

  const listGenRef = useRef(0)
  const cardGenRef = useRef(0)
  const searchGenRef = useRef(0)
  const checkGenRef = useRef(0)
  const cardsRef = useRef(cards)
  cardsRef.current = cards

  const refreshCards = useCallback(async () => {
    const gen = ++listGenRef.current
    setLoadingList(true)
    setListError(null)
    try {
      const res = await client.listCards()
      if (gen !== listGenRef.current) return
      setLocationUri(res.locationUri)
      setInitialized(res.initialized)
      setHeadSha(res.headSha ?? null)
      setCards(res.cards)
      setIssueCounts(res.issueCounts ?? { error: 0, warn: 0 })
    } catch (err) {
      if (gen !== listGenRef.current) return
      setListError(errorMessageOf(err))
    } finally {
      if (gen === listGenRef.current) {
        setLoadingList(false)
      }
    }
  }, [client])

  useEffect(() => {
    void refreshCards()
  }, [refreshCards])

  const loadCardDetail = useCallback(
    async (id: string, syncShell: boolean) => {
      const targetId = id.trim()
      if (!targetId) return
      const gen = ++cardGenRef.current
      setViewMode('card')
      setSelectedCardId(targetId)
      setLoadingCard(true)
      setCardError(null)

      const known = cardsRef.current.find((c) => c.id === targetId)
      if (syncShell) {
        workspaceRef.current?.select({
          kind: 'kb.card',
          id: targetId,
          label: known?.title ?? targetId,
        })
      }

      try {
        const detail = await client.getCard(targetId)
        if (gen !== cardGenRef.current) return
        setCardDetail(detail)
        setSelectedCardId(detail.card.id)
        if (detail.headSha !== undefined) {
          setHeadSha(detail.headSha ?? null)
        }
        if (syncShell) {
          workspaceRef.current?.select({
            kind: 'kb.card',
            id: detail.card.id,
            label: detail.card.title,
          })
        }
      } catch (err) {
        if (gen !== cardGenRef.current) return
        setCardError(errorMessageOf(err))
        setCardDetail(null)
      } finally {
        if (gen === cardGenRef.current) {
          setLoadingCard(false)
        }
      }
    },
    [client],
  )

  const selectCard = useCallback(
    async (id: string) => {
      await loadCardDetail(id, true)
    },
    [loadCardDetail],
  )

  // 响应外壳发来的外部选中变更（仅处理 kb.card 类型，绝不覆盖其他模块选中）
  const shellSelection = workspace?.selection
  useEffect(() => {
    if (!shellSelection || shellSelection.kind !== 'kb.card') return
    if (shellSelection.id === selectedCardId && cardDetail?.card.id === shellSelection.id) return
    void loadCardDetail(shellSelection.id, false)
  }, [shellSelection, selectedCardId, cardDetail, loadCardDetail])

  const switchLocation = useCallback(
    async (input: string) => {
      const uri = normalizeLocalKbUri(input)
      const res = await client.setConfig(uri)
      setLocationUri(res.locationUri)
      setInitialized(res.initialized)
      setHeadSha(res.headSha ?? null)
      setSelectedCardId(null)
      setCardDetail(null)
      setCardError(null)
      setSearchResult(null)
      setCheckResult(null)
      setViewMode('card')
      if (workspaceRef.current?.selection?.kind === 'kb.card') {
        workspaceRef.current.select(null)
      }
      await refreshCards()
      return res.locationUri
    },
    [client, refreshCards],
  )

  const initializeKb = useCallback(async () => {
    setInitializing(true)
    setListError(null)
    try {
      const res = await client.initRepo()
      setLocationUri(res.locationUri)
      setInitialized(res.initialized)
      setHeadSha(res.headSha ?? null)
      await refreshCards()
    } catch (err) {
      setListError(errorMessageOf(err))
    } finally {
      setInitializing(false)
    }
  }, [client, refreshCards])

  const runSearch = useCallback(
    async (queryArg?: string, limit = 10) => {
      const q = (queryArg ?? searchQuery).trim()
      if (queryArg !== undefined) {
        setSearchQuery(queryArg)
      }
      setViewMode('search')
      if (!q) {
        setSearchResult(null)
        setSearchError(null)
        return
      }
      const gen = ++searchGenRef.current
      setSearching(true)
      setSearchError(null)
      try {
        const res = await client.search(q, limit)
        if (gen !== searchGenRef.current) return
        setSearchResult(res)
      } catch (err) {
        if (gen !== searchGenRef.current) return
        setSearchError(errorMessageOf(err))
      } finally {
        if (gen === searchGenRef.current) {
          setSearching(false)
        }
      }
    },
    [client, searchQuery],
  )

  const runCheck = useCallback(async () => {
    const gen = ++checkGenRef.current
    setViewMode('check')
    setChecking(true)
    setCheckError(null)
    try {
      const res = await client.check()
      if (gen !== checkGenRef.current) return
      setCheckResult(res)
    } catch (err) {
      if (gen !== checkGenRef.current) return
      setCheckError(errorMessageOf(err))
    } finally {
      if (gen === checkGenRef.current) {
        setChecking(false)
      }
    }
  }, [client])

  const openCreateDialog = useCallback((defaultTargetId?: string | null) => {
    const trimmed = defaultTargetId?.trim() || null
    setCreateDialogTargetId(trimmed)
    setCreateDialogOpen(true)
  }, [])

  const closeCreateDialog = useCallback(() => {
    setCreateDialogOpen(false)
  }, [])

  const createCard = useCallback(
    async (input: CreateCardInput) => {
      const title = input.title.trim()
      const body = input.body.trim()
      const res = await client.commit({
        baseSha: headSha,
        author: 'user:web',
        rationale: input.rationale?.trim() || `新建卡片：${title}`,
        ops: [
          {
            op: 'create_card',
            tempId: '$c1',
            ...(input.relation ? { relation: input.relation } : {}),
            card: {
              title,
              body,
              cues: input.cues ?? [],
              refs: input.refs ?? [],
            },
          },
        ],
      })

      if (res.headSha !== undefined) {
        setHeadSha(res.headSha ?? null)
      }
      setCreateDialogOpen(false)
      const assignedId = res.assignedIds?.$c1 ?? Object.values(res.assignedIds ?? {})[0] ?? ''
      await refreshCards()
      if (assignedId) {
        await selectCard(assignedId)
      }
      return assignedId
    },
    [client, headSha, refreshCards, selectCard],
  )

  const value = useMemo<KbContextValue>(
    () => ({
      client,
      host,
      storageKey,
      locationUri,
      initialized,
      headSha,
      cards,
      issueCounts,
      loadingList,
      listError,
      initializing,
      sidebarFilter,
      setSidebarFilter,
      viewMode,
      setViewMode,
      selectedCardId,
      cardDetail,
      loadingCard,
      cardError,
      searchQuery,
      setSearchQuery,
      searchResult,
      searching,
      searchError,
      checkResult,
      checking,
      checkError,
      createDialogOpen,
      createDialogTargetId,
      openCreateDialog,
      closeCreateDialog,
      createCard,
      refreshCards,
      switchLocation,
      initializeKb,
      selectCard,
      runSearch,
      runCheck,
    }),
    [
      client,
      host,
      storageKey,
      locationUri,
      initialized,
      headSha,
      cards,
      issueCounts,
      loadingList,
      listError,
      initializing,
      sidebarFilter,
      viewMode,
      selectedCardId,
      cardDetail,
      loadingCard,
      cardError,
      searchQuery,
      searchResult,
      searching,
      searchError,
      checkResult,
      checking,
      checkError,
      createDialogOpen,
      createDialogTargetId,
      openCreateDialog,
      closeCreateDialog,
      createCard,
      refreshCards,
      switchLocation,
      initializeKb,
      selectCard,
      runSearch,
      runCheck,
    ],
  )

  return <KbContext.Provider value={value}>{children}</KbContext.Provider>
}

export function useKb(): KbContextValue {
  const ctx = useContext(KbContext)
  if (!ctx) throw new Error('useKb 必须在 KbProvider 内使用')
  return ctx
}

export function KbStatus() {
  const { cards, initialized, issueCounts, selectedCardId } = useKb()
  const totalIssues = issueCounts.error + issueCounts.warn
  return (
    <span className="kb-shell-status">
      {initialized ? `${cards.length} 卡` : '未初始化'}
      {selectedCardId ? ` · #${selectedCardId}` : ''}
      {totalIssues > 0 ? ` · ${totalIssues} 提示` : ''}
    </span>
  )
}
