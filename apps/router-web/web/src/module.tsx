import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { copyText } from '@ursi/clipboard'
import { ContextMenu, Dialog, SidebarGroup, SidebarRow, type MenuState } from '@ursi/sidebar'
import type { ModuleSidebarProps, WorkspaceAction, WorkspaceModule } from '@ursi/workspace-shell'
import { SidebarFrame, useOptionalShell, useWorkspace } from '@ursi/workspace-shell'
import { version } from '../package.json'
import {
  buildAuditRevisePrompt,
  buildDispatchInstruction,
  buildMandateEnrichPrompt,
  buildNaturalSearchQuery,
  filterAnnotationsByTarget,
  isActiveStage,
  isNeedsAttentionStage,
  isResolvedStage,
  parseMarkdownBlocks,
  parseUnifiedDiff,
  resolveExecutorFromContext,
  stageLabel,
  synthesizeDeterministicMandate,
} from './enricher'
import {
  RouterAnnotationTray,
  RouterDiffCanvas,
  RouterMarkdownCanvas,
} from './plannotator-view'
import {
  createRouterController,
  RouterProvider,
  useRouterStore,
  type RouterController,
} from './store'
import type {
  RouterAgentTarget,
  RouterAnnotation,
  RouterAnnotationTarget,
  RouterAnnotationType,
  RouterCommands,
  RouterEffortLevel,
  RouterExecutorSpec,
  RouterIngestTaskInput,
  RouterIngestTriggerInput,
  RouterKbSnippet,
  RouterModuleHost,
  RouterPresetRule,
  RouterPriority,
  RouterTicket,
  RouterTicketStage,
} from './types'

export type {
  RouterAgentTarget,
  RouterAnnotation,
  RouterAnnotationTarget,
  RouterAnnotationType,
  RouterCommands,
  RouterEffortLevel,
  RouterExecutorSpec,
  RouterIngestTaskInput,
  RouterIngestTriggerInput,
  RouterKbSnippet,
  RouterModuleHost,
  RouterPresetRule,
  RouterPriority,
  RouterTicket,
  RouterTicketStage,
}

export {
  buildAuditRevisePrompt,
  buildDispatchInstruction,
  buildMandateEnrichPrompt,
  buildNaturalSearchQuery,
  filterAnnotationsByTarget,
  parseMarkdownBlocks,
  parseUnifiedDiff,
  resolveExecutorFromContext,
  stageLabel,
  synthesizeDeterministicMandate,
}

/** 本模块对外发布到工作区外壳的全局唯一选中类型。 */
export const ROUTER_TICKET_KIND = 'router.ticket'

export interface RouterModuleOptions {
  apiBaseUrl?: string
  storageKey?: string
  host?: RouterModuleHost
}

type AttentionFilter = 'all' | 'attention' | 'active' | 'resolved'

// ---------------------------------------------------------------------------
// 侧边栏：按注意力预算分组 (Needs Attention / Active / Resolved)
// ---------------------------------------------------------------------------

