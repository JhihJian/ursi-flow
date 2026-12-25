import { buildEntityUri } from '@ursi/entity'
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  applyPlanRevision,
  buildDispatchInstruction,
  buildResultRevisePrompt,
  buildSearchQuery,
  DEFAULT_EXECUTORS,
  DEFAULT_ROUTER_RULES,
  filterAnnotationsByTarget,
  resolveExecutor,
  synthesizePlan,
} from './enricher'
import type {
  RouterAnnotation,
  RouterAnnotationTarget,
  RouterAnnotationType,
  RouterContextReference,
  RouterExecutorDescriptor,
  RouterModuleHost,
  RouterPresetRule,
  RouterSubmitInput,
  RouterTicket,
  RouterTicketResolution,
  RouterTicketStage,
  RouterTimelineEvent,
} from './types'

export type RouterWorkspaceTab = 'plan' | 'result'

interface RouterStoreState {
  tickets: RouterTicket[]
  rules: RouterPresetRule[]
  executors: RouterExecutorDescriptor[]
  selectedTicketId: string | null
  activeTab: RouterWorkspaceTab
  loading: boolean
  busyAction: string | null
  error: string | null
  notice: string | null
}

function makeEvent(
  stage: RouterTicketStage,
  actor: 'router' | 'human' | 'executor',
  summary: string,
): RouterTimelineEvent {
  return {
    id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    stage,
    actor,
    summary,
  }
}

function loadLocalSnapshot(storageKey: string): {
  tickets: RouterTicket[]
  rules: RouterPresetRule[]
} {
  try {
    if (typeof localStorage === 'undefined') {
      return { tickets: [], rules: [...DEFAULT_ROUTER_RULES] }
    }
    const rawTickets = localStorage.getItem(`${storageKey}.tickets.v2`)
    const rawRules = localStorage.getItem(`${storageKey}.rules.v2`)
    const tickets = rawTickets ? (JSON.parse(rawTickets) as RouterTicket[]) : []
    const rules = rawRules ? (JSON.parse(rawRules) as RouterPresetRule[]) : []
    return {
      tickets: Array.isArray(tickets) ? tickets : [],
      rules: Array.isArray(rules) && rules.length > 0 ? rules : [...DEFAULT_ROUTER_RULES],
    }
  } catch {
    return { tickets: [], rules: [...DEFAULT_ROUTER_RULES] }
  }
}

function saveLocalTickets(storageKey: string, tickets: RouterTicket[]): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${storageKey}.tickets.v2`, JSON.stringify(tickets))
    }
  } catch {
    // 忽略无痕模式或无 localStorage 环境
  }
}

function saveLocalRules(storageKey: string, rules: RouterPresetRule[]): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${storageKey}.rules.v2`, JSON.stringify(rules))
    }
  } catch {
    // 忽略
  }
}

