import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { EntityProvider } from '@ursi/entity'
import { copyText } from '@ursi/clipboard'
import { ContextMenu, Dialog, SidebarGroup, SidebarRow, type MenuState } from '@ursi/sidebar'
import type { ModuleSidebarProps, WorkspaceAction, WorkspaceModule } from '@ursi/workspace-shell'
import { SidebarFrame, useOptionalShell, useWorkspace } from '@ursi/workspace-shell'
import { version } from '../package.json'
import {
  buildDispatchInstruction,
  buildResultRevisePrompt,
  DEFAULT_EXECUTORS,
  filterAnnotationsByTarget,
  isActiveStage,
  isClosedStage,
  isNeedsAttentionStage,
  stageLabel,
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
  RouterAnnotation,
  RouterAnnotationTarget,
  RouterAnnotationType,
  RouterCommands,
  RouterContextReference,
  RouterExecutorDescriptor,
  RouterModuleHost,
  RouterPresetRule,
  RouterSubmitInput,
  RouterTicket,
  RouterTicketStage,
} from './types'

export type {
  RouterAnnotation,
  RouterAnnotationTarget,
  RouterAnnotationType,
  RouterCommands,
  RouterContextReference,
  RouterExecutorDescriptor,
  RouterModuleHost,
  RouterPresetRule,
  RouterSubmitInput,
  RouterTicket,
  RouterTicketStage,
}

export { buildDispatchInstruction, buildResultRevisePrompt, stageLabel }

/** 本模块对外发布到工作区外壳的全局唯一选中类型。 */
export const ROUTER_TICKET_KIND = 'router.ticket'

export interface RouterModuleOptions {
  apiBaseUrl?: string
  storageKey?: string
  host?: RouterModuleHost
  executors?: RouterExecutorDescriptor[]
}

type AttentionFilter = 'all' | 'attention' | 'active' | 'closed'

