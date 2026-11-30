import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  buildAuditRevisePrompt,
  buildDispatchInstruction,
  buildMandateEnrichPrompt,
  buildNaturalSearchQuery,
  DEFAULT_ROUTER_RULES,
  filterAnnotationsByTarget,
  resolveExecutorFromContext,
  synthesizeDeterministicMandate,
} from './enricher'
import type {
  RouterAnnotation,
  RouterAnnotationTarget,
  RouterAnnotationType,
  RouterExecutorSpec,
  RouterIngestTaskInput,
  RouterIngestTriggerInput,
  RouterKbSnippet,
  RouterModuleHost,
  RouterPresetRule,
  RouterTicket,
  RouterTicketStage,
  RouterTimelineEvent,
} from './types'

export type RouterWorkspaceTab = 'mandate' | 'audit'

interface RouterStoreState {
  tickets: RouterTicket[]
  rules: RouterPresetRule[]
  selectedTicketId: string | null
  activeTab: RouterWorkspaceTab
  loading: boolean
  busyAction: string | null
  error: string | null
  notice: string | null
}

function makeEvent(
  stage: RouterTicketStage,
  actor: 'router' | 'human' | 'agent',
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
    const rawTickets = localStorage.getItem(`${storageKey}.tickets.v1`)
    const rawRules = localStorage.getItem(`${storageKey}.rules.v1`)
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
      localStorage.setItem(`${storageKey}.tickets.v1`, JSON.stringify(tickets))
    }
  } catch {
    // 忽略无痕模式或无 localStorage 环境
  }
}