export function createRouterController(
  apiBaseUrl: string,
  storageKey: string,
  host: RouterModuleHost = {},
  executors: RouterExecutorDescriptor[] = DEFAULT_EXECUTORS,
) {
  const cleanApiBase = (apiBaseUrl || '/api').replace(/\/+$/, '')
  const availableExecutors = executors.length > 0 ? executors : DEFAULT_EXECUTORS
  const listeners = new Set<() => void>()
  const initial = loadLocalSnapshot(storageKey)

  let state: RouterStoreState = {
    tickets: initial.tickets,
    rules: initial.rules,
    executors: availableExecutors,
    selectedTicketId: initial.tickets[0]?.id ?? null,
    activeTab:
      initial.tickets[0]?.stage === 'result_review' || initial.tickets[0]?.stage === 'closed'
        ? 'result'
        : 'plan',
    loading: false,
    busyAction: null,
    error: null,
    notice: null,
  }

  function emit() {
    for (const fn of listeners) fn()
  }

  function patch(partial: Partial<RouterStoreState>) {
    state = { ...state, ...partial }
    emit()
  }

  async function syncTicketToServer(ticket: RouterTicket): Promise<void> {
    if (typeof fetch === 'undefined') return
    try {
      await fetch(`${cleanApiBase}/tickets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }),
      })
    } catch {
      // 后端未启动时保持离线 localStorage 可用
    }
  }

  function upsertTicketInState(ticket: RouterTicket, selectIt = false): RouterTicket {
    const idx = state.tickets.findIndex((t) => t.id === ticket.id)
    const nextTickets =
      idx >= 0
        ? state.tickets.map((t, i) => (i === idx ? ticket : t))
        : [ticket, ...state.tickets]
    saveLocalTickets(storageKey, nextTickets)
    patch({
      tickets: nextTickets,
      selectedTicketId: selectIt ? ticket.id : state.selectedTicketId ?? ticket.id,
    })
    void syncTicketToServer(ticket)
    return ticket
  }

  async function refreshOverview(): Promise<void> {
    if (typeof fetch === 'undefined') return
    patch({ loading: true, error: null })
    try {
      const res = await fetch(`${cleanApiBase}/overview`)
      if (!res.ok) {
        patch({ loading: false })
        return
      }
      const data = (await res.json()) as {
        tickets?: RouterTicket[]
        rules?: RouterPresetRule[]
      }
      if (Array.isArray(data.tickets)) {
        const mergedMap = new Map<string, RouterTicket>()
        for (const t of data.tickets) mergedMap.set(t.id, t)
        for (const localT of state.tickets) {
          if (!mergedMap.has(localT.id)) mergedMap.set(localT.id, localT)
        }
        const mergedTickets = [...mergedMap.values()].sort((a, b) =>
          b.updatedAt.localeCompare(a.updatedAt),
        )
        const nextRules =
          Array.isArray(data.rules) && data.rules.length > 0 ? data.rules : state.rules
        saveLocalTickets(storageKey, mergedTickets)
        saveLocalRules(storageKey, nextRules)
        patch({
          tickets: mergedTickets,
          rules: nextRules,
          selectedTicketId: state.selectedTicketId ?? mergedTickets[0]?.id ?? null,
          loading: false,
        })
        return
      }
      patch({ loading: false })
    } catch {
      patch({ loading: false })
    }
  }

  function selectTicket(ticketId: string | null, preferTab?: RouterWorkspaceTab) {
    if (!ticketId) {
      patch({ selectedTicketId: null })
      return
    }
    const found = state.tickets.find((t) => t.id === ticketId)
    const defaultTab: RouterWorkspaceTab =
      found && (found.stage === 'result_review' || found.stage === 'closed')
        ? 'result'
        : 'plan'
    patch({
      selectedTicketId: ticketId,
      activeTab: preferTab ?? defaultTab,
      error: null,
    })
  }

  function setActiveTab(tab: RouterWorkspaceTab) {
    patch({ activeTab: tab })
  }

  function setNotice(notice: string | null) {
    patch({ notice })
  }

  function clearError() {
    patch({ error: null })
  }

  /**
   * 唯一建单入口：仅需 title 与 brief 两个必填参数。
   */
  async function submit(input: RouterSubmitInput): Promise<{ ticketId: string }> {
    const cleanTitle = input.title.trim()
    if (!cleanTitle) {
      throw new Error('工单标题 title 不能为空')
    }
    const cleanBrief = input.brief ?? ''
    const tags = input.tags?.map((t) => t.trim()).filter(Boolean) ?? []
    const now = new Date().toISOString()
    const id = `rtk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`

    const resolved = resolveExecutor({
      title: cleanTitle,
      brief: cleanBrief,
      tags,
      rules: state.rules,
      executors: availableExecutors,
    })

    const planMarkdown = synthesizePlan({
      title: cleanTitle,
      brief: cleanBrief,
      tags,
    })

    const ticket: RouterTicket = {
      id,
      title: cleanTitle,
      brief: cleanBrief,
      tags,
      source: input.source?.trim() || 'manual',
      stage: 'plan_review',
      resolution: null,
      resolutionReason: null,
      references: [],
      planMarkdown,
      executorId: resolved.executorId,
      executorOptions: resolved.executorOptions,
      runId: null,
      output: '',
      diff: '',
      annotations: [],
      revisionCount: 0,
      timeline: [
        makeEvent(
          'plan_review',
          'router',
          `创建工单并生成初始 Plan，推荐执行器：${resolved.executorId}`,
        ),
      ],
      createdAt: now,
      updatedAt: now,
    }

    upsertTicketInState(ticket, true)
    patch({
      activeTab: 'plan',
      error: null,
      notice: `已创建工单 ${id}，请在 Plan Review 阶段确认执行方案`,
    })
    return { ticketId: id }
  }

  /**
   * 按需检索参考上下文（仅当宿主注入 contextProvider 时调用）。
   */
  async function searchReferences(ticketId: string, customQuery?: string): Promise<void> {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    if (!host.contextProvider) {
      patch({ notice: '未配置 ContextProvider，可直接手动添加参考资料或编辑 Plan' })
      return
    }
    const query =
      customQuery?.trim() ||
      buildSearchQuery({ title: ticket.title, brief: ticket.brief, tags: ticket.tags })
    patch({ busyAction: 'search', error: null })
    try {
      const caller = buildEntityUri({ app: 'router', entityType: 'object', kind: 'ticket', localId: ticketId })
      const refs = await host.contextProvider(query, caller)
      const normalized = refs.map((r) => ({ ...r, selected: r.selected !== false }))
      const nextPlan = synthesizePlan({
        title: ticket.title,
        brief: ticket.brief,
        tags: ticket.tags,
        references: normalized,
      })
      upsertTicketInState({
        ...ticket,
        references: normalized,
        planMarkdown: nextPlan,
        timeline: [
          ...ticket.timeline,
          makeEvent('plan_review', 'router', `检索参考资料「${query}」，命中 ${normalized.length} 条`),
        ],
        updatedAt: new Date().toISOString(),
      })
      patch({
        busyAction: null,
        notice: `已补充 ${normalized.length} 条参考资料`,
      })
    } catch (err) {
      patch({
        busyAction: null,
        error: `检索参考资料失败：${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  function addManualReference(ticketId: string, ref: { title: string; content: string }) {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket || !ref.title.trim() || !ref.content.trim()) return
    const nextRefs: RouterContextReference[] = [
      ...ticket.references,
      {
        id: `ref_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        title: ref.title.trim(),
        content: ref.content.trim(),
        source: 'manual',
        selected: true,
      },
    ]
    const nextPlan = synthesizePlan({
      title: ticket.title,
      brief: ticket.brief,
      tags: ticket.tags,
      references: nextRefs,
    })
    upsertTicketInState({
      ...ticket,
      references: nextRefs,
      planMarkdown: nextPlan,
      updatedAt: new Date().toISOString(),
    })
  }

  function toggleReferenceSelection(ticketId: string, refId: string) {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    const nextRefs = ticket.references.map((r) =>
      r.id === refId ? { ...r, selected: r.selected === false } : r,
    )
    const nextPlan = synthesizePlan({
      title: ticket.title,
      brief: ticket.brief,
      tags: ticket.tags,
      references: nextRefs,
    })
    upsertTicketInState({
      ...ticket,
      references: nextRefs,
      planMarkdown: nextPlan,
      updatedAt: new Date().toISOString(),
    })
  }

  function updatePlanMarkdown(ticketId: string, planMarkdown: string) {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    upsertTicketInState({
      ...ticket,
      planMarkdown,
      updatedAt: new Date().toISOString(),
    })
  }

  function updateExecutor(
    ticketId: string,
    executorId: string,
    options?: Record<string, string>,
  ) {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    const desc = availableExecutors.find((e) => e.id === executorId)
    upsertTicketInState({
      ...ticket,
      executorId,
      executorOptions: options ?? { ...(desc?.defaultOptions ?? {}), ...ticket.executorOptions },
      updatedAt: new Date().toISOString(),
    })
  }

  function updateResultDraft(ticketId: string, fields: { output?: string; diff?: string }) {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    upsertTicketInState({
      ...ticket,
      output: fields.output ?? ticket.output,
      diff: fields.diff ?? ticket.diff,
      updatedAt: new Date().toISOString(),
    })
  }

  function addAnnotation(params: {
    ticketId: string
    target: RouterAnnotationTarget
    type: RouterAnnotationType
    quote: string
    comment?: string
    lineStart: number
    lineEnd: number
  }): RouterAnnotation | null {
    const ticket = state.tickets.find((t) => t.id === params.ticketId)
    if (!ticket) return null
    const ann: RouterAnnotation = {
      id: `ann_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      target: params.target,
      type: params.type,
      quote: params.quote,
      comment: params.comment,
      lineStart: params.lineStart,
      lineEnd: params.lineEnd,
      createdAt: Date.now(),
    }
    upsertTicketInState({
      ...ticket,
      annotations: [...ticket.annotations, ann],
      updatedAt: new Date().toISOString(),
    })
    return ann
  }

  function removeAnnotation(ticketId: string, annotationId: string) {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    upsertTicketInState({
      ...ticket,
      annotations: ticket.annotations.filter((a) => a.id !== annotationId),
      updatedAt: new Date().toISOString(),
    })
  }

  function clearAnnotationsForTarget(
    ticketId: string,
    target: RouterAnnotationTarget | 'result',
  ) {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    const toRemove = new Set(filterAnnotationsByTarget(ticket.annotations, target).map((a) => a.id))
    upsertTicketInState({
      ...ticket,
      annotations: ticket.annotations.filter((a) => !toRemove.has(a.id)),
      updatedAt: new Date().toISOString(),
    })
  }

  function revisePlanWithAnnotations(ticketId: string, extraNote?: string): boolean {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return false
    const planAnnotations = filterAnnotationsByTarget(ticket.annotations, 'plan')
    if (planAnnotations.length === 0 && !extraNote?.trim()) {
      patch({ notice: '请先在 Plan 正文框选批注或填写补充要求' })
      return false
    }
    const nextPlan = applyPlanRevision({
      planMarkdown: ticket.planMarkdown,
      annotations: planAnnotations,
      extraNote,
    })
    upsertTicketInState({
      ...ticket,
      planMarkdown: nextPlan,
      annotations: ticket.annotations.filter((a) => a.target !== 'plan'),
      timeline: [
        ...ticket.timeline,
        makeEvent('plan_review', 'human', `按 ${planAnnotations.length} 条批注修订了 Plan`),
      ],
      updatedAt: new Date().toISOString(),
    })
    patch({ notice: '已按批注更新 Plan' })
    return true
  }

  /**
   * 批准 Plan 并派发执行：
   * - 若注入了 host.executor：自动执行并进入 result_review；
   * - 若未注入（独立模式）：进入 running，提示用户复制指令并在拿到结果后录入进入 result_review。
   */
  async function approveAndDispatch(ticketId: string): Promise<boolean> {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return false

    const runningTicket: RouterTicket = {
      ...ticket,
      stage: 'running',
      timeline: [
        ...ticket.timeline,
        makeEvent('running', 'human', `批准 Plan 并派发给执行器 ${ticket.executorId}`),
      ],
      updatedAt: new Date().toISOString(),
    }
    upsertTicketInState(runningTicket)

    if (!host.executor) {
      patch({
        busyAction: null,
        activeTab: 'result',
        notice: '工单已进入执行中（独立模式：可复制指令运行后将产出贴入 Result Review）',
      })
      return true
    }

    patch({
      busyAction: 'dispatch',
      error: null,
      notice: `正在通过执行器 ${ticket.executorId} 运行…`,
    })

    try {
      const instruction = buildDispatchInstruction(runningTicket)
      const caller = buildEntityUri({ app: 'router', entityType: 'object', kind: 'ticket', localId: runningTicket.id })
      const res = await host.executor({
        executorId: runningTicket.executorId,
        instruction,
        options: runningTicket.executorOptions,
        caller,
      })
      const reviewTicket: RouterTicket = {
        ...runningTicket,
        stage: 'result_review',
        runId: res.runId ?? runningTicket.runId,
        output: res.output,
        diff: res.diff ?? runningTicket.diff,
        timeline: [
          ...runningTicket.timeline,
          makeEvent(
            'result_review',
            'executor',
            `执行完成${res.runId ? ` (${res.runId})` : ''}，进入 Result Review 验收`,
          ),
        ],
        updatedAt: new Date().toISOString(),
      }
      upsertTicketInState(reviewTicket)
      patch({
        busyAction: null,
        activeTab: 'result',
        notice: '执行已完成，请在 Result Review 审阅产出并把关',
      })
      return true
    } catch (err) {
      upsertTicketInState({
        ...runningTicket,
        stage: 'plan_review',
        timeline: [
          ...runningTicket.timeline,
          makeEvent(
            'plan_review',
            'router',
            `执行失败回退：${err instanceof Error ? err.message : String(err)}`,
          ),
        ],
        updatedAt: new Date().toISOString(),
      })
      patch({
        busyAction: null,
        error: `派发执行失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return false
    }
  }

  function submitManualResult(
    ticketId: string,
    payload: { output: string; diff?: string },
  ): boolean {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return false
    upsertTicketInState({
      ...ticket,
      stage: 'result_review',
      output: payload.output,
      diff: payload.diff ?? ticket.diff,
      timeline: [
        ...ticket.timeline,
        makeEvent('result_review', 'human', '手动录入执行产出，进入 Result Review'),
      ],
      updatedAt: new Date().toISOString(),
    })
    patch({
      activeTab: 'result',
      notice: '已录入产出结果，可进行 Plannotator 批注或验收交付',
    })
    return true
  }

  /**
   * Result & Diff 审阅返工：将批注编译为结构化返工指令，重新派发执行器。
   */
  async function sendResultFeedbackAndRevise(
    ticketId: string,
    globalNote?: string,
  ): Promise<{ ok: boolean; prompt: string }> {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return { ok: false, prompt: '' }

    const resultAnnotations = filterAnnotationsByTarget(ticket.annotations, 'result')
    if (resultAnnotations.length === 0 && !globalNote?.trim()) {
      patch({ notice: '请先在产出报告或 Diff 上框选批注，或填写返工说明' })
      return { ok: false, prompt: '' }
    }

    const prompt = buildResultRevisePrompt({
      ticket,
      annotations: resultAnnotations,
      globalNote,
    })

    if (!host.executor) {
      upsertTicketInState({
        ...ticket,
        stage: 'running',
        revisionCount: ticket.revisionCount + 1,
        annotations: ticket.annotations.filter((a) => a.target === 'plan'),
        timeline: [
          ...ticket.timeline,
          makeEvent(
            'running',
            'human',
            `生成第 ${ticket.revisionCount + 1} 轮返工指令（${resultAnnotations.length} 条批注）`,
          ),
        ],
        updatedAt: new Date().toISOString(),
      })
      patch({
        notice: '已生成返工指令（独立模式：可复制指令重跑后贴入新结果）',
      })
      return { ok: true, prompt }
    }

    patch({
      busyAction: 'revise',
      error: null,
      notice: `正在按 ${resultAnnotations.length} 条批注派发返工…`,
    })

    const runningTicket: RouterTicket = {
      ...ticket,
      stage: 'running',
      timeline: [
        ...ticket.timeline,
        makeEvent(
          'running',
          'human',
          `提交 ${resultAnnotations.length} 条 Result/Diff 批注驱动第 ${ticket.revisionCount + 1} 轮返工`,
        ),
      ],
      updatedAt: new Date().toISOString(),
    }
    upsertTicketInState(runningTicket)

    try {
      const caller = buildEntityUri({ app: 'router', entityType: 'object', kind: 'ticket', localId: runningTicket.id })
      const res = await host.executor({
        executorId: runningTicket.executorId,
        instruction: prompt,
        options: runningTicket.executorOptions,
        caller,
      })
      upsertTicketInState({
        ...runningTicket,
        stage: 'result_review',
        runId: res.runId ?? runningTicket.runId,
        output: res.output,
        diff: res.diff ?? runningTicket.diff,
        revisionCount: runningTicket.revisionCount + 1,
        annotations: runningTicket.annotations.filter((a) => a.target === 'plan'),
        timeline: [
          ...runningTicket.timeline,
          makeEvent(
            'result_review',
            'executor',
            `第 ${runningTicket.revisionCount + 1} 轮返工完成，请重新验收`,
          ),
        ],
        updatedAt: new Date().toISOString(),
      })
      patch({
        busyAction: null,
        notice: `已完成第 ${runningTicket.revisionCount + 1} 轮返工`,
      })
      return { ok: true, prompt }
    } catch (err) {
      upsertTicketInState({
        ...runningTicket,
        stage: 'result_review',
        updatedAt: new Date().toISOString(),
      })
      patch({
        busyAction: null,
        error: `返工执行失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return { ok: false, prompt }
    }
  }

  /**
   * 闭环终结工单（交付或驳回），并触发可选的 onTicketClosed 事件。
   */
  async function closeTicket(
    ticketId: string,
    resolution: Exclude<RouterTicketResolution, null>,
    reason?: string,
  ): Promise<boolean> {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return false

    const cleanReason =
      reason?.trim() || (resolution === 'delivered' ? '验收通过并交付' : '人工驳回关闭')

    const closedTicket: RouterTicket = {
      ...ticket,
      stage: 'closed',
      resolution,
      resolutionReason: cleanReason,
      annotations: [],
      timeline: [
        ...ticket.timeline,
        makeEvent(
          'closed',
          'human',
          resolution === 'delivered' ? `验收交付：${cleanReason}` : `驳回关闭：${cleanReason}`,
        ),
      ],
      updatedAt: new Date().toISOString(),
    }

    patch({ busyAction: 'close', error: null })
    try {
      await host.onTicketClosed?.(closedTicket)
      upsertTicketInState(closedTicket)
      patch({
        busyAction: null,
        notice:
          resolution === 'delivered'
            ? `工单 ${ticket.id} 已验收交付`
            : `工单 ${ticket.id} 已驳回关闭`,
      })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: `闭环回调失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return false
    }
  }

  async function deleteTicket(ticketId: string): Promise<boolean> {
    const exists = state.tickets.some((t) => t.id === ticketId)
    if (!exists) return false
    const nextTickets = state.tickets.filter((t) => t.id !== ticketId)
    saveLocalTickets(storageKey, nextTickets)
    const nextSelected =
      state.selectedTicketId === ticketId ? (nextTickets[0]?.id ?? null) : state.selectedTicketId
    patch({
      tickets: nextTickets,
      selectedTicketId: nextSelected,
      notice: `已删除工单 ${ticketId}`,
    })
    if (typeof fetch !== 'undefined') {
      try {
        await fetch(`${cleanApiBase}/tickets/${encodeURIComponent(ticketId)}`, {
          method: 'DELETE',
        })
      } catch {
        // 忽略离线错误
      }
    }
    return true
  }

  async function savePresetRules(nextRules: RouterPresetRule[]): Promise<void> {
    saveLocalRules(storageKey, nextRules)
    patch({ rules: nextRules, notice: '已保存路由预设规则' })
    if (typeof fetch !== 'undefined') {
      try {
        await fetch(`${cleanApiBase}/rules`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rules: nextRules }),
        })
      } catch {
        // 忽略离线错误
      }
    }
  }

  return {
    getState: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    refreshOverview,
    selectTicket,
    setActiveTab,
    setNotice,
    clearError,
    submit,
    searchReferences,
    addManualReference,
    toggleReferenceSelection,
    updatePlanMarkdown,
    updateExecutor,
    updateResultDraft,
    addAnnotation,
    removeAnnotation,
    clearAnnotationsForTarget,
    revisePlanWithAnnotations,
    approveAndDispatch,
    submitManualResult,
    sendResultFeedbackAndRevise,
    closeTicket,
    deleteTicket,
    savePresetRules,
  }
}

export type RouterController = ReturnType<typeof createRouterController>

const RouterContext = createContext<RouterController | null>(null)

export function RouterProvider({
  controller,
  children,
}: {
  controller: RouterController
  children: ReactNode
}) {
  useEffect(() => {
    void controller.refreshOverview()
  }, [controller])

  return <RouterContext.Provider value={controller}>{children}</RouterContext.Provider>
}

export function useRouterStore() {
  const controller = useContext(RouterContext)
  if (!controller) {
    throw new Error('useRouterStore 必须在 RouterProvider 内使用')
  }
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  )
  const selectedTicket = useMemo(
    () => snapshot.tickets.find((t) => t.id === snapshot.selectedTicketId) ?? null,
    [snapshot.tickets, snapshot.selectedTicketId],
  )
  return {
    ...snapshot,
    selectedTicket,
    controller,
  }
}