// ---------------------------------------------------------------------------
// 侧边栏：按注意力预算分组 (Needs Attention / Running / Closed)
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
        label: `[${stageLabel(ticket.stage)}] ${ticket.title}`,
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
      if (filter === 'closed' && !isClosedStage(t.stage)) return false
      if (!q) return true
      const hay = [t.id, t.title, t.brief, t.source, t.executorId, ...t.tags]
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
  }, [tickets, filter, query])

  const attentionTickets = useMemo(
    () => filteredTickets.filter((t) => isNeedsAttentionStage(t.stage)),
    [filteredTickets],
  )
  const activeTickets = useMemo(
    () => filteredTickets.filter((t) => isActiveStage(t.stage)),
    [filteredTickets],
  )
  const closedTickets = useMemo(
    () => filteredTickets.filter((t) => isClosedStage(t.stage)),
    [filteredTickets],
  )

  const toggleGroup = (key: string) => {
    setClosedGroups((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const openMenuForTicket = (e: React.MouseEvent, ticket: RouterTicket) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          label: '打开工单',
          onSelect: () => handleSelectTicket(ticket),
        },
        {
          label: '删除工单',
          danger: true,
          onSelect: () => {
            void controller.deleteTicket(ticket.id)
          },
        },
      ],
    })
  }

  return (
    <div ref={containerRef} className="router-module router-sidebar" style={{ height: '100%' }}>
      <SidebarFrame
        title="Router"
        collapsed={collapsed}
        collapse={collapse}
        expand={expand}
        hideHeader
        items={[
          { label: '待把关', value: String(attentionCount) },
          { label: '执行中', value: String(activeCount) },
        ]}
      >
        <div className="router-sidebar-head">
          <div className="router-sidebar-title-row">
            <span className="router-sidebar-brand">Router</span>
            <span className="router-attention-badge" title="待把关工单数">
              把关 {attentionCount}
            </span>
            <div className="router-sidebar-actions">
              <button
                type="button"
                className="router-icon-btn"
                title="路由规则配置"
                onClick={onOpenRulesDialog}
              >
                ⚙
              </button>
              <button
                type="button"
                className="router-icon-btn is-primary"
                title="新建工单"
                onClick={onOpenCreateDialog}
              >
                +
              </button>
              <button
                type="button"
                className="router-icon-btn"
                title="收起侧边栏"
                onClick={collapse}
              >
                «
              </button>
            </div>
          </div>

          <input
            type="search"
            className="router-search-input"
            placeholder="搜索标题、标签、执行器…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />

          <div className="router-filter-pills">
            <button
              type="button"
              className={`router-pill ${filter === 'all' ? 'is-active' : ''}`}
              onClick={() => setFilter('all')}
            >
              全部 {tickets.length}
            </button>
            <button
              type="button"
              className={`router-pill ${filter === 'attention' ? 'is-active' : ''}`}
              onClick={() => setFilter('attention')}
            >
              待把关 {attentionCount}
            </button>
            <button
              type="button"
              className={`router-pill ${filter === 'active' ? 'is-active' : ''}`}
              onClick={() => setFilter('active')}
            >
              执行中 {activeCount}
            </button>
            <button
              type="button"
              className={`router-pill ${filter === 'closed' ? 'is-active' : ''}`}
              onClick={() => setFilter('closed')}
            >
              已闭环
            </button>
          </div>
        </div>
      {filteredTickets.length === 0 ? (
        <div className="router-empty-sidebar">
          <p>暂无匹配的工单</p>
          <button
            type="button"
            className="router-btn is-primary"
            onClick={onOpenCreateDialog}
          >
            + 新建工单
          </button>
        </div>
      ) : (
        <>
          {attentionTickets.length > 0 ? (
            <SidebarGroup
              label={`待我把关 (${attentionTickets.length})`}
              open={!closedGroups['attention']}
              onToggle={() => toggleGroup('attention')}
            >
              {attentionTickets.map((ticket) => (
                <SidebarRow
                  key={ticket.id}
                  active={selectedTicketId === ticket.id}
                  onClick={() => handleSelectTicket(ticket)}
                  onContextMenu={(e) => openMenuForTicket(e, ticket)}
                  label={
                    <div className="router-row-label">
                      <span className="router-row-title">{ticket.title}</span>
                      <span className="router-row-meta">
                        <span className={`router-stage-pill is-${ticket.stage}`}>
                          {stageLabel(ticket.stage)}
                        </span>
                        <span>{ticket.executorId}</span>
                        {ticket.annotations.length > 0 ? (
                          <span className="router-ann-count">
                            批注 {ticket.annotations.length}
                          </span>
                        ) : null}
                      </span>
                    </div>
                  }
                />
              ))}
            </SidebarGroup>
          ) : null}

          {activeTickets.length > 0 ? (
            <SidebarGroup
              label={`执行中 (${activeTickets.length})`}
              open={!closedGroups['active']}
              onToggle={() => toggleGroup('active')}
            >
              {activeTickets.map((ticket) => (
                <SidebarRow
                  key={ticket.id}
                  active={selectedTicketId === ticket.id}
                  onClick={() => handleSelectTicket(ticket)}
                  onContextMenu={(e) => openMenuForTicket(e, ticket)}
                  label={
                    <div className="router-row-label">
                      <span className="router-row-title">{ticket.title}</span>
                      <span className="router-row-meta">
                        <span className={`router-stage-pill is-${ticket.stage}`}>
                          {stageLabel(ticket.stage)}
                        </span>
                        <span>{ticket.executorId}</span>
                      </span>
                    </div>
                  }
                />
              ))}
            </SidebarGroup>
          ) : null}

          {closedTickets.length > 0 ? (
            <SidebarGroup
              label={`已闭环 (${closedTickets.length})`}
              open={!closedGroups['closed']}
              onToggle={() => toggleGroup('closed')}
            >
              {closedTickets.map((ticket) => (
                <SidebarRow
                  key={ticket.id}
                  active={selectedTicketId === ticket.id}
                  onClick={() => handleSelectTicket(ticket)}
                  onContextMenu={(e) => openMenuForTicket(e, ticket)}
                  label={
                    <div className="router-row-label">
                      <span className="router-row-title">{ticket.title}</span>
                      <span className="router-row-meta">
                        <span className={`router-stage-pill is-${ticket.stage}`}>
                          {ticket.resolution === 'rejected' ? '已驳回' : '已交付'}
                        </span>
                        <span>{ticket.source}</span>
                      </span>
                    </div>
                  }
                />
              ))}
            </SidebarGroup>
          ) : null}
        </>
      )}

      {menu ? (
        <ContextMenu
          state={menu}
          container={containerRef.current}
          onClose={() => setMenu(null)}
        />
      ) : null}
    </SidebarFrame>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 主工作区：Plan Review & Result Review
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
    selectedTicket,
    activeTab,
    executors,
    busyAction,
    error,
    notice,
    controller,
  } = useRouterStore()
  const shell = useOptionalShell()
  const { select } = useWorkspace()

  const [refQuery, setRefQuery] = useState('')
  const [showRefPanel, setShowRefPanel] = useState(false)
  const [manualRefTitle, setManualRefTitle] = useState('')
  const [manualRefContent, setManualRefContent] = useState('')
  const [planEditMode, setPlanEditMode] = useState(false)
  const [planExtraNote, setPlanExtraNote] = useState('')
  const [resultEditMode, setResultEditMode] = useState(false)
  const [resultGlobalNote, setResultGlobalNote] = useState('')
  const [rejectReason, setRejectReason] = useState('')
  const [showRejectInput, setShowRejectInput] = useState(false)
  const [copiedMsg, setCopiedMsg] = useState<string | null>(null)
  const [manualOutputDraft, setManualOutputDraft] = useState('')
  const [manualDiffDraft, setManualDiffDraft] = useState('')

  useEffect(() => {
    if (!selectedTicket) return
    setRefQuery('')
    setPlanEditMode(false)
    setResultEditMode(false)
    setShowRejectInput(false)
    setRejectReason('')
    setManualOutputDraft(selectedTicket.output)
    setManualDiffDraft(selectedTicket.diff)
  }, [selectedTicket?.id])

  const handleCopy = (label: string, text: string) => {
    void copyText(text)
      .then(() => {
        setCopiedMsg(label)
        setTimeout(() => setCopiedMsg(null), 1600)
      })
      .catch(() => {
        controller.setNotice('浏览器剪贴板权限受限，请手动复制')
      })
  }

  if (!selectedTicket) {
    return (
      <div className="router-module router-workspace is-empty">
        <div className="router-empty-hero">
          <h2>Router 人机协同把关与派发台</h2>
          <p>
            仅需提交 <strong>title</strong> 与 <strong>brief</strong> 创建工单，完成 Plan
            事前把关后派发执行，并对产出报告与 Diff 进行行内批注与返工闭环。
          </p>
          <div className="router-empty-actions">
            <button
              type="button"
              className="router-btn is-primary"
              onClick={onOpenCreateDialog}
            >
              + 新建工单
            </button>
            <button type="button" className="router-btn" onClick={onOpenRulesDialog}>
              ⚙ 路由规则
            </button>
          </div>
        </div>
      </div>
    )
  }

  const planAnnotations = filterAnnotationsByTarget(selectedTicket.annotations, 'plan')
  const resultAnnotations = filterAnnotationsByTarget(selectedTicket.annotations, 'result')
  const dispatchInstruction = buildDispatchInstruction(selectedTicket)

  const handleAddAnnotation = (
    target: RouterAnnotationTarget,
    payload: {
      type: RouterAnnotationType
      quote: string
      comment?: string
      lineStart: number
      lineEnd: number
    },
  ) => {
    controller.addAnnotation({
      ticketId: selectedTicket.id,
      target,
      ...payload,
    })
  }

  return (
    <div className="router-module router-workspace">
      {/* 顶部工单信息栏 */}
      <header className="router-detail-header">
        <div className="router-detail-title-wrap">
          <div className="router-detail-badges">
            <span className={`router-stage-pill is-${selectedTicket.stage}`}>
              {stageLabel(selectedTicket.stage)}
            </span>
            {selectedTicket.resolution ? (
              <span className="router-tag-chip">
                {selectedTicket.resolution === 'delivered' ? '已交付' : '已驳回'}
              </span>
            ) : null}
            <span className="router-source-chip">{selectedTicket.source}</span>
            {selectedTicket.tags.map((tag) => (
              <span key={tag} className="router-tag-chip">
                {tag}
              </span>
            ))}
          </div>
          <h1 className="router-detail-title">{selectedTicket.title}</h1>
          {selectedTicket.brief ? (
            <p className="router-detail-brief">{selectedTicket.brief}</p>
          ) : null}
        </div>

        <div className="router-detail-header-actions">
          <div className="router-tabs">
            <button
              type="button"
              className={`router-tab-btn ${activeTab === 'plan' ? 'is-active' : ''}`}
              onClick={() => controller.setActiveTab('plan')}
            >
              Plan Review
              {planAnnotations.length > 0 ? ` (${planAnnotations.length})` : ''}
            </button>
            <button
              type="button"
              className={`router-tab-btn ${activeTab === 'result' ? 'is-active' : ''}`}
              onClick={() => controller.setActiveTab('result')}
            >
              Result Review
              {resultAnnotations.length > 0 ? ` (${resultAnnotations.length})` : ''}
            </button>
          </div>

          <button
            type="button"
            className="router-btn is-danger"
            onClick={() => {
              void controller.deleteTicket(selectedTicket.id).then((ok) => {
                if (ok && shell) select(null)
              })
            }}
          >
            删除
          </button>
        </div>
      </header>

      {error ? (
        <div className="router-banner is-error">
          <span>{error}</span>
          <button type="button" onClick={() => controller.clearError()}>
            ✕
          </button>
        </div>
      ) : null}
      {notice ? (
        <div className="router-banner is-notice">
          <span>{notice}</span>
          <button type="button" onClick={() => controller.setNotice(null)}>
            ✕
          </button>
        </div>
      ) : null}

      {/* 主体内容区 */}
      <div className="router-detail-body">
        {activeTab === 'plan' ? (
          <div className="router-pane">
            {/* 可选参考资料栏（默认折叠，按需展开） */}
            <section className="router-card">
              <div className="router-card-head">
                <h3>参考资料（可选，{selectedTicket.references.length}）</h3>
                <button
                  type="button"
                  className="router-mini-btn"
                  onClick={() => setShowRefPanel((v) => !v)}
                >
                  {showRefPanel ? '收起' : '补充参考资料'}
                </button>
              </div>

              {showRefPanel ? (
                <div className="router-ref-panel">
                  {host.contextProvider ? (
                    <div className="router-search-row">
                      <input
                        type="text"
                        className="router-input"
                        placeholder="输入关键词按需检索参考上下文…"
                        value={refQuery}
                        onChange={(e) => setRefQuery(e.target.value)}
                      />
                      <button
                        type="button"
                        className="router-btn"
                        disabled={busyAction === 'search'}
                        onClick={() =>
                          void controller.searchReferences(selectedTicket.id, refQuery)
                        }
                      >
                        {busyAction === 'search' ? '检索中…' : '检索补充'}
                      </button>
                    </div>
                  ) : null}

                  <div className="router-manual-ref-form">
                    <input
                      type="text"
                      className="router-input"
                      placeholder="参考标题（手动添加）"
                      value={manualRefTitle}
                      onChange={(e) => setManualRefTitle(e.target.value)}
                    />
                    <textarea
                      className="router-textarea"
                      rows={2}
                      placeholder="粘贴参考规范、日志或背景说明…"
                      value={manualRefContent}
                      onChange={(e) => setManualRefContent(e.target.value)}
                    />
                    <button
                      type="button"
                      className="router-btn"
                      onClick={() => {
                        controller.addManualReference(selectedTicket.id, {
                          title: manualRefTitle,
                          content: manualRefContent,
                        })
                        setManualRefTitle('')
                        setManualRefContent('')
                      }}
                    >
                      + 添加到 Plan
                    </button>
                  </div>

                  {selectedTicket.references.length > 0 ? (
                    <div className="router-ref-list">
                      {selectedTicket.references.map((ref) => (
                        <label key={ref.id} className="router-ref-item">
                          <input
                            type="checkbox"
                            checked={ref.selected !== false}
                            onChange={() =>
                              controller.toggleReferenceSelection(selectedTicket.id, ref.id)
                            }
                          />
                          <div>
                            <strong>{ref.title}</strong>
                            {ref.source ? (
                              <span className="router-muted"> ({ref.source})</span>
                            ) : null}
                            <p className="router-ref-excerpt">{ref.content.slice(0, 140)}</p>
                          </div>
                        </label>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>

            {/* Plan Plannotator 审阅区 */}
            <section className="router-card">
              <div className="router-card-head">
                <h3>执行方案 Plan（鼠标框选可划线 Redline 或批注）</h3>
                <div className="router-card-tools">
                  <button
                    type="button"
                    className="router-mini-btn"
                    onClick={() => setPlanEditMode((v) => !v)}
                  >
                    {planEditMode ? '返回审阅视图' : '源码编辑'}
                  </button>
                  <button
                    type="button"
                    className="router-mini-btn"
                    onClick={() => handleCopy('plan', dispatchInstruction)}
                  >
                    {copiedMsg === 'plan' ? '已复制指令 ✓' : '复制执行指令'}
                  </button>
                </div>
              </div>

              {planEditMode ? (
                <textarea
                  className="router-textarea is-code"
                  rows={14}
                  value={selectedTicket.planMarkdown}
                  onChange={(e) =>
                    controller.updatePlanMarkdown(selectedTicket.id, e.target.value)
                  }
                />
              ) : (
                <RouterMarkdownCanvas
                  target="plan"
                  markdown={selectedTicket.planMarkdown}
                  annotations={planAnnotations}
                  onAddAnnotation={(payload) => handleAddAnnotation('plan', payload)}
                />
              )}

              {planAnnotations.length > 0 ? (
                <RouterAnnotationTray
                  title="Plan 待修订批注"
                  annotations={planAnnotations}
                  globalNote={planExtraNote}
                  onGlobalNoteChange={setPlanExtraNote}
                  onRemove={(id) => controller.removeAnnotation(selectedTicket.id, id)}
                  onClearAll={() => controller.clearAnnotationsForTarget(selectedTicket.id, 'plan')}
                  actionLabel="按批注修订 Plan"
                  onSubmitRevise={() => {
                    if (controller.revisePlanWithAnnotations(selectedTicket.id, planExtraNote)) {
                      setPlanExtraNote('')
                    }
                  }}
                />
              ) : null}
            </section>

            {/* 路由选择与派发栏 */}
            <section className="router-card router-dispatch-bar">
              <div className="router-executor-select">
                <label>
                  <span>路由执行器</span>
                  <select
                    className="router-select"
                    value={selectedTicket.executorId}
                    onChange={(e) =>
                      controller.updateExecutor(selectedTicket.id, e.target.value)
                    }
                  >
                    {executors.map((ex) => (
                      <option key={ex.id} value={ex.id}>
                        {ex.label} ({ex.id})
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="router-dispatch-actions">
                <button
                  type="button"
                  className="router-btn is-primary"
                  disabled={busyAction === 'dispatch' || selectedTicket.stage === 'closed'}
                  onClick={() => void controller.approveAndDispatch(selectedTicket.id)}
                >
                  {busyAction === 'dispatch'
                    ? '执行中…'
                    : host.executor
                      ? 'Approve & Dispatch（批准并派发）'
                      : 'Approve & Start（标记进入执行）'}
                </button>
              </div>
            </section>
          </div>
        ) : (
          <div className="router-pane">
            {/* 独立模式或暂无产出时的录入面板 */}
            {!selectedTicket.output && !selectedTicket.diff ? (
              <section className="router-card">
                <div className="router-card-head">
                  <h3>录入执行产出</h3>
                  <button
                    type="button"
                    className="router-mini-btn"
                    onClick={() => handleCopy('inst', dispatchInstruction)}
                  >
                    {copiedMsg === 'inst' ? '已复制 ✓' : '复制执行指令'}
                  </button>
                </div>
                <div className="router-manual-ref-form">
                  <textarea
                    className="router-textarea"
                    rows={6}
                    placeholder="粘贴执行结果报告（Markdown）…"
                    value={manualOutputDraft}
                    onChange={(e) => setManualOutputDraft(e.target.value)}
                  />
                  <textarea
                    className="router-textarea is-code"
                    rows={5}
                    placeholder="（可选）粘贴 Unified Diff…"
                    value={manualDiffDraft}
                    onChange={(e) => setManualDiffDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    className="router-btn is-primary"
                    disabled={!manualOutputDraft.trim() && !manualDiffDraft.trim()}
                    onClick={() =>
                      controller.submitManualResult(selectedTicket.id, {
                        output: manualOutputDraft,
                        diff: manualDiffDraft,
                      })
                    }
                  >
                    提交产出进入 Result Review
                  </button>
                </div>
              </section>
            ) : (
              <>
                <section className="router-card">
                  <div className="router-card-head">
                    <h3>
                      产出报告 Output
                      {selectedTicket.revisionCount > 0
                        ? ` · 第 ${selectedTicket.revisionCount} 轮修订`
                        : ''}
                    </h3>
                    <button
                      type="button"
                      className="router-mini-btn"
                      onClick={() => setResultEditMode((v) => !v)}
                    >
                      {resultEditMode ? '返回审阅视图' : '编辑产出/Diff'}
                    </button>
                  </div>

                  {resultEditMode ? (
                    <div className="router-manual-ref-form">
                      <textarea
                        className="router-textarea"
                        rows={8}
                        value={selectedTicket.output}
                        onChange={(e) =>
                          controller.updateResultDraft(selectedTicket.id, {
                            output: e.target.value,
                          })
                        }
                      />
                      <textarea
                        className="router-textarea is-code"
                        rows={6}
                        placeholder="Unified Diff…"
                        value={selectedTicket.diff}
                        onChange={(e) =>
                          controller.updateResultDraft(selectedTicket.id, {
                            diff: e.target.value,
                          })
                        }
                      />
                    </div>
                  ) : (
                    <>
                      {selectedTicket.output ? (
                        <RouterMarkdownCanvas
                          target="output"
                          markdown={selectedTicket.output}
                          annotations={filterAnnotationsByTarget(
                            selectedTicket.annotations,
                            'output',
                          )}
                          onAddAnnotation={(payload) => handleAddAnnotation('output', payload)}
                        />
                      ) : null}

                      {selectedTicket.diff ? (
                        <div className="router-diff-section">
                          <h4>变更 Diff</h4>
                          <RouterDiffCanvas
                            diff={selectedTicket.diff}
                            annotations={filterAnnotationsByTarget(
                              selectedTicket.annotations,
                              'diff',
                            )}
                            onAddAnnotation={(payload) => handleAddAnnotation('diff', payload)}
                          />
                        </div>
                      ) : null}
                    </>
                  )}
                </section>

                <RouterAnnotationTray
                  title="Result / Diff 返工批注"
                  annotations={resultAnnotations}
                  globalNote={resultGlobalNote}
                  onGlobalNoteChange={setResultGlobalNote}
                  onRemove={(id) => controller.removeAnnotation(selectedTicket.id, id)}
                  onClearAll={() =>
                    controller.clearAnnotationsForTarget(selectedTicket.id, 'result')
                  }
                  actionLabel={
                    busyAction === 'revise'
                      ? '返工执行中…'
                      : host.executor
                        ? `Send Feedback & Revise (${resultAnnotations.length})`
                        : `生成并复制返工指令 (${resultAnnotations.length})`
                  }
                  busy={busyAction === 'revise'}
                  onSubmitRevise={() => {
                    if (resultAnnotations.length === 0 && !resultGlobalNote.trim()) return
                    void controller
                      .sendResultFeedbackAndRevise(selectedTicket.id, resultGlobalNote)
                      .then(({ ok, prompt }) => {
                        if (ok) {
                          setResultGlobalNote('')
                          if (!host.executor && prompt) {
                            handleCopy('revise', prompt)
                          }
                        }
                      })
                  }}
                />

                {/* 最终验收决策栏 */}
                {selectedTicket.stage !== 'closed' ? (
                  <section className="router-card router-decision-bar">
                    {showRejectInput ? (
                      <div className="router-reject-box">
                        <input
                          type="text"
                          className="router-input"
                          placeholder="填写驳回或关闭原因…"
                          value={rejectReason}
                          onChange={(e) => setRejectReason(e.target.value)}
                        />
                        <button
                          type="button"
                          className="router-btn is-danger"
                          onClick={() =>
                            void controller.closeTicket(
                              selectedTicket.id,
                              'rejected',
                              rejectReason,
                            )
                          }
                        >
                          确认驳回关闭
                        </button>
                        <button
                          type="button"
                          className="router-btn"
                          onClick={() => setShowRejectInput(false)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <div className="router-decision-actions">
                        <button
                          type="button"
                          className="router-btn is-danger"
                          onClick={() => setShowRejectInput(true)}
                        >
                          Reject & Close
                        </button>
                        <button
                          type="button"
                          className="router-btn is-primary"
                          disabled={busyAction === 'close'}
                          onClick={() =>
                            void controller.closeTicket(selectedTicket.id, 'delivered')
                          }
                        >
                          Approve & Deliver（验收交付）
                        </button>
                      </div>
                    )}
                  </section>
                ) : (
                  <section className="router-card">
                    <p className="router-closed-summary">
                      工单已闭环：
                      <strong>
                        {selectedTicket.resolution === 'delivered' ? '已验收交付' : '已驳回关闭'}
                      </strong>
                      {selectedTicket.resolutionReason
                        ? ` — ${selectedTicket.resolutionReason}`
                        : ''}
                    </p>
                  </section>
                )}
              </>
            )}
          </div>
        )}

        {/* 生命周期时间线（默认折叠以简化主视图） */}
        {selectedTicket.timeline.length > 0 ? (
          <details className="router-timeline-details">
            <summary>
              流转记录 ({selectedTicket.timeline.length}) · 最近：
              {selectedTicket.timeline[selectedTicket.timeline.length - 1]?.summary}
            </summary>
            <ul className="router-timeline-list">
              {selectedTicket.timeline.map((evt) => (
                <li key={evt.id}>
                  <span className="router-muted">{evt.at.slice(11, 19)}</span>
                  <span className="router-tag-chip">{stageLabel(evt.stage)}</span>
                  <span>{evt.summary}</span>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 对话框：极简建单（仅 title + brief 必填）与路由规则配置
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
  const { rules, executors, controller } = useRouterStore()
  const [title, setTitle] = useState('')
  const [brief, setBrief] = useState('')
  const [tagsText, setTagsText] = useState('')
  const [draftRules, setDraftRules] = useState<RouterPresetRule[]>(rules)

  useEffect(() => {
    if (rulesOpen) setDraftRules(rules)
  }, [rulesOpen, rules])

  const handleCreate = async () => {
    if (!title.trim()) return
    const tags = tagsText
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    await controller.submit({
      title: title.trim(),
      brief: brief.trim(),
      tags,
      source: 'manual',
    })
    setTitle('')
    setBrief('')
    setTagsText('')
    onCloseCreate()
  }

  return (
    <div className="router-module">
      <Dialog open={createOpen} title="新建工单" onClose={onCloseCreate}>
        <div className="router-dialog-form">
          <label className="router-field">
            <span>任务标题 (title) *</span>
            <input
              type="text"
              className="router-input"
              placeholder="例如：修复网关超时重连逻辑"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label className="router-field">
            <span>任务说明 / 现场信息 (brief) *</span>
            <textarea
              className="router-textarea"
              rows={5}
              placeholder="描述目标、背景、报错日志或约束要求…"
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
            />
          </label>
          <label className="router-field">
            <span>标签（可选，逗号分隔）</span>
            <input
              type="text"
              className="router-input"
              placeholder="例如：gateway, bugfix"
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
            />
          </label>
          <div className="router-dialog-actions">
            <button type="button" className="router-btn" onClick={onCloseCreate}>
              取消
            </button>
            <button
              type="button"
              className="router-btn is-primary"
              disabled={!title.trim()}
              onClick={() => void handleCreate()}
            >
              创建工单
            </button>
          </div>
        </div>
      </Dialog>

      <Dialog open={rulesOpen} title="路由匹配规则" onClose={onCloseRules}>
        <div className="router-dialog-form">
          {draftRules.map((rule, idx) => (
            <div key={rule.id} className="router-rule-card">
              <div className="router-rule-row">
                <input
                  type="text"
                  className="router-input"
                  value={rule.name}
                  onChange={(e) =>
                    setDraftRules((prev) =>
                      prev.map((r, i) => (i === idx ? { ...r, name: e.target.value } : r)),
                    )
                  }
                />
                <select
                  className="router-select"
                  value={rule.executorId}
                  onChange={(e) =>
                    setDraftRules((prev) =>
                      prev.map((r, i) => (i === idx ? { ...r, executorId: e.target.value } : r)),
                    )
                  }
                >
                  {executors.map((ex) => (
                    <option key={ex.id} value={ex.id}>
                      {ex.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="router-btn is-danger"
                  onClick={() =>
                    setDraftRules((prev) => prev.filter((_, i) => i !== idx))
                  }
                >
                  删除
                </button>
              </div>
              <input
                type="text"
                className="router-input"
                placeholder="匹配关键词（逗号分隔）"
                value={rule.matchKeywords.join(', ')}
                onChange={(e) =>
                  setDraftRules((prev) =>
                    prev.map((r, i) =>
                      i === idx
                        ? {
                            ...r,
                            matchKeywords: e.target.value
                              .split(/[,，]+/)
                              .map((s) => s.trim())
                              .filter(Boolean),
                          }
                        : r,
                    ),
                  )
                }
              />
            </div>
          ))}

          <div className="router-dialog-actions">
            <button
              type="button"
              className="router-btn"
              onClick={() =>
                setDraftRules((prev) => [
                  ...prev,
                  {
                    id: `rule_${Date.now()}`,
                    name: '新路由规则',
                    description: '',
                    matchKeywords: [],
                    executorId: executors[0]?.id ?? 'default',
                    defaultOptions: {},
                  },
                ])
              }
            >
              + 新增规则
            </button>
            <button
              type="button"
              className="router-btn is-primary"
              onClick={() => {
                void controller.savePresetRules(draftRules)
                onCloseRules()
              }}
            >
              保存规则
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
      {selectedTicket ? ` · [${stageLabel(selectedTicket.stage)}] ${selectedTicket.title}` : ''}
    </span>
  )
}

// ---------------------------------------------------------------------------
// 模块工厂：createRouterModule
// ---------------------------------------------------------------------------

export function createRouterModule(
  options: RouterModuleOptions = {},
): WorkspaceModule & { commands: RouterCommands; controller: RouterController; entityProvider: EntityProvider } {
  const apiBaseUrl = options.apiBaseUrl ?? '/api/router-web'
  const storageKey = options.storageKey ?? 'ursi.router-web'
  const host: RouterModuleHost = options.host ?? {}
  const executors = options.executors ?? DEFAULT_EXECUTORS
  const controller = createRouterController(apiBaseUrl, storageKey, host, executors)
  const base = apiBaseUrl.replace(/\/+$/, '')

  async function entityFetch<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data?.error?.message ?? `Router 请求失败 (${res.status})`)
    return data as T
  }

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
    submit: (input) => controller.submit(input),
    entitySubmit: async (input) => {
      const receipt = await entityFetch<{
        entity: `entity://${string}/${'object' | 'item'}/${string}/${string}`
        entityType: 'object'
        data: { ticketId: string }
      }>('/api/entity/submit', {
        method: 'POST',
        body: JSON.stringify(input),
      })
      void controller.refreshOverview()
      return receipt
    },
    saveRelation: async (relation) => {
      await entityFetch('/api/entity/relations', {
        method: 'POST',
        body: JSON.stringify(relation),
      })
    },
    openTicket: ({ ticketId }) => {
      controller.selectTicket(ticketId)
    },
  }

  const entityProvider: EntityProvider = {
    meta: () => entityFetch('/api/entity/meta'),
    listObjects: (filter) => {
      const qs = new URLSearchParams()
      if (filter?.status) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status]
        for (const s of statuses) qs.append('status', s)
      }
      if (filter?.query) qs.set('query', filter.query)
      if (filter?.limit !== undefined) qs.set('limit', String(filter.limit))
      const q = qs.toString()
      return entityFetch(`/api/entity/objects${q ? `?${q}` : ''}`)
    },
    resolve: (uris) =>
      entityFetch('/api/entity/resolve', { method: 'POST', body: JSON.stringify({ uris }) }),
  }

  const actions: WorkspaceAction[] = [
    {
      id: 'router.approve-dispatch',
      label: 'Approve & Dispatch (批准 Plan 并派发执行)',
      appliesTo: (sel) => sel?.kind === ROUTER_TICKET_KIND,
      disabledReason: (sel) => {
        const ticket = controller.getState().tickets.find((t) => t.id === sel?.id)
        if (!ticket) return '未找到当前工单'
        if (!ticket.planMarkdown.trim()) return 'Plan 内容为空'
        if (ticket.stage === 'closed') return '工单已闭环'
        return null
      },
      run: async (sel) => {
        if (!sel) return
        await controller.approveAndDispatch(sel.id)
      },
    },
    {
      id: 'router.approve-deliver',
      label: 'Approve & Deliver (验收交付并闭环)',
      appliesTo: (sel) => sel?.kind === ROUTER_TICKET_KIND,
      disabledReason: (sel) => {
        const ticket = controller.getState().tickets.find((t) => t.id === sel?.id)
        if (!ticket) return '未找到当前工单'
        if (ticket.stage !== 'result_review') {
          return '仅处于待审产出 (result_review) 阶段的工单可验收交付'
        }
        return null
      },
      run: async (sel) => {
        if (!sel) return
        await controller.closeTicket(sel.id, 'delivered')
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
    entityProvider,
  }
}