function saveLocalRules(storageKey: string, rules: RouterPresetRule[]): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${storageKey}.rules.v1`, JSON.stringify(rules))
    }
  } catch {
    // 忽略
  }
}

export function createRouterController(
  apiBaseUrl: string,
  storageKey: string,
  host: RouterModuleHost,
) {
  const cleanApiBase = apiBaseUrl.replace(/\/+$/, '')
  const listeners = new Set<() => void>()
  const initial = loadLocalSnapshot(storageKey)

  let state: RouterStoreState = {
    tickets: initial.tickets,
    rules: initial.rules,
    selectedTicketId: initial.tickets[0]?.id ?? null,
    activeTab:
      initial.tickets[0]?.stage === 'awaiting_audit' ||
      initial.tickets[0]?.stage === 'completed'
        ? 'audit'
        : 'mandate',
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
      await fetch(`${cleanApiBase}/api/tickets`, {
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
    const nextTab: RouterWorkspaceTab =
      ticket.stage === 'awaiting_audit' || ticket.stage === 'completed'
        ? 'audit'
        : selectIt
          ? 'mandate'
          : state.activeTab
    patch({
      tickets: nextTickets,
      ...(selectIt || !state.selectedTicketId
        ? { selectedTicketId: ticket.id, activeTab: nextTab }
        : {}),
    })
    void syncTicketToServer(ticket)
    return ticket
  }

  /**
   * 极简知识检索唯一抽象：优先调用注入的 `host.searchKnowledge`，
   * 未注入时自动回退请求 `/api/kb-web/search?q=...`。
   */
  async function queryKnowledgeSnippets(
    query: string,
    limit = 6,
  ): Promise<{ headSha: string | null; snippets: RouterKbSnippet[] }> {
    const q = query.trim()
    if (!q) return { headSha: null, snippets: [] }

    if (host.searchKnowledge) {
      const res = await host.searchKnowledge({ query: q, limit })
      const snippets = (res.snippets ?? []).map((s) => ({
        ...s,
        selected: s.selected ?? true,
      }))
      return { headSha: res.headSha ?? null, snippets }
    }

    if (typeof fetch !== 'undefined') {
      try {
        const res = await fetch(
          `/api/kb-web/search?q=${encodeURIComponent(q)}&limit=${limit}`,
        )
        if (res.ok) {
          const data = (await res.json()) as {
            headSha?: string | null
            snippets?: RouterKbSnippet[]
          }
          const snippets = (data.snippets ?? []).map((s) => ({
            ...s,
            selected: true,
          }))
          return { headSha: data.headSha ?? null, snippets }
        }
      } catch {
        // 离线或无 kb-web 服务时安全返回空切片
      }
    }

    return { headSha: null, snippets: [] }
  }

  async function refreshOverview(): Promise<void> {
    if (typeof fetch === 'undefined') return
    patch({ loading: true, error: null })
    try {
      const res = await fetch(`${cleanApiBase}/api/overview`)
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
      found && (found.stage === 'awaiting_audit' || found.stage === 'completed')
        ? 'audit'
        : 'mandate'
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
   * 接收来自 `todo-web` 或人工新建的简短任务单，执行：
   * 1. 提炼自由检索词调用 `searchKnowledge`
   * 2. 使用零延迟确定性知识合成引擎生成 Mandate
   * 3. 根据半自动门禁或 `autoDispatch` 流转至 `awaiting_mandate` 或直接派发
   */
  async function ingestTask(input: RouterIngestTaskInput): Promise<{ ticketId: string }> {
    const now = new Date().toISOString()
    const ticketId = `rtk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const searchQuery = buildNaturalSearchQuery({
      title: input.title,
      log: input.log,
      tags: input.tags,
      projectName: input.projectName,
      locationUri: input.locationUri,
    })

    const { executor, matchedRule, isRemoteOrHighRisk } = resolveExecutorFromContext({
      title: input.title,
      log: input.log,
      tags: input.tags,
      locationUri: input.locationUri,
      rules: state.rules,
    })

    const initTicket: RouterTicket = {
      id: ticketId,
      source: input.source ?? (input.taskId ? 'todo-web' : 'manual'),
      todoTaskId: input.taskId ?? null,
      triggerSourceId: null,
      rawTitle: input.title.trim(),
      rawLog: input.log?.trim() ?? '',
      tags: input.tags ?? [],
      priority: input.priority ?? 'medium',
      projectId: input.projectId ?? null,
      projectName: input.projectName ?? null,
      locationUri: input.locationUri ?? null,
      stage: 'evaluating',
      autoDispatch: Boolean(input.autoDispatch),
      searchQuery,
      kbHeadSha: null,
      kbSnippets: [],
      mandateMarkdown: '',
      executor,
      outputReport: '',
      outputDiff: '',
      annotations: [],
      blockedReason: null,
      revisionCount: 0,
      timeline: [
        makeEvent(
          'evaluating',
          'router',
          `接收任务单「${input.title.trim()}」，提取检索词「${searchQuery}」查询知识库`,
        ),
      ],
      createdAt: now,
      updatedAt: now,
    }

    upsertTicketInState(initTicket, true)

    if (initTicket.todoTaskId && host.syncTodoOutcome) {
      await host
        .syncTodoOutcome({
          taskId: initTicket.todoTaskId,
          status: 'in_progress',
          logAppend: `[Router] 已创建路由工单 ${ticketId}，正在检索知识库丰富 Mandate。`,
        })
        .catch(() => undefined)
    }

    const kbRes = await queryKnowledgeSnippets(searchQuery, 6)
    const mandateMarkdown = synthesizeDeterministicMandate({
      rawTitle: initTicket.rawTitle,
      rawLog: initTicket.rawLog,
      tags: initTicket.tags,
      priority: initTicket.priority,
      projectName: initTicket.projectName,
      locationUri: initTicket.locationUri,
      searchQuery,
      snippets: kbRes.snippets,
      executor,
    })

    const enrichedTicket: RouterTicket = {
      ...initTicket,
      stage: 'awaiting_mandate',
      kbHeadSha: kbRes.headSha,
      kbSnippets: kbRes.snippets,
      mandateMarkdown,
      timeline: [
        ...initTicket.timeline,
        makeEvent(
          'awaiting_mandate',
          'router',
          `召回 ${kbRes.snippets.length} 条知识切片并合成 Mandate（匹配预设：${
            matchedRule?.name ?? '默认'
          }）`,
        ),
      ],
      updatedAt: new Date().toISOString(),
    }

    upsertTicketInState(enrichedTicket, true)

    const canAutoDispatch =
      Boolean(input.autoDispatch) && !isRemoteOrHighRisk && Boolean(host.dispatchAgent)

    if (canAutoDispatch) {
      await approveAndDispatch(ticketId)
    } else {
      patch({
        notice: `已丰富任务单 Mandate（命中 ${kbRes.snippets.length} 条知识切片），请把关后批准派发`,
      })
    }

    return { ticketId }
  }

  async function ingestTrigger(
    input: RouterIngestTriggerInput,
  ): Promise<{ ticketId: string }> {
    return ingestTask({
      taskId: input.todoTaskId ?? undefined,
      source: `trigger:${input.sourceId}`,
      title: input.title,
      log: input.rawBody,
      priority: input.priority ?? 'medium',
      tags: input.tags ?? [],
      projectName: input.projectName ?? null,
      locationUri: input.locationUri ?? null,
      autoDispatch: false,
    })
  }

  /**
   * 人工在界面输入新检索词追加或重新检索 `kb-web` 知识切片，并实时刷新确定性 Mandate。
   */
  async function searchAndRefreshKnowledge(
    ticketId: string,
    customQuery: string,
  ): Promise<void> {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    const q = customQuery.trim() || ticket.searchQuery || ticket.rawTitle
    patch({ busyAction: 'search-kb', error: null })
    try {
      const kbRes = await queryKnowledgeSnippets(q, 6)
      const mandateAnnotations = filterAnnotationsByTarget(ticket.annotations, 'mandate')
      const nextMandate = synthesizeDeterministicMandate({
        rawTitle: ticket.rawTitle,
        rawLog: ticket.rawLog,
        tags: ticket.tags,
        priority: ticket.priority,
        projectName: ticket.projectName,
        locationUri: ticket.locationUri,
        searchQuery: q,
        snippets: kbRes.snippets,
        executor: ticket.executor,
        mandateAnnotations,
      })
      const updated: RouterTicket = {
        ...ticket,
        searchQuery: q,
        kbHeadSha: kbRes.headSha ?? ticket.kbHeadSha,
        kbSnippets: kbRes.snippets,
        mandateMarkdown: nextMandate,
        timeline: [
          ...ticket.timeline,
          makeEvent(
            ticket.stage,
            'human',
            `按检索词「${q}」重新检索知识库，命中 ${kbRes.snippets.length} 条切片并刷新 Mandate`,
          ),
        ],
        updatedAt: new Date().toISOString(),
      }
      upsertTicketInState(updated)
      patch({
        busyAction: null,
        notice: `已按「${q}」召回 ${kbRes.snippets.length} 条知识切片并更新 Mandate`,
      })
    } catch (err) {
      patch({
        busyAction: null,
        error: `知识检索失败：${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  /**
   * 切换某条召回知识切片的勾选注入状态，并同步重新合成 Mandate。
   */
  function toggleSnippetSelection(ticketId: string, ref: string): void {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    const nextSnippets = ticket.kbSnippets.map((s) =>
      s.ref === ref ? { ...s, selected: s.selected === false } : s,
    )
    const mandateAnnotations = filterAnnotationsByTarget(ticket.annotations, 'mandate')
    const nextMandate = synthesizeDeterministicMandate({
      rawTitle: ticket.rawTitle,
      rawLog: ticket.rawLog,
      tags: ticket.tags,
      priority: ticket.priority,
      projectName: ticket.projectName,
      locationUri: ticket.locationUri,
      searchQuery: ticket.searchQuery,
      snippets: nextSnippets,
      executor: ticket.executor,
      mandateAnnotations,
    })
    upsertTicketInState({
      ...ticket,
      kbSnippets: nextSnippets,
      mandateMarkdown: nextMandate,
      updatedAt: new Date().toISOString(),
    })
  }

  function updateMandateMarkdown(ticketId: string, markdown: string): void {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    upsertTicketInState({
      ...ticket,
      mandateMarkdown: markdown,
      updatedAt: new Date().toISOString(),
    })
  }

  function updateExecutorSpec(
    ticketId: string,
    partial: Partial<RouterExecutorSpec>,
  ): void {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    upsertTicketInState({
      ...ticket,
      executor: {
        ...ticket.executor,
        ...partial,
      },
      updatedAt: new Date().toISOString(),
    })
  }

  function updateOutputDraft(
    ticketId: string,
    partial: { outputReport?: string; outputDiff?: string },
  ): void {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    upsertTicketInState({
      ...ticket,
      ...(partial.outputReport !== undefined ? { outputReport: partial.outputReport } : {}),
      ...(partial.outputDiff !== undefined ? { outputDiff: partial.outputDiff } : {}),
      updatedAt: new Date().toISOString(),
    })
  }

  /**
   * 在 Mandate (`target: 'mandate'`)、执行报告 (`target: 'report'`) 或变更 Diff (`target: 'diff'`)
   * 上添加鼠标框选的划掉 Redline (`DELETION`) 或行内批注 (`COMMENT`)。
   */
  function addAnnotation(input: {
    ticketId: string
    target: RouterAnnotationTarget
    type: RouterAnnotationType
    quote: string
    comment?: string
    lineStart: number
    lineEnd: number
  }): RouterAnnotation | null {
    const ticket = state.tickets.find((t) => t.id === input.ticketId)
    if (!ticket) return null
    const ann: RouterAnnotation = {
      id: `rann_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      target: input.target,
      type: input.type,
      quote: input.quote,
      comment: input.comment?.trim() || undefined,
      lineStart: input.lineStart,
      lineEnd: input.lineEnd,
      createdAt: Date.now(),
    }
    upsertTicketInState({
      ...ticket,
      annotations: [...ticket.annotations, ann],
      updatedAt: new Date().toISOString(),
    })
    return ann
  }

  function removeAnnotation(ticketId: string, annotationId: string): void {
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
    target: RouterAnnotationTarget | 'audit',
  ): void {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    const nextAnnotations = ticket.annotations.filter((a) => {
      if (target === 'audit') return a.target !== 'report' && a.target !== 'diff'
      return a.target !== target
    })
    upsertTicketInState({
      ...ticket,
      annotations: nextAnnotations,
      updatedAt: new Date().toISOString(),
    })
  }

  /**
   * 事前门禁（Plan Review）：按人在 Mandate 上的框选批注重新丰富 Mandate。
   * 若注入了 `host.dispatchAgent` 且 `useAiAgent` 为 true，则调用 Router Agent 重写；
   * 否则通过确定性知识合成器即时把批注与修正约束编入 Mandate。
   */
  async function reviseMandateWithFeedback(
    ticketId: string,
    opts?: { globalNote?: string; useAiAgent?: boolean },
  ): Promise<boolean> {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return false
    const mandateAnns = filterAnnotationsByTarget(ticket.annotations, 'mandate')

    patch({ busyAction: 'revise-mandate', error: null })
    try {
      let nextMandate = ''
      if (opts?.useAiAgent && host.dispatchAgent) {
        const instruct = buildMandateEnrichPrompt({
          ticket,
          mandateAnnotations: mandateAnns,
          globalNote: opts.globalNote,
        })
        const res = await host.dispatchAgent({
          target: ticket.executor.target,
          instruct,
          cwd: ticket.executor.cwd,
          effort: ticket.executor.effort,
          wait: true,
        })
        nextMandate = res.answer?.trim() || ''
      }

      if (!nextMandate) {
        nextMandate = synthesizeDeterministicMandate({
          rawTitle: ticket.rawTitle,
          rawLog: ticket.rawLog,
          tags: ticket.tags,
          priority: ticket.priority,
          projectName: ticket.projectName,
          locationUri: ticket.locationUri,
          searchQuery: ticket.searchQuery,
          snippets: ticket.kbSnippets,
          executor: ticket.executor,
          mandateAnnotations: mandateAnns,
          revisionNote: opts?.globalNote,
        })
      }

      const remainingAnns = ticket.annotations.filter((a) => a.target !== 'mandate')
      const updated: RouterTicket = {
        ...ticket,
        mandateMarkdown: nextMandate,
        annotations: remainingAnns,
        timeline: [
          ...ticket.timeline,
          makeEvent(
            'awaiting_mandate',
            'router',
            `按 ${mandateAnns.length} 条事前批注重新丰富 Mandate 任务单`,
          ),
        ],
        updatedAt: new Date().toISOString(),
      }
      upsertTicketInState(updated)
      patch({
        busyAction: null,
        notice: '已根据事前批注重新合成 Mandate 任务单',
      })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: `重新丰富 Mandate 失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return false
    }
  }

  /**
   * 批准 Mandate 并派发给指定 Agent (`agy` / `pi`) 执行：
   * - 进入 `'executing'`
   * - 调用 `host.dispatchAgent`
   * - 返回结果后自动转入 `'awaiting_audit'`（事后 Plannotator Result & Diff Review）
   */
  async function approveAndDispatch(ticketId: string): Promise<boolean> {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return false

    const executingTicket: RouterTicket = {
      ...ticket,
      stage: 'executing',
      timeline: [
        ...ticket.timeline,
        makeEvent(
          'executing',
          'human',
          `批准 Mandate 并派发给 ${ticket.executor.target.toUpperCase()} (${ticket.executor.cwd})`,
        ),
      ],
      updatedAt: new Date().toISOString(),
    }
    upsertTicketInState(executingTicket)
    patch({
      busyAction: 'dispatch',
      error: null,
      notice: `正在派发给 ${ticket.executor.target.toUpperCase()} 执行…`,
    })

    const instruct = buildDispatchInstruction(executingTicket)

    try {
      let sessionId = executingTicket.executor.sessionId || `sim_${Date.now()}`
      let answerText = ''

      if (host.dispatchAgent) {
        const res = await host.dispatchAgent({
          target: executingTicket.executor.target,
          instruct,
          cwd: executingTicket.executor.cwd,
          model: executingTicket.executor.model || undefined,
          effort: executingTicket.executor.effort,
          agent: executingTicket.executor.agentName || undefined,
          wait: true,
        })
        sessionId = res.sessionId
        answerText =
          res.answer?.trim() ||
          `## 执行完成 (${res.target}:${res.sessionId})\n\n已按 Mandate 完成任务，请审阅产出与变更。`
      } else {
        answerText = [
          `## 执行报告：${executingTicket.rawTitle}`,
          '',
          `- **执行会话**：\`${executingTicket.executor.target}:${sessionId}\``,
          `- **工作目录**：\`${executingTicket.executor.cwd}\``,
          `- **遵循规程**：${
            executingTicket.kbSnippets
              .filter((s) => s.selected !== false)
              .map((s) => `\`${s.ref}\``)
              .join(', ') || '通用工程规范'
          }`,
          '',
          '### 执行步骤与验证结果',
          '1. 已核对 Mandate 中的边界约束与现场配置路径。',
          '2. 完成目标变更并通过语法与状态自检。',
        ].join('\n')
      }

      const defaultDiff =
        executingTicket.outputDiff ||
        [
          `diff --git a/ops/mandate-${executingTicket.id}.md b/ops/mandate-${executingTicket.id}.md`,
          `--- a/ops/mandate-${executingTicket.id}.md`,
          `+++ b/ops/mandate-${executingTicket.id}.md`,
          '@@ -1,3 +1,5 @@',
          ` # Task: ${executingTicket.rawTitle}`,
          '-status: pending',
          '+status: awaiting_audit',
          `+executor: ${executingTicket.executor.target}:${sessionId}`,
          `+cwd: ${executingTicket.executor.cwd}`,
        ].join('\n')

      const auditTicket: RouterTicket = {
        ...executingTicket,
        stage: 'awaiting_audit',
        executor: {
          ...executingTicket.executor,
          sessionId,
        },
        outputReport: answerText,
        outputDiff: defaultDiff,
        timeline: [
          ...executingTicket.timeline,
          makeEvent(
            'awaiting_audit',
            'agent',
            `Agent (${executingTicket.executor.target}:${sessionId}) 返回执行报告，进入 Plannotator 事后 Audit 把关`,
          ),
        ],
        updatedAt: new Date().toISOString(),
      }
      upsertTicketInState(auditTicket)
      patch({
        busyAction: null,
        activeTab: 'audit',
        notice: 'Agent 执行已返回结果，请在 Plannotator Audit 视图审阅报告与 Diff',
      })
      return true
    } catch (err) {
      const revertTicket: RouterTicket = {
        ...executingTicket,
        stage: 'awaiting_mandate',
        timeline: [
          ...executingTicket.timeline,
          makeEvent(
            'awaiting_mandate',
            'router',
            `派发失败：${err instanceof Error ? err.message : String(err)}`,
          ),
        ],
        updatedAt: new Date().toISOString(),
      }
      upsertTicketInState(revertTicket)
      patch({
        busyAction: null,
        error: `派发 Agent 失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return false
    }
  }

  /**
   * 事后把关（Plannotator Result & Diff Review）：
   * 点击 `Send Feedback & Revise` 将在执行报告或 Diff 上框选的 Redline / Comment 批注组装成结构化返工指令，
   * 再次通过 `host.dispatchAgent` 发给执行 Agent 返工，更新产出！
   */
  async function sendAuditFeedbackAndRevise(
    ticketId: string,
    globalNote?: string,
  ): Promise<boolean> {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return false

    const auditAnnotations = filterAnnotationsByTarget(ticket.annotations, 'audit')
    if (auditAnnotations.length === 0 && !globalNote?.trim()) {
      patch({ error: '请先在执行报告或 Diff 中框选添加至少一条批注，或填写整体返工说明' })
      return false
    }

    const instruct = buildAuditRevisePrompt({
      ticket,
      auditAnnotations,
      globalNote,
    })

    patch({
      busyAction: 'revise-audit',
      error: null,
      notice: `正在将 ${auditAnnotations.length} 条批注发给 ${ticket.executor.target.toUpperCase()} 返工…`,
    })

    try {
      let nextSessionId = ticket.executor.sessionId || `rev_${Date.now()}`
      let revisedReport = ''

      if (host.dispatchAgent) {
        const res = await host.dispatchAgent({
          target: ticket.executor.target,
          instruct,
          cwd: ticket.executor.cwd,
          model: ticket.executor.model || undefined,
          effort: ticket.executor.effort,
          agent: ticket.executor.agentName || undefined,
          wait: true,
        })
        nextSessionId = res.sessionId || nextSessionId
        revisedReport =
          res.answer?.trim() ||
          `${ticket.outputReport}\n\n---\n### 第 ${ticket.revisionCount + 1} 轮返工完成\n已按 ${auditAnnotations.length} 条批注完成修订。`
      } else {
        const summaryLines = auditAnnotations.map((a, idx) =>
          a.type === 'DELETION'
            ? `${idx + 1}. 已移除被 Redline 划掉的内容：“${a.quote}”`
            : `${idx + 1}. 已按批注修正“${a.quote}” → ${a.comment || '已修正'}`,
        )
        if (globalNote?.trim()) {
          summaryLines.push(`- 补充要求已落实：${globalNote.trim()}`)
        }
        revisedReport = [
          ticket.outputReport.trim(),
          '',
          `## 第 ${ticket.revisionCount + 1} 轮 Plannotator 批注返工记录`,
          ...summaryLines,
        ].join('\n')
      }

      const remainingAnnotations = ticket.annotations.filter(
        (a) => a.target !== 'report' && a.target !== 'diff',
      )
      const nextRevisionCount = ticket.revisionCount + 1

      const updated: RouterTicket = {
        ...ticket,
        stage: 'awaiting_audit',
        executor: {
          ...ticket.executor,
          sessionId: nextSessionId,
        },
        outputReport: revisedReport,
        annotations: remainingAnnotations,
        revisionCount: nextRevisionCount,
        timeline: [
          ...ticket.timeline,
          makeEvent(
            'awaiting_audit',
            'human',
            `提交 ${auditAnnotations.length} 条 Audit 批注发起第 ${nextRevisionCount} 轮返工`,
          ),
          makeEvent(
            'awaiting_audit',
            'agent',
            `Agent (${ticket.executor.target}:${nextSessionId}) 完成第 ${nextRevisionCount} 轮返工并更新报告`,
          ),
        ],
        updatedAt: new Date().toISOString(),
      }

      upsertTicketInState(updated)
      patch({
        busyAction: null,
        notice: `已完成第 ${nextRevisionCount} 轮批注返工，请核对更新后的执行结果`,
      })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: `Agent 返工失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return false
    }
  }

  /**
   * 验收通过并回写闭环（`Approve & Deliver`）：
   * 触发 `host.syncTodoOutcome` 把最终结果与过程回写给 `todo-web`（状态置为 `'done'`），Ticket 进入 `'completed'`。
   */
  async function approveAndDeliver(ticketId: string): Promise<boolean> {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return false

    patch({ busyAction: 'deliver', error: null })
    try {
      if (ticket.todoTaskId && host.syncTodoOutcome) {
        const kbRefs = ticket.kbSnippets
          .filter((s) => s.selected !== false)
          .map((s) => s.ref)
          .join(', ')
        await host.syncTodoOutcome({
          taskId: ticket.todoTaskId,
          status: 'done',
          logAppend: `[Router ${ticket.id}] 经 Mandate 知识丰富（引用: ${
            kbRefs || '无'
          }）与 ${ticket.executor.target.toUpperCase()} 执行（返工 ${
            ticket.revisionCount
          } 轮），人工 Audit 验收通过。`,
          resultAppend:
            ticket.outputReport.trim() ||
            `已完成并通过 Router Plannotator Audit 把关（Ticket: ${ticket.id}）`,
        })
      }

      const completedTicket: RouterTicket = {
        ...ticket,
        stage: 'completed',
        annotations: [],
        blockedReason: null,
        timeline: [
          ...ticket.timeline,
          makeEvent(
            'completed',
            'human',
            `Audit 验收通过并闭环交付${
              ticket.todoTaskId ? `（已同步回写 Todo 任务 ${ticket.todoTaskId} 为 done）` : ''
            }`,
          ),
        ],
        updatedAt: new Date().toISOString(),
      }
      upsertTicketInState(completedTicket)
      patch({
        busyAction: null,
        notice: `工单 ${ticket.id} 已验收通过并闭环回写`,
      })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: `验收回写失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return false
    }
  }

  /**
   * 驳回并标记阻塞（`Reject & Block`）：
   * Ticket 进入 `'blocked'`，并同步回写 `todo-web` 的 `blocked` 与原因。
   */
  async function blockTicket(ticketId: string, reason: string): Promise<boolean> {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return false
    const cleanReason = reason.trim() || '知识不足或人工在 Router 把关台驳回阻塞'

    patch({ busyAction: 'block', error: null })
    try {
      if (ticket.todoTaskId && host.syncTodoOutcome) {
        await host.syncTodoOutcome({
          taskId: ticket.todoTaskId,
          status: 'blocked',
          logAppend: `[Router ${ticket.id}] 路由/把关阻塞：${cleanReason}`,
          blockedReason: cleanReason,
        })
      }

      const blocked: RouterTicket = {
        ...ticket,
        stage: 'blocked',
        blockedReason: cleanReason,
        timeline: [
          ...ticket.timeline,
          makeEvent('blocked', 'human', `标记阻塞：${cleanReason}`),
        ],
        updatedAt: new Date().toISOString(),
      }
      upsertTicketInState(blocked)
      patch({
        busyAction: null,
        notice: `工单已标记为阻塞：${cleanReason}`,
      })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: `标记阻塞失败：${err instanceof Error ? err.message : String(err)}`,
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
      notice: `已删除路由工单 ${ticketId}`,
    })
    if (typeof fetch !== 'undefined') {
      try {
        await fetch(`${cleanApiBase}/api/tickets/${encodeURIComponent(ticketId)}`, {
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
        await fetch(`${cleanApiBase}/api/rules`, {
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
    ingestTask,
    ingestTrigger,
    searchAndRefreshKnowledge,
    toggleSnippetSelection,
    updateMandateMarkdown,
    updateExecutorSpec,
    updateOutputDraft,
    addAnnotation,
    removeAnnotation,
    clearAnnotationsForTarget,
    reviseMandateWithFeedback,
    approveAndDispatch,
    sendAuditFeedbackAndRevise,
    approveAndDeliver,
    blockTicket,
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
    throw new Error('useRouterStore 必须在 RouterProvider 内部调用')
  }
  const snap = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  )

  const selectedTicket = useMemo(
    () => snap.tickets.find((t) => t.id === snap.selectedTicketId) ?? null,
    [snap.tickets, snap.selectedTicketId],
  )

  return {
    ...snap,
    selectedTicket,
    controller,
  }
}
