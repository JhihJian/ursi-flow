import {
  createContext,
  useContext,
  useEffect,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { useWorkspace } from '@ursi/workspace-shell'
import { createKbApiClient, type KbApiClient } from './api'
import { parseDraftSelectionId, toDraftSelectionId } from './card-utils'
import type {
  KbAgentTarget,
  KbCardDetail,
  KbDraftPayload,
  KbDraftRecord,
  KbModuleHost,
  KbOverviewResponse,
  KbSearchSnippet,
} from './types'

export const KB_ENTRY_KIND = 'kb.entry'

export type KbSidebarMode = 'forest' | 'cards'

interface KbStoreState {
  overview: KbOverviewResponse | null
  loading: boolean
  error: string | null
  notice: string | null
  busyAction: string | null
  activeCardId: string | null
  activeCardDetail: KbCardDetail | null
  cardLoading: boolean
  searchQuery: string
  searching: boolean
  searchResults: KbSearchSnippet[] | null
  sidebarMode: KbSidebarMode
  cardFilterKind: 'all' | 'knowledge' | 'structure'
  cardSort: 'id' | 'cited'
  agentTarget: KbAgentTarget
}

function loadSavedAgentTarget(storageKey: string): KbAgentTarget {
  try {
    const raw = localStorage.getItem(`${storageKey}.agentTarget.v2`)
    return raw === 'agy' || raw === 'pi' ? raw : 'pi'
  } catch {
    return 'pi'
  }
}

function saveAgentTarget(storageKey: string, target: KbAgentTarget): void {
  try {
    localStorage.setItem(`${storageKey}.agentTarget.v2`, target)
  } catch {
    // ignore storage errors
  }
}

export function createKbController(
  apiBaseUrl: string,
  storageKey: string,
  host: KbModuleHost,
) {
  const api: KbApiClient = createKbApiClient(apiBaseUrl)
  const listeners = new Set<() => void>()
  let workspaceSelectFn:
    | ((sel: { kind: string; id: string; label?: string } | null) => void)
    | null = null
  let pendingExternalSelection: { id: string; label?: string } | null = null
  let cardReqSeq = 0
  let searchReqSeq = 0

  let state: KbStoreState = {
    overview: null,
    loading: false,
    error: null,
    notice: null,
    busyAction: null,
    activeCardId: null,
    activeCardDetail: null,
    cardLoading: false,
    searchQuery: '',
    searching: false,
    searchResults: null,
    sidebarMode: 'forest',
    cardFilterKind: 'all',
    cardSort: 'id',
    agentTarget: loadSavedAgentTarget(storageKey),
  }

  function emit() {
    for (const fn of listeners) fn()
  }

  function patch(partial: Partial<KbStoreState>) {
    state = { ...state, ...partial }
    emit()
  }

  function bindWorkspaceSelect(
    fn: ((sel: { kind: string; id: string; label?: string } | null) => void) | null,
  ) {
    workspaceSelectFn = fn
    if (fn && pendingExternalSelection) {
      const next = pendingExternalSelection
      pendingExternalSelection = null
      fn({ kind: KB_ENTRY_KIND, id: next.id, label: next.label })
    }
  }

  function selectTarget(id: string | null, label?: string) {
    if (!id) {
      workspaceSelectFn?.(null)
      return
    }
    if (workspaceSelectFn) {
      workspaceSelectFn({ kind: KB_ENTRY_KIND, id, label })
    } else {
      pendingExternalSelection = { id, label }
    }
  }

  async function refreshOverview(): Promise<KbOverviewResponse | null> {
    patch({ loading: true, error: null })
    try {
      const overview = await api.getOverview()
      patch({ overview, loading: false })
      if (state.activeCardId) {
        const stillExists = overview.cards.some((c) => c.id === state.activeCardId)
        if (stillExists) {
          await loadCardDetail(state.activeCardId)
        } else {
          patch({ activeCardId: null, activeCardDetail: null })
        }
      }
      return overview
    } catch (err) {
      patch({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  }

  async function loadCardDetail(cardId: string | null): Promise<void> {
    if (!cardId || parseDraftSelectionId(cardId)) {
      patch({ activeCardId: null, activeCardDetail: null, cardLoading: false })
      return
    }
    const seq = ++cardReqSeq
    patch({ activeCardId: cardId, cardLoading: true, error: null })
    try {
      const res = await api.getCard(cardId)
      if (seq !== cardReqSeq) return
      patch({
        activeCardId: cardId,
        activeCardDetail: res.card,
        cardLoading: false,
      })
    } catch (err) {
      if (seq !== cardReqSeq) return
      patch({
        cardLoading: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  async function runSearch(query: string): Promise<void> {
    patch({ searchQuery: query })
    const trimmed = query.trim()
    if (!trimmed) {
      searchReqSeq += 1
      patch({ searching: false, searchResults: null })
      return
    }
    const seq = ++searchReqSeq
    patch({ searching: true })
    try {
      const res = await api.search({ query: trimmed, limit: 15 })
      if (seq !== searchReqSeq) return
      patch({ searching: false, searchResults: res.snippets })
    } catch (err) {
      if (seq !== searchReqSeq) return
      patch({
        searching: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  async function createDraft(payload: KbDraftPayload): Promise<KbDraftRecord | null> {
    patch({ busyAction: 'save-draft', error: null, notice: null })
    try {
      const { draft } = await api.createDraft(payload)
      const overview = await api.getOverview()
      patch({
        overview,
        busyAction: null,
        notice:
          draft.lintIssues.length === 0
            ? `草稿已入队并通过门禁：${draft.summaryTitle}`
            : `草稿已保存（尚有 ${draft.lintIssues.length} 项门禁待完善）`,
      })
      selectTarget(toDraftSelectionId(draft.draftId), draft.summaryTitle)
      return draft
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  }

  async function updateDraft(
    draftId: string,
    payload: KbDraftPayload,
  ): Promise<KbDraftRecord | null> {
    patch({ busyAction: 'save-draft', error: null, notice: null })
    try {
      const { draft } = await api.updateDraft(draftId, payload)
      const overview = await api.getOverview()
      patch({
        overview,
        busyAction: null,
        notice:
          draft.lintIssues.length === 0
            ? `草稿已更新，五项门禁全部通过`
            : `草稿已更新（剩余 ${draft.lintIssues.length} 项门禁待修正）`,
      })
      return draft
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  }

  async function approveDraft(draftId: string, message?: string): Promise<string | null> {
    patch({ busyAction: 'approve', error: null, notice: null })
    try {
      const res = await api.approveDraft(draftId, message)
      const overview = await api.getOverview()
      const committedCard = overview.cards.find((c) => c.id === res.primaryId)
      const displayId = res.primaryId.startsWith('S') ? res.primaryId : `#${res.primaryId}`
      patch({
        overview,
        busyAction: null,
        notice: `已确认入盒：${displayId}${committedCard ? ` · ${committedCard.title}` : ''}`,
      })
      if (state.searchQuery.trim()) {
        void runSearch(state.searchQuery)
      }
      selectTarget(
        res.primaryId,
        committedCard ? `${committedCard.id} · ${committedCard.title}` : res.primaryId,
      )
      await loadCardDetail(res.primaryId)
      return res.primaryId
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  }

  async function discardDraft(draftId: string): Promise<boolean> {
    patch({ busyAction: 'discard', error: null, notice: null })
    try {
      await api.discardDraft(draftId)
      const overview = await api.getOverview()
      patch({
        overview,
        busyAction: null,
        notice: `已丢弃草稿 ${draftId}`,
      })
      const nextCard = overview.cards.find((c) => !c.isNursery) ?? overview.cards[0]
      if (nextCard) {
        selectTarget(nextCard.id, `${nextCard.id} · ${nextCard.title}`)
      } else {
        selectTarget(null)
      }
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  async function deleteCard(cardId: string): Promise<boolean> {
    patch({ busyAction: 'delete', error: null, notice: null })
    try {
      await api.deleteCard(cardId)
      const overview = await api.getOverview()
      patch({
        overview,
        activeCardId: null,
        activeCardDetail: null,
        busyAction: null,
        notice: `已从基线移除卡片 ${cardId}`,
      })
      const fallback = overview.cards.find((c) => !c.isNursery) ?? overview.cards[0]
      selectTarget(fallback ? fallback.id : null, fallback ? `${fallback.id} · ${fallback.title}` : undefined)
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  async function updateKbHome(nextHome: string): Promise<boolean> {
    patch({ busyAction: 'config', error: null, notice: null })
    try {
      await api.updateConfig(nextHome)
      patch({
        activeCardId: null,
        activeCardDetail: null,
        searchQuery: '',
        searchResults: null,
        busyAction: null,
      })
      selectTarget(null)
      const overview = await refreshOverview()
      const initialCard = overview?.cards.find((c) => !c.isNursery) ?? overview?.cards[0]
      if (initialCard) {
        selectTarget(initialCard.id, `${initialCard.id} · ${initialCard.title}`)
      }
      patch({ notice: `已切换卡片盒根目录：${nextHome}` })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  async function polishWithAgent(instruct: string): Promise<string | null> {
    if (!host.dispatchAgent && !host.prompt) {
      patch({ error: '当前宿主未注入无状态 Agent 执行能力' })
      return null
    }
    const cwd = state.overview?.rootDir
    patch({ busyAction: 'agent', error: null, notice: `正在请求 Agent (${state.agentTarget}) 辅助润色…` })
    try {
      let answer: string | null = null
      if (host.dispatchAgent) {
        const res = await host.dispatchAgent({
          target: state.agentTarget,
          instruct,
          cwd,
          wait: true,
        })
        answer = res.answer
      } else if (host.prompt) {
        const res = await host.prompt({ instruct, cwd, wait: true })
        answer = res.answer
      }
      patch({ busyAction: null, notice: 'Agent 已返回建议结果' })
      return answer
    } catch (err) {
      patch({
        busyAction: null,
        error: `Agent 调用失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return null
    }
  }

  return {
    api,
    getState: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    bindWorkspaceSelect,
    selectTarget,
    refreshOverview,
    loadCardDetail,
    runSearch,
    createDraft,
    updateDraft,
    approveDraft,
    discardDraft,
    deleteCard,
    updateKbHome,
    polishWithAgent,
    setSidebarMode: (sidebarMode: KbSidebarMode) => patch({ sidebarMode }),
    setCardFilterKind: (cardFilterKind: 'all' | 'knowledge' | 'structure') =>
      patch({ cardFilterKind }),
    setCardSort: (cardSort: 'id' | 'cited') => patch({ cardSort }),
    setAgentTarget: (target: KbAgentTarget) => {
      saveAgentTarget(storageKey, target)
      patch({ agentTarget: target })
    },
    clearError: () => patch({ error: null }),
    clearNotice: () => patch({ notice: null }),
  }
}

export type KbController = ReturnType<typeof createKbController>

const KbContext = createContext<KbController | null>(null)

export function KbProvider({
  controller,
  children,
}: {
  controller: KbController
  children: ReactNode
}) {
  const { selection, select } = useWorkspace()

  useEffect(() => {
    controller.bindWorkspaceSelect(select)
    return () => controller.bindWorkspaceSelect(null)
  }, [controller, select])

  useEffect(() => {
    const snap = controller.getState()
    if (!snap.overview && !snap.loading) {
      void controller.refreshOverview().then((ov) => {
        if (!ov) return
        if (!selection) {
          const firstDraft = ov.drafts[0]
          if (firstDraft) {
            controller.selectTarget(
              toDraftSelectionId(firstDraft.draftId),
              firstDraft.summaryTitle,
            )
            return
          }
          const firstRoot = ov.forest.roots[0] ?? ov.forest.nursery
          if (firstRoot) {
            controller.selectTarget(firstRoot.id, `${firstRoot.id} · ${firstRoot.title}`)
          }
        }
      })
    }
  }, [controller, selection])

  useEffect(() => {
    if (selection?.kind !== KB_ENTRY_KIND) return
    const draftId = parseDraftSelectionId(selection.id)
    if (draftId) {
      void controller.loadCardDetail(null)
    } else if (controller.getState().activeCardId !== selection.id) {
      void controller.loadCardDetail(selection.id)
    }
  }, [controller, selection])

  return <KbContext.Provider value={controller}>{children}</KbContext.Provider>
}

export function useKbStore() {
  const controller = useContext(KbContext)
  if (!controller) {
    throw new Error('useKbStore 必须在 KbProvider 内调用')
  }
  const snap = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)
  return {
    ...snap,
    controller,
  }
}