export function RouterSidebar({
  collapsed,
  collapse,
  expand,
  onOpenCreateDialog,
  onOpenRulesDialog,
}: ModuleSidebarProps & {
  onOpenCreateDialog: () => void
  onOpenRulesDialog: () => void
}) {
  const { tickets, selectedTicketId, controller } = useRouterStore()
  const { selection, select } = useWorkspace()
  const containerRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<AttentionFilter>('all')
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>({})
  const [menu, setMenu] = useState<MenuState | null>(null)

  const attentionCount = useMemo(
    () => tickets.filter((t) => isNeedsAttentionStage(t.stage)).length,
    [tickets],
  )
  const activeCount = useMemo(
    () => tickets.filter((t) => isActiveStage(t.stage)).length,
    [tickets],
  )

  const handleSelectTicket = useCallback(
    (ticket: RouterTicket) => {
      controller.selectTicket(ticket.id)
      select({
        kind: ROUTER_TICKET_KIND,
        id: ticket.id,
        label: `[${stageLabel(ticket.stage)}] ${ticket.rawTitle}`,
      })
    },
    [controller, select],
  )

  useEffect(() => {
    if (!selectedTicketId && selection?.kind === ROUTER_TICKET_KIND) {
      select(null)
    }
  }, [selectedTicketId, selection, select])

  const filteredTickets = useMemo(() => {
    const q = query.trim().toLowerCase()
    return tickets.filter((t) => {
      if (filter === 'attention' && !isNeedsAttentionStage(t.stage)) return false
      if (filter === 'active' && !isActiveStage(t.stage)) return false
      if (filter === 'resolved' && !isResolvedStage(t.stage)) return false
      if (!q) return true
      const hay = [
        t.id,
        t.rawTitle,
        t.rawLog,
        t.projectName ?? '',
        t.locationUri ?? '',
        t.tags.join(' '),
        t.executor.target,
      ]
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
  }, [tickets, filter, query])

  const needsAttentionList = useMemo(
    () => filteredTickets.filter((t) => isNeedsAttentionStage(t.stage)),
    [filteredTickets],
  )
  const activeList = useMemo(
    () => filteredTickets.filter((t) => isActiveStage(t.stage)),
    [filteredTickets],
  )
  const resolvedList = useMemo(
    () => filteredTickets.filter((t) => isResolvedStage(t.stage)),
    [filteredTickets],
  )

  const toggleGroup = useCallback((groupKey: string) => {
    setClosedGroups((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }))
  }, [])

  const openMenuAt = useCallback(
    (e: React.MouseEvent, next: Omit<MenuState, 'x' | 'y'>) => {
      e.preventDefault()
      const container = containerRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      setMenu({
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
        ...next,
      })
    },
    [],
  )

  const handleTicketContextMenu = useCallback(
    (e: React.MouseEvent, ticket: RouterTicket) => {
      openMenuAt(e, {
        items: [
          {
            label: '打开工单详情',
            onSelect: () => handleSelectTicket(ticket),
          },
          {
            label: '批准 Mandate 并派发 Agent (Approve & Dispatch)',
            disabled: ticket.stage !== 'awaiting_mandate',
            onSelect: () => {
              void controller.approveAndDispatch(ticket.id)
            },
          },
          {
            label: 'Audit 验收通过并回写闭环 (Approve & Deliver)',
            disabled: ticket.stage !== 'awaiting_audit',
            onSelect: () => {
              void controller.approveAndDeliver(ticket.id)
            },
          },
          {
            label: '复制 Mandate Markdown',
            onSelect: () => {
              void copyText(ticket.mandateMarkdown)
            },
          },
          { type: 'separator' },
          {
            label: '删除此路由工单…',
            danger: true,
            onSelect: () => {
              void controller.deleteTicket(ticket.id)
            },
          },
        ],
      })
    },
    [controller, handleSelectTicket, openMenuAt],
  )

  const renderTicketRow = (ticket: RouterTicket) => {
    const annCount = ticket.annotations.length
    const badgeText =
      ticket.stage === 'awaiting_mandate'
        ? 'PLAN'
        : ticket.stage === 'awaiting_audit'
          ? 'AUDIT'
          : ticket.stage === 'executing'
            ? 'EXEC'
            : ticket.stage === 'evaluating'
              ? 'EVAL'
              : ticket.stage === 'completed'
                ? 'DONE'
                : 'BLOCK'
    const metaPieces = [
      stageLabel(ticket.stage),
      `${ticket.executor.target.toUpperCase()}`,
      `KB:${ticket.kbSnippets.filter((s) => s.selected !== false).length}`,
    ]
    if (annCount > 0) metaPieces.push(`批注:${annCount}`)
    if (ticket.revisionCount > 0) metaPieces.push(`返工:${ticket.revisionCount}`)

    return (
      <SidebarRow
        key={ticket.id}
        active={selectedTicketId === ticket.id}
        className={`router-ticket-row is-${ticket.stage}`}
        label={ticket.rawTitle}
        meta={metaPieces.join(' · ')}
        title={`${ticket.rawTitle}\nID: ${ticket.id}\n状态: ${stageLabel(ticket.stage)}\n位置: ${
          ticket.locationUri || ticket.executor.cwd
        }`}
        trailing={
          <span
            className={`router-stage-pill is-${ticket.stage}${
              isNeedsAttentionStage(ticket.stage) ? ' is-attention' : ''
            }`}
          >
            {badgeText}
          </span>
        }
        onClick={() => handleSelectTicket(ticket)}
        onContextMenu={(e) => handleTicketContextMenu(e, ticket)}
      />
    )
  }

  return (
    <div className="router-module router-sidebar" ref={containerRef}>
      <SidebarFrame
        title="Router"
        collapsed={collapsed}
        collapse={collapse}
        expand={expand}
        items={[
          { label: '待把关', value: String(attentionCount) },
          { label: '执行中', value: String(activeCount) },
        ]}
      >
        <div className="router-sidebar-inner">
          <div className="router-sidebar-toolbar">
            <input
              type="search"
              className="router-sidebar-search"
              placeholder="搜任务、标签、设备或 ID…"
              aria-label="搜索路由工单"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="button"
              className="router-icon-btn"
              title="新建路由任务单"
              onClick={onOpenCreateDialog}
            >
              +
            </button>
            <button
              type="button"
              className="router-icon-btn"
              title="路由规则与 Agent 角色预设"
              onClick={onOpenRulesDialog}
            >
              ⚙
            </button>
          </div>

          <div className="router-filter-bar">
            <div className="router-filter-switch" role="group" aria-label="注意力预算状态过滤">
              {(
                [
                  ['all', '全部'],
                  ['attention', `待把关(${attentionCount})`],
                  ['active', '执行中'],
                  ['resolved', '已闭环'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`router-filter-btn${filter === k ? ' is-active' : ''}`}
                  onClick={() => setFilter(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="router-sidebar-list">
            {filteredTickets.length === 0 ? (
              <div className="router-sidebar-empty">
                {tickets.length === 0
                  ? '暂无路由工单。可从 Todo 转交任务，或点击右上角「+」新建任务交由 Router 检索知识库并生成 Mandate。'
                  : '没有匹配当前筛选条件的工单'}
              </div>
            ) : (
              <>
                <SidebarGroup
                  label="待我把关 (Needs Attention)"
                  title="事前 Mandate 把关 (awaiting_mandate) 与事后产出 Audit (awaiting_audit)"
                  open={!closedGroups['attention']}
                  onToggle={() => toggleGroup('attention')}
                  trailing={
                    <span
                      className={`router-count-pill${
                        needsAttentionList.length > 0 ? ' is-highlight' : ''
                      }`}
                    >
                      {needsAttentionList.length}
                    </span>
                  }
                >
                  {needsAttentionList.length === 0 ? (
                    <div className="router-group-empty">当前无待人工把关的工单</div>
                  ) : (
                    needsAttentionList.map(renderTicketRow)
                  )}
                </SidebarGroup>

                <SidebarGroup
                  label="执行与路由中 (Active)"
                  title="知识检索丰富中 (evaluating) 与 Agent 执行中 (executing)"
                  open={!closedGroups['active']}
                  onToggle={() => toggleGroup('active')}
                  trailing={
                    <span className="router-group-count">{activeList.length}</span>
                  }
                >
                  {activeList.length === 0 ? (
                    <div className="router-group-empty">无正在执行的工单</div>
                  ) : (
                    activeList.map(renderTicketRow)
                  )}
                </SidebarGroup>

                <SidebarGroup
                  label="已闭环 / 已阻塞 (Resolved)"
                  title="已验收交付 (completed) 与已驳回阻塞 (blocked)"
                  open={!closedGroups['resolved']}
                  onToggle={() => toggleGroup('resolved')}
                  trailing={
                    <span className="router-group-count">{resolvedList.length}</span>
                  }
                >
                  {resolvedList.length === 0 ? (
                    <div className="router-group-empty">尚无已闭环工单</div>
                  ) : (
                    resolvedList.map(renderTicketRow)
                  )}
                </SidebarGroup>
              </>
            )}
          </div>
        </div>
      </SidebarFrame>

      <ContextMenu state={menu} onClose={() => setMenu(null)} container={containerRef.current} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// 主工作区：顶部 4 段式生命周期步进条 + 自适应 Plannotator DecisionBar + 双视图
// ---------------------------------------------------------------------------

export function RouterWorkspace({
  host,
  onOpenCreateDialog,
  onOpenRulesDialog,
}: {
  host: RouterModuleHost
  onOpenCreateDialog: () => void
  onOpenRulesDialog: () => void
}) {
  const {
    tickets,
    rules,
    selectedTicket,
    activeTab,
    busyAction,
    error,
    notice,
    controller,
  } = useRouterStore()
  const shell = useOptionalShell()

  const [kbQueryInput, setKbQueryInput] = useState('')
  const [mandateEditMode, setMandateEditMode] = useState<'annotate' | 'source'>('annotate')
  const [auditSubView, setAuditSubView] = useState<'split' | 'report' | 'diff' | 'edit'>('split')
  const [mandateNote, setMandateNote] = useState('')
  const [auditNote, setAuditNote] = useState('')
  const [blockDialogOpen, setBlockDialogOpen] = useState(false)
  const [blockReasonInput, setBlockReasonInput] = useState('')

  useEffect(() => {
    if (selectedTicket) {
      setKbQueryInput(selectedTicket.searchQuery || selectedTicket.rawTitle)
      setMandateNote('')
      setAuditNote('')
    }
  }, [selectedTicket?.id])

  const mandateAnnotations = useMemo(
    () =>
      selectedTicket
        ? filterAnnotationsByTarget(selectedTicket.annotations, 'mandate')
        : [],
    [selectedTicket],
  )

  const auditAnnotations = useMemo(
    () =>
      selectedTicket
        ? filterAnnotationsByTarget(selectedTicket.annotations, 'audit')
        : [],
    [selectedTicket],
  )

  const attentionCount = useMemo(
    () => tickets.filter((t) => isNeedsAttentionStage(t.stage)).length,
    [tickets],
  )

  const handleOpenKbRef = useCallback(
    (pathOrRef: string) => {
      const cleanPath = pathOrRef.split('#')[0] || pathOrRef
      if (host.openKnowledgeEntry) {
        host.openKnowledgeEntry({ path: cleanPath })
        if (shell?.enabled('kb')) shell.reveal('kb')
      }
    },
    [host, shell],
  )

  const handleOpenAgentSession = useCallback(() => {
    if (!selectedTicket?.executor.sessionId || !host.openAgentSession) return
    host.openAgentSession({
      agentType: selectedTicket.executor.target,
      sessionId: selectedTicket.executor.sessionId,
      cwd: selectedTicket.executor.cwd,
    })
    const targetMod = selectedTicket.executor.target === 'pi' ? 'pi' : 'agy'
    if (shell?.enabled(targetMod)) {
      shell.reveal(targetMod)
    } else if (shell?.enabled('agent-web')) {
      shell.reveal('agent-web')
    }
  }, [host, selectedTicket, shell])

  const handleOpenTodoTask = useCallback(() => {
    if (!selectedTicket?.todoTaskId || !host.openTodoTask) return
    void host.openTodoTask({ taskId: selectedTicket.todoTaskId })
    if (shell?.enabled('todo')) shell.reveal('todo')
  }, [host, selectedTicket, shell])

  const stepIndex = useMemo(() => {
    if (!selectedTicket) return 0
    switch (selectedTicket.stage) {
      case 'evaluating':
        return 1
      case 'awaiting_mandate':
        return 2
      case 'executing':
        return 3
      case 'awaiting_audit':
      case 'completed':
      case 'blocked':
        return 4
    }
  }, [selectedTicket])

  return (
    <div className="router-module router-workspace">
      {error ? (
        <div className="router-banner is-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="router-mini-btn"
            onClick={() => controller.clearError()}
          >
            关闭
          </button>
        </div>
      ) : null}

      {notice ? (
        <div className="router-banner is-notice">
          <span>{notice}</span>
          <button
            type="button"
            className="router-mini-btn"
            onClick={() => controller.setNotice(null)}
          >
            知道了
          </button>
        </div>
      ) : null}

      {!selectedTicket ? (
        <div className="router-home-empty">
          <div className="router-home-card">
            <h2 className="router-serif-title">
              AI 任务路由、知识丰富与 Plannotator 批注把关台
            </h2>
            <p className="router-home-lead">
              保护人类注意力预算：将简短任务单通过 <code>kb-web</code> 单一检索接口丰富为结构化{' '}
              <strong>Mandate 任务单（事前 Plan Review）</strong>，派发给 <code>agy</code> /{' '}
              <code>pi</code> 执行后，对执行报告与 Diff 进行{' '}
              <strong>框选划线 Redline 与行内批注返工（事后 Audit）</strong>，验收通过后闭环回写{' '}
              <code>todo-web</code>。
            </p>
            <dl className="router-home-facts">
              <div>
                <dt>待我把关 (Needs Attention)</dt>
                <dd>{attentionCount} 张工单</dd>
              </div>
              <div>
                <dt>总路由工单</dt>
                <dd>{tickets.length} 张</dd>
              </div>
              <div>
                <dt>路由预设规则</dt>
                <dd>{rules.length} 条角色配置</dd>
              </div>
              <div>
                <dt>知识检索模式</dt>
                <dd>
                  {host.searchKnowledge
                    ? '组合根直连 kb-web.search'
                    : 'HTTP /api/kb-web/search + 确定性合成'}
                </dd>
              </div>
            </dl>
            <div className="router-home-actions">
              <button
                type="button"
                className="router-primary-btn"
                onClick={onOpenCreateDialog}
              >
                + 新建路由任务并检索知识库
              </button>
              <button
                type="button"
                className="router-ghost-btn"
                onClick={onOpenRulesDialog}
              >
                ⚙ 配置路由规则与 Agent 预设
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="router-ticket-shell">
          {/* 顶部：工单身份、四阶段步进条与自适应 Plannotator DecisionBar */}
          <header className="router-ticket-header">
            <div className="router-stepper" aria-label="路由工单生命周期阶段">
              {(
                [
                  [1, '1. Trigger & KB 检索'],
                  [2, '2. Mandate 任务单丰富与把关'],
                  [3, '3. Agent 派发执行'],
                  [4, '4. Plannotator 产出 Audit & 闭环'],
                ] as const
              ).map(([idx, label]) => {
                const isDone = stepIndex > idx || selectedTicket.stage === 'completed'
                const isCurrent = stepIndex === idx && selectedTicket.stage !== 'completed'
                return (
                  <div
                    key={idx}
                    className={[
                      'router-step-node',
                      isDone ? 'is-done' : '',
                      isCurrent ? 'is-current' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <span className="router-step-label">{label}</span>
                  </div>
                )
              })}
            </div>

            <div className="router-ticket-title-row">
              <div className="router-ticket-identity">
                <span className={`router-stage-badge is-${selectedTicket.stage}`}>
                  {stageLabel(selectedTicket.stage)}
                </span>
                <span className="router-mono-meta">{selectedTicket.id}</span>
                <span className="router-mono-meta">
                  来源: {selectedTicket.source}
                </span>
                {selectedTicket.todoTaskId ? (
                  <button
                    type="button"
                    className="router-link-chip"
                    disabled={!host.openTodoTask}
                    title="在 Todo 模块中定位原任务"
                    onClick={handleOpenTodoTask}
                  >
                    Todo #{selectedTicket.todoTaskId} ↗
                  </button>
                ) : null}
                {selectedTicket.locationUri ? (
                  <span className="router-uri-chip" title="位置契约 URI">
                    {selectedTicket.locationUri}
                  </span>
                ) : null}
              </div>

              {/* 自适应 Plannotator DecisionBar */}
              <div className="router-decision-bar">
                {activeTab === 'mandate' ? (
                  <>
                    {mandateAnnotations.length > 0 || mandateNote.trim() ? (
                      <button
                        type="button"
                        className="router-primary-btn"
                        disabled={Boolean(busyAction)}
                        onClick={() =>
                          void controller.reviseMandateWithFeedback(selectedTicket.id, {
                            globalNote: mandateNote,
                            useAiAgent: Boolean(host.dispatchAgent),
                          })
                        }
                      >
                        Revise Mandate ({mandateAnnotations.length} 条批注)
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="router-primary-btn"
                      disabled={Boolean(busyAction) || !selectedTicket.mandateMarkdown.trim()}
                      onClick={() => void controller.approveAndDispatch(selectedTicket.id)}
                    >
                      {busyAction === 'dispatch'
                        ? '正在派发 Agent…'
                        : `Approve & Dispatch (${selectedTicket.executor.target.toUpperCase()})`}
                    </button>
                  </>
                ) : (
                  <>
                    {auditAnnotations.length > 0 || auditNote.trim() ? (
                      <button
                        type="button"
                        className="router-primary-btn"
                        disabled={Boolean(busyAction)}
                        onClick={() =>
                          void controller.sendAuditFeedbackAndRevise(
                            selectedTicket.id,
                            auditNote,
                          )
                        }
                      >
                        {busyAction === 'revise-audit'
                          ? '正在驱动 Agent 返工…'
                          : `Send Feedback & Revise (${auditAnnotations.length} 条批注)`}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="router-primary-btn"
                        disabled={
                          Boolean(busyAction) || selectedTicket.stage === 'completed'
                        }
                        onClick={() => void controller.approveAndDeliver(selectedTicket.id)}
                      >
                        {selectedTicket.stage === 'completed'
                          ? '已验收闭环 ✓'
                          : 'Approve & Deliver (验收通过并回写闭环)'}
                      </button>
                    )}
                  </>
                )}
                {selectedTicket.stage !== 'completed' &&
                selectedTicket.stage !== 'blocked' ? (
                  <button
                    type="button"
                    className="router-ghost-btn is-danger"
                    disabled={Boolean(busyAction)}
                    onClick={() => {
                      setBlockReasonInput(selectedTicket.blockedReason || '')
                      setBlockDialogOpen(true)
                    }}
                  >
                    驳回 / 阻塞…
                  </button>
                ) : null}
              </div>
            </div>

            <div className="router-ticket-subbar">
              <div className="router-ticket-heading">
                <h2 className="router-ticket-title">{selectedTicket.rawTitle}</h2>
                {selectedTicket.tags.length > 0 ? (
                  <div className="router-tag-list">
                    {selectedTicket.tags.map((t) => (
                      <span key={t} className="router-tag-pill">
                        {t}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="router-view-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'mandate'}
                  className={`router-tab-btn${activeTab === 'mandate' ? ' is-active' : ''}`}
                  onClick={() => controller.setActiveTab('mandate')}
                >
                  1. Mandate 丰富与知识引用 (Eval & Mandate)
                  {mandateAnnotations.length > 0 ? ` [${mandateAnnotations.length}]` : ''}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'audit'}
                  className={`router-tab-btn${activeTab === 'audit' ? ' is-active' : ''}`}
                  onClick={() => controller.setActiveTab('audit')}
                >
                  2. 产出把关与批注返工 (Plannotator Audit)
                  {auditAnnotations.length > 0
                    ? ` [${auditAnnotations.length}]`
                    : selectedTicket.revisionCount > 0
                      ? ` (返工 ${selectedTicket.revisionCount})`
                      : ''}
                </button>
              </div>
            </div>
          </header>

          {/* 主体：Tab 1 (Mandate 丰富与知识引用) vs Tab 2 (产出把关与批注返工) */}
          {activeTab === 'mandate' ? (
            <div className="router-mandate-split">
              {/* 左栏：原始任务单 + kb-web 单一检索抽象召回面板 + 执行器配置 */}
              <aside className="router-kb-column">
                <section className="router-panel-box">
                  <div className="router-panel-head">
                    <span className="router-panel-title">原始任务单 (Raw Task)</span>
                    <span className="router-mono-meta">
                      优先级: {selectedTicket.priority.toUpperCase()}
                    </span>
                  </div>
                  <div className="router-raw-summary">
                    <div className="router-raw-title">{selectedTicket.rawTitle}</div>
                    {selectedTicket.rawLog ? (
                      <pre className="router-raw-log">{selectedTicket.rawLog}</pre>
                    ) : (
                      <div className="router-muted-text">（无附加原始说明）</div>
                    )}
                  </div>
                </section>

                <section className="router-panel-box router-kb-box">
                  <div className="router-panel-head">
                    <span className="router-panel-title">
                      知识库单一检索接口 (kb-web.search)
                    </span>
                    <span className="router-mono-meta">
                      命中 {selectedTicket.kbSnippets.length} 条
                    </span>
                  </div>
                  <div className="router-kb-search-row">
                    <input
                      type="text"
                      className="router-input"
                      placeholder="输入自由检索词查询 kb-web (Git HEAD)…"
                      value={kbQueryInput}
                      onChange={(e) => setKbQueryInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void controller.searchAndRefreshKnowledge(
                            selectedTicket.id,
                            kbQueryInput,
                          )
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="router-ghost-btn"
                      disabled={busyAction === 'search-kb'}
                      onClick={() =>
                        void controller.searchAndRefreshKnowledge(
                          selectedTicket.id,
                          kbQueryInput,
                        )
                      }
                    >
                      {busyAction === 'search-kb' ? '检索中…' : '检索并合成'}
                    </button>
                  </div>

                  <div className="router-kb-snippet-list">
                    {selectedTicket.kbSnippets.length === 0 ? (
                      <div className="router-empty-note">
                        当前检索词未命中知识切片。可输入相关项目、规程或设备名重新检索，或直接按通用规范生成 Mandate。
                      </div>
                    ) : (
                      selectedTicket.kbSnippets.map((snip) => {
                        const checked = snip.selected !== false
                        return (
                          <div
                            key={snip.ref}
                            className={`router-snippet-card${checked ? ' is-selected' : ''}`}
                          >
                            <div className="router-snippet-top">
                              <label className="router-snippet-check">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() =>
                                    controller.toggleSnippetSelection(
                                      selectedTicket.id,
                                      snip.ref,
                                    )
                                  }
                                />
                                <strong>{snip.title}</strong>
                              </label>
                              <span className="router-kind-tag">
                                {snip.kind === 'article' ? '长文切片' : '词条'}
                              </span>
                            </div>
                            <div className="router-snippet-ref-row">
                              <code className="router-snippet-ref">{snip.ref}</code>
                              <button
                                type="button"
                                className="router-mini-btn"
                                title="在 kb-web 知识库把关台中打开原文"
                                onClick={() => handleOpenKbRef(snip.path || snip.ref)}
                              >
                                打开知识库 ↗
                              </button>
                            </div>
                            {snip.when ? (
                              <div className="router-snippet-when">
                                触发条件: {snip.when}
                              </div>
                            ) : null}
                            <pre className="router-snippet-preview">
                              {snip.content.slice(0, 280)}
                              {snip.content.length > 280 ? '…' : ''}
                            </pre>
                          </div>
                        )
                      })
                    )}
                  </div>
                </section>

                {/* 底部：派发目标选择器 (Executor Target / Profile / Effort / CWD) */}
                <section className="router-panel-box">
                  <div className="router-panel-head">
                    <span className="router-panel-title">
                      派发目标与执行器配置 (Executor)
                    </span>
                  </div>
                  <div className="router-executor-grid">
                    <label className="router-field-label">
                      目标 Agent
                      <select
                        className="router-select"
                        aria-label="目标 Agent"
                        value={selectedTicket.executor.target}
                        onChange={(e) =>
                          controller.updateExecutorSpec(selectedTicket.id, {
                            target: e.target.value as RouterAgentTarget,
                          })
                        }
                      >
                        <option value="agy">AGY (Antigravity 无头执行器)</option>
                        <option value="pi">PI (Pi Subagent 执行器)</option>
                      </select>
                    </label>
                    <label className="router-field-label">
                      推理强度 (Effort)
                      <select
                        className="router-select"
                        aria-label="推理强度"
                        value={selectedTicket.executor.effort ?? 'medium'}
                        onChange={(e) =>
                          controller.updateExecutorSpec(selectedTicket.id, {
                            effort: e.target.value as RouterEffortLevel,
                          })
                        }
                      >
                        <option value="low">low (快速)</option>
                        <option value="medium">medium (均衡)</option>
                        <option value="high">high (深度审慎)</option>
                      </select>
                    </label>
                    <label className="router-field-label">
                      Agent 角色 / Profile
                      <input
                        type="text"
                        className="router-input"
                        placeholder="如 code-executor / netops-operator"
                        value={selectedTicket.executor.agentName ?? ''}
                        onChange={(e) =>
                          controller.updateExecutorSpec(selectedTicket.id, {
                            agentName: e.target.value,
                          })
                        }
                      />
                    </label>
                    <label className="router-field-label">
                      执行工作目录 (cwd)
                      <input
                        type="text"
                        className="router-input"
                        value={selectedTicket.executor.cwd}
                        onChange={(e) =>
                          controller.updateExecutorSpec(selectedTicket.id, {
                            cwd: e.target.value,
                          })
                        }
                      />
                    </label>
                  </div>
                </section>
              </aside>

              {/* 右栏/主体：丰富后的 Mandate 任务单（支持框选批注 Redline/Comment 与 Markdown 源码直编） */}
              <div className="router-mandate-main">
                <div className="router-canvas-toolbar">
                  <span className="router-canvas-title">
                    丰富后的任务单 (Enriched Mandate · 事前门禁 Plan Review)
                  </span>
                  <div className="router-canvas-tools">
                    <button
                      type="button"
                      className={`router-mode-btn${
                        mandateEditMode === 'annotate' ? ' is-active' : ''
                      }`}
                      onClick={() => setMandateEditMode('annotate')}
                    >
                      阅读与框选批注模式
                    </button>
                    <button
                      type="button"
                      className={`router-mode-btn${
                        mandateEditMode === 'source' ? ' is-active' : ''
                      }`}
                      onClick={() => setMandateEditMode('source')}
                    >
                      Markdown 源码直编
                    </button>
                    <button
                      type="button"
                      className="router-mini-btn"
                      onClick={() => void copyText(selectedTicket.mandateMarkdown)}
                    >
                      复制 Mandate
                    </button>
                  </div>
                </div>

                <div className="router-canvas-scroll">
                  {mandateEditMode === 'source' ? (
                    <div className="router-source-editor-wrap">
                      <textarea
                        className="router-textarea"
                        aria-label="Mandate Markdown 源码编辑器"
                        value={selectedTicket.mandateMarkdown}
                        onChange={(e) =>
                          controller.updateMandateMarkdown(
                            selectedTicket.id,
                            e.target.value,
                          )
                        }
                      />
                    </div>
                  ) : (
                    <RouterMarkdownCanvas
                      target="mandate"
                      markdown={selectedTicket.mandateMarkdown}
                      annotations={selectedTicket.annotations}
                      hintText="事前把关 (Plannotator Plan Review)：用鼠标直接框选 Mandate 任意句子即可标记「划掉 Redline」或添加「行内批注」，点击 Revise Mandate 重新合成；确认无误后点击右上角 Approve & Dispatch 派发给 Agent 执行。"
                      onAddAnnotation={(input) =>
                        controller.addAnnotation({
                          ticketId: selectedTicket.id,
                          ...input,
                        })
                      }
                    />
                  )}
                </div>

                <RouterAnnotationTray
                  title="Mandate 事前把关批注"
                  annotations={mandateAnnotations}
                  globalNote={mandateNote}
                  actionLabel={
                    busyAction === 'revise-mandate'
                      ? '正在重写 Mandate…'
                      : `按批注重新丰富 Mandate (${mandateAnnotations.length})`
                  }
                  busy={Boolean(busyAction)}
                  onGlobalNoteChange={setMandateNote}
                  onRemove={(id) => controller.removeAnnotation(selectedTicket.id, id)}
                  onClearAll={() =>
                    controller.clearAnnotationsForTarget(selectedTicket.id, 'mandate')
                  }
                  onSubmitRevise={() =>
                    void controller.reviseMandateWithFeedback(selectedTicket.id, {
                      globalNote: mandateNote,
                      useAiAgent: Boolean(host.dispatchAgent),
                    })
                  }
                />
              </div>
            </div>
          ) : (
            /* Tab 2: 产出把关与批注返工 (Plannotator Audit) */
            <div className="router-audit-shell">
              <div className="router-canvas-toolbar">
                <div className="router-audit-session-bar">
                  <span className="router-canvas-title">
                    执行会话：
                    <code>
                      {selectedTicket.executor.target}:
                      {selectedTicket.executor.sessionId || '未派发'}
                    </code>
                  </span>
                  <span className="router-mono-meta">
                    cwd: {selectedTicket.executor.cwd}
                  </span>
                  <span className="router-mono-meta">
                    返工轮次: {selectedTicket.revisionCount}
                  </span>
                  {selectedTicket.executor.sessionId ? (
                    <button
                      type="button"
                      className="router-link-chip"
                      disabled={!host.openAgentSession}
                      onClick={handleOpenAgentSession}
                    >
                      在 Agent 工作台打开会话 ↗
                    </button>
                  ) : null}
                </div>

                <div className="router-canvas-tools">
                  {(
                    [
                      ['split', '双栏对照 (报告 + Diff)'],
                      ['report', '仅看执行报告'],
                      ['diff', '仅看变更 Diff'],
                      ['edit', '录入/编辑产出'],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      className={`router-mode-btn${auditSubView === k ? ' is-active' : ''}`}
                      onClick={() => setAuditSubView(k)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {selectedTicket.blockedReason ? (
                <div className="router-blocked-callout">
                  <strong>当前工单已阻塞：</strong> {selectedTicket.blockedReason}
                </div>
              ) : null}

              <div className="router-audit-body">
                {auditSubView === 'edit' ? (
                  <div className="router-audit-editor-grid">
                    <div className="router-audit-editor-col">
                      <div className="router-panel-head">
                        <span className="router-panel-title">
                          执行报告 Markdown (outputReport)
                        </span>
                      </div>
                      <textarea
                        className="router-textarea"
                        value={selectedTicket.outputReport}
                        placeholder="粘贴或编辑 Agent 执行报告 Markdown…"
                        onChange={(e) =>
                          controller.updateOutputDraft(selectedTicket.id, {
                            outputReport: e.target.value,
                          })
                        }
                      />
                    </div>
                    <div className="router-audit-editor-col">
                      <div className="router-panel-head">
                        <span className="router-panel-title">
                          代码/配置变更 Unified Diff (outputDiff)
                        </span>
                      </div>
                      <textarea
                        className="router-textarea"
                        value={selectedTicket.outputDiff}
                        placeholder="粘贴或编辑 Unified Diff…"
                        onChange={(e) =>
                          controller.updateOutputDraft(selectedTicket.id, {
                            outputDiff: e.target.value,
                          })
                        }
                      />
                    </div>
                  </div>
                ) : (
                  <div
                    className={`router-audit-columns is-${auditSubView}`}
                  >
                    {(auditSubView === 'split' || auditSubView === 'report') ? (
                      <div className="router-audit-pane">
                        <div className="router-pane-subhead">
                          <span>执行结果报告 (Markdown Report · 框选文字可划掉或批注)</span>
                        </div>
                        <div className="router-pane-scroll">
                          <RouterMarkdownCanvas
                            target="report"
                            markdown={
                              selectedTicket.outputReport ||
                              '> 尚未产生执行报告。请先在「1. Mandate 丰富与知识引用」点击 **Approve & Dispatch** 派发给 Agent 执行。'
                            }
                            annotations={selectedTicket.annotations}
                            hintText="事后把关 (Plannotator Result Review)：对照 Mandate 验收标准，框选报告中任何不准确或未完成的内容标记「划掉 Redline」或「行内批注」。"
                            onAddAnnotation={(input) =>
                              controller.addAnnotation({
                                ticketId: selectedTicket.id,
                                ...input,
                              })
                            }
                          />
                        </div>
                      </div>
                    ) : null}

                    {(auditSubView === 'split' || auditSubView === 'diff') ? (
                      <div className="router-audit-pane">
                        <div className="router-pane-subhead">
                          <span>代码/配置变更 (Unified Diff · 框选代码行可划掉或批注)</span>
                        </div>
                        <div className="router-pane-scroll">
                          <RouterDiffCanvas
                            diff={selectedTicket.outputDiff}
                            annotations={selectedTicket.annotations}
                            onAddAnnotation={(input) =>
                              controller.addAnnotation({
                                ticketId: selectedTicket.id,
                                ...input,
                              })
                            }
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>

              <RouterAnnotationTray
                title="Plannotator 事后 Audit 返工批注托盘"
                annotations={auditAnnotations}
                globalNote={auditNote}
                actionLabel={
                  busyAction === 'revise-audit'
                    ? '正在发送批注返工…'
                    : `Send Feedback & Revise (${auditAnnotations.length} 条批注)`
                }
                busy={Boolean(busyAction)}
                onGlobalNoteChange={setAuditNote}
                onRemove={(id) => controller.removeAnnotation(selectedTicket.id, id)}
                onClearAll={() =>
                  controller.clearAnnotationsForTarget(selectedTicket.id, 'audit')
                }
                onSubmitRevise={() =>
                  void controller.sendAuditFeedbackAndRevise(
                    selectedTicket.id,
                    auditNote,
                  )
                }
              />

              {/* 底部时间线摘要 */}
              {selectedTicket.timeline.length > 0 ? (
                <footer className="router-timeline-strip">
                  <span className="router-timeline-label">流转轨迹：</span>
                  <div className="router-timeline-items">
                    {selectedTicket.timeline.slice(-3).map((evt) => (
                      <span key={evt.id} className="router-timeline-item">
                        [{evt.actor}] {evt.summary}
                      </span>
                    ))}
                  </div>
                </footer>
              ) : null}
            </div>
          )}
        </div>
      )}

      {/* 驳回 / 阻塞对话框 */}
      <Dialog
        open={blockDialogOpen}
        title="驳回并标记工单阻塞 (Reject & Block)"
        onClose={() => setBlockDialogOpen(false)}
        width={460}
      >
        <div className="router-dialog-body">
          <p className="router-dialog-desc">
            当知识库缺少必要现场参数、操作越权或 Agent 产出无法满足要求时，可将工单标记为{' '}
            <code>blocked</code>，并自动把阻塞原因同步回写至 <code>todo-web</code>。
          </p>
          <label className="router-field-label">
            阻塞原因
            <input
              type="text"
              className="router-input"
              placeholder="例如：缺少 nm105 网关防火墙端口白名单知识词条，需先补充入库…"
              value={blockReasonInput}
              onChange={(e) => setBlockReasonInput(e.target.value)}
            />
          </label>
          <div className="router-dialog-foot">
            <button
              type="button"
              className="router-ghost-btn"
              onClick={() => setBlockDialogOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="router-primary-btn"
              onClick={() => {
                if (!selectedTicket) return
                setBlockDialogOpen(false)
                void controller.blockTicket(selectedTicket.id, blockReasonInput)
              }}
            >
              确认标记阻塞并回写 Todo
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 弹窗：新建路由任务单 + 路由预设规则配置
// ---------------------------------------------------------------------------

function RouterDialogs({
  createOpen,
  rulesOpen,
  onCloseCreate,
  onCloseRules,
}: {
  createOpen: boolean
  rulesOpen: boolean
  onCloseCreate: () => void
  onCloseRules: () => void
}) {
  const { rules, busyAction, controller } = useRouterStore()
  const { select } = useWorkspace()

  const [title, setTitle] = useState('')
  const [log, setLog] = useState('')
  const [tagsText, setTagsText] = useState('')
  const [priority, setPriority] = useState<RouterPriority>('medium')
  const [projectName, setProjectName] = useState('ursi-flow')
  const [locationUri, setLocationUri] = useState('file:///data/dev/ursi-flow')
  const [autoDispatch, setAutoDispatch] = useState(false)

  const handleCreateSubmit = async () => {
    if (!title.trim()) return
    const tags = tagsText
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean)
    onCloseCreate()
    const { ticketId } = await controller.ingestTask({
      source: 'manual',
      title: title.trim(),
      log: log.trim() || undefined,
      tags,
      priority,
      projectName: projectName.trim() || null,
      locationUri: locationUri.trim() || null,
      autoDispatch,
    })
    select({
      kind: ROUTER_TICKET_KIND,
      id: ticketId,
      label: title.trim(),
    })
    setTitle('')
    setLog('')
    setTagsText('')
  }

  return (
    <div className="router-module">
      <Dialog
        open={createOpen}
        title="新建路由任务单 (Eval & Mandate)"
        onClose={onCloseCreate}
        width={540}
      >
        <div className="router-dialog-body">
          <p className="router-dialog-desc">
            输入一句简短任务描述与位置 URI，Router 将自动调用 <code>kb-web</code> 单一检索接口提取知识切片，并合成为上下文清晰的 Mandate 任务单。
          </p>
          <label className="router-field-label">
            任务标题 (必填)
            <input
              type="text"
              className="router-input"
              placeholder="例如：更新 nm105 网关 dae DNS 分流策略并热重载"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <div className="router-dialog-row">
            <label className="router-field-label">
              项目名称
              <input
                type="text"
                className="router-input"
                placeholder="如 ursi-flow"
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
              />
            </label>
            <label className="router-field-label">
              优先级
              <select
                className="router-select"
                value={priority}
                onChange={(e) => setPriority(e.target.value as RouterPriority)}
              >
                <option value="high">High (高优)</option>
                <option value="medium">Medium (标准)</option>
                <option value="low">Low (低优)</option>
              </select>
            </label>
          </div>
          <label className="router-field-label">
            位置契约 URI (file:///abs 或 ssh://device/abs)
            <input
              type="text"
              className="router-input"
              placeholder="如 file:///data/dev/ursi-flow 或 ssh://nm105/etc/dae"
              value={locationUri}
              onChange={(e) => setLocationUri(e.target.value)}
            />
          </label>
          <label className="router-field-label">
            自由标签 (逗号或空格分隔，无需固定三维前缀)
            <input
              type="text"
              className="router-input"
              placeholder="如 nm105, dae, dns"
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
            />
          </label>
          <label className="router-field-label">
            补充说明 / 原始日志
            <textarea
              className="router-textarea is-compact"
              placeholder="可选：粘贴报错信息或具体要求…"
              value={log}
              onChange={(e) => setLog(e.target.value)}
            />
          </label>
          <label className="router-checkbox-line">
            <input
              type="checkbox"
              checked={autoDispatch}
              onChange={(e) => setAutoDispatch(e.target.checked)}
            />
            <span>
              全自动派发 (autoDispatch)：非远程/高风险任务在合成 Mandate 后直接派发给 Agent
            </span>
          </label>
          <div className="router-dialog-foot">
            <button type="button" className="router-ghost-btn" onClick={onCloseCreate}>
              取消
            </button>
            <button
              type="button"
              className="router-primary-btn"
              disabled={!title.trim() || Boolean(busyAction)}
              onClick={() => void handleCreateSubmit()}
            >
              创建并检索知识丰富 Mandate
            </button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={rulesOpen}
        title="路由角色与执行器预设规则 (Router Preset Rules)"
        onClose={onCloseRules}
        width={620}
      >
        <div className="router-dialog-body">
          <p className="router-dialog-desc">
            Router 按任务自由语义与位置 URI 自动匹配最佳执行器配置；涉及远程 <code>ssh://</code> 或高风险规则时强制停在{' '}
            <code>awaiting_mandate</code> 保护人类事前把关权。
          </p>
          <div className="router-rules-list">
            {rules.map((r) => (
              <div key={r.id} className="router-rule-card">
                <div className="router-rule-head">
                  <strong>{r.name}</strong>
                  <span className="router-kind-tag">
                    {r.target.toUpperCase()} · {r.agentName} · effort:{r.effort}
                  </span>
                </div>
                <div className="router-rule-desc">{r.description}</div>
                <div className="router-rule-meta">
                  <span>触发词: {r.matchKeywords.join(', ')}</span>
                  <span>
                    全自动准入: {r.autoDispatchAllowed ? '允许' : '禁止（强制事前把关）'}
                  </span>
                </div>
              </div>
            ))}
          </div>
          <div className="router-dialog-foot">
            <button type="button" className="router-primary-btn" onClick={onCloseRules}>
              完成
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  )
}

function RouterStatus() {
  const { tickets, selectedTicket } = useRouterStore()
  const attention = tickets.filter((t) => isNeedsAttentionStage(t.stage)).length
  const active = tickets.filter((t) => isActiveStage(t.stage)).length
  return (
    <span>
      待把关 {attention} · 执行中 {active} · 总工单 {tickets.length}
      {selectedTicket ? ` · [${stageLabel(selectedTicket.stage)}] ${selectedTicket.rawTitle}` : ''}
    </span>
  )
}

// ---------------------------------------------------------------------------
// 模块工厂：createRouterModule
// ---------------------------------------------------------------------------

export function createRouterModule(
  options: RouterModuleOptions = {},
): WorkspaceModule & { commands: RouterCommands; controller: RouterController } {
  const apiBaseUrl = options.apiBaseUrl ?? '/api/router-web'
  const storageKey = options.storageKey ?? 'ursi.router-web'
  const host: RouterModuleHost = options.host ?? {}
  const controller = createRouterController(apiBaseUrl, storageKey, host)

  let openCreateDialogFn: (() => void) | null = null
  let openRulesDialogFn: (() => void) | null = null

  function SidebarWithDialogs(props: ModuleSidebarProps) {
    const [createOpen, setCreateOpen] = useState(false)
    const [rulesOpen, setRulesOpen] = useState(false)
    openCreateDialogFn = () => setCreateOpen(true)
    openRulesDialogFn = () => setRulesOpen(true)

    return (
      <>
        <RouterSidebar
          {...props}
          onOpenCreateDialog={() => setCreateOpen(true)}
          onOpenRulesDialog={() => setRulesOpen(true)}
        />
        <RouterDialogs
          createOpen={createOpen}
          rulesOpen={rulesOpen}
          onCloseCreate={() => setCreateOpen(false)}
          onCloseRules={() => setRulesOpen(false)}
        />
      </>
    )
  }

  function WorkspaceEntry() {
    return (
      <RouterWorkspace
        host={host}
        onOpenCreateDialog={() => openCreateDialogFn?.()}
        onOpenRulesDialog={() => openRulesDialogFn?.()}
      />
    )
  }

  const commands: RouterCommands = {
    ingestTask: (input) => controller.ingestTask(input),
    ingestTrigger: (input) => controller.ingestTrigger(input),
    openTicket: ({ ticketId }) => {
      controller.selectTicket(ticketId)
    },
  }

  const actions: WorkspaceAction[] = [
    {
      id: 'router.approve-dispatch',
      label: 'Approve & Dispatch (批准 Mandate 并派发 Agent)',
      appliesTo: (sel) => sel?.kind === ROUTER_TICKET_KIND,
      disabledReason: (sel) => {
        const snap = controller.getState()
        const ticket = snap.tickets.find((t) => t.id === sel?.id)
        if (!ticket) return '未找到当前路由工单'
        if (!ticket.mandateMarkdown.trim()) return 'Mandate 内容为空'
        if (ticket.stage === 'completed') return '工单已验收闭环'
        return null
      },
      run: async (sel) => {
        if (!sel) return
        await controller.approveAndDispatch(sel.id)
      },
    },
    {
      id: 'router.approve-deliver',
      label: 'Approve & Deliver (Audit 验收通过并回写 Todo)',
      appliesTo: (sel) => sel?.kind === ROUTER_TICKET_KIND,
      disabledReason: (sel) => {
        const snap = controller.getState()
        const ticket = snap.tickets.find((t) => t.id === sel?.id)
        if (!ticket) return '未找到当前路由工单'
        if (ticket.stage !== 'awaiting_audit') {
          return '仅处于待审产出 (awaiting_audit) 阶段的工单可验收交付'
        }
        return null
      },
      run: async (sel) => {
        if (!sel) return
        await controller.approveAndDeliver(sel.id)
      },
    },
    {
      id: 'router.open-agent-session',
      label: '打开执行 Agent 会话',
      appliesTo: (sel) => sel?.kind === ROUTER_TICKET_KIND,
      disabledReason: (sel, shell) => {
        if (!host.openAgentSession) return '组合根未接入 Agent 会话打开能力'
        const snap = controller.getState()
        const ticket = snap.tickets.find((t) => t.id === sel?.id)
        if (!ticket?.executor.sessionId) return '该工单尚未产生 Agent 执行会话'
        const targetMod = ticket.executor.target === 'pi' ? 'pi' : 'agy'
        if (!shell.enabled(targetMod) && !shell.enabled('agent-web')) {
          return `${targetMod} 模块未在当前 profile 中启用`
        }
        return null
      },
      run: async (sel, shell) => {
        if (!sel || !host.openAgentSession) return
        const ticket = controller.getState().tickets.find((t) => t.id === sel.id)
        if (!ticket?.executor.sessionId) return
        host.openAgentSession({
          agentType: ticket.executor.target,
          sessionId: ticket.executor.sessionId,
          cwd: ticket.executor.cwd,
        })
        const targetMod = ticket.executor.target === 'pi' ? 'pi' : 'agy'
        if (shell.enabled(targetMod)) {
          shell.reveal(targetMod)
        } else if (shell.enabled('agent-web')) {
          shell.reveal('agent-web')
        }
      },
    },
    {
      id: 'router.open-todo-task',
      label: '在 Todo 模块定位原任务',
      appliesTo: (sel) => sel?.kind === ROUTER_TICKET_KIND,
      disabledReason: (sel, shell) => {
        if (!host.openTodoTask) return '组合根未接入 Todo 模块定位能力'
        if (!shell.enabled('todo')) return 'Todo 模块未在当前 profile 中启用'
        const ticket = controller.getState().tickets.find((t) => t.id === sel?.id)
        if (!ticket?.todoTaskId) return '该工单未关联 Todo 任务 ID'
        return null
      },
      run: async (sel, shell) => {
        if (!sel || !host.openTodoTask) return
        const ticket = controller.getState().tickets.find((t) => t.id === sel.id)
        if (!ticket?.todoTaskId) return
        await host.openTodoTask({ taskId: ticket.todoTaskId })
        shell.reveal('todo')
      },
    },
  ]

  return {
    id: 'router',
    title: 'Router',
    version,
    Provider: ({ children }) => (
      <RouterProvider controller={controller}>{children}</RouterProvider>
    ),
    Sidebar: SidebarWithDialogs,
    Workspace: WorkspaceEntry,
    context: {
      kind: ROUTER_TICKET_KIND,
      summary: (selection) => selection.label ?? selection.id,
      Status: RouterStatus,
    },
    actions,
    keepMounted: false,
    collapsedSidebarSize: 32,
    minSidebarSize: 280,
    commands,
    controller,
  }
}
