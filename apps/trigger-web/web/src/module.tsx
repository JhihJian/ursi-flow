import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { copyText } from '@ursi/clipboard'
import { DirCompleter, type CompletionDevice } from '@ursi/directory-picker'
import { ContextMenu, Dialog, SidebarGroup, SidebarRow, type MenuState } from '@ursi/sidebar'
import type { ModuleSidebarProps, WorkspaceAction, WorkspaceModule } from '@ursi/workspace-shell'
import { SidebarFrame, useWorkspace } from '@ursi/workspace-shell'
import { version } from '../package.json'
import {
  formatTriggerItemForTodoLog,
  parseWebhookJsonPayload,
  PRIORITY_LABELS,
  SOURCE_KIND_LABELS,
  SOURCE_KIND_SHORT,
} from './adapters'
import {
  createTriggerController,
  TriggerProvider,
  useTriggerStore,
  type TriggerController,
  type TriggerStatusFilter,
} from './store'
import type {
  TriggerCommands,
  TriggerItemStatus,
  TriggerModuleHost,
  TriggerPriority,
  TriggerSourceKind,
  TriggerWorkItem,
} from './types'

export type {
  TriggerCommands,
  TriggerItemStatus,
  TriggerModuleHost,
  TriggerPriority,
  TriggerSourceAdapter,
  TriggerSourceKind,
  TriggerWorkItem,
} from './types'

export {
  formatTriggerItemForTodoLog,
  parseWebhookJsonPayload,
  SOURCE_KIND_LABELS,
  SOURCE_KIND_SHORT,
} from './adapters'

/** 本模块发布到工作区外壳的全局唯一选中类型 */
export const TRIGGER_ITEM_KIND = 'trigger.item'

export interface TriggerModuleOptions {
  storageKey?: string
  host?: TriggerModuleHost
}

const STATUS_BADGE_TEXT: Record<TriggerItemStatus, string> = {
  pending: '待处理',
  queued_todo: '已入Todo',
  routed: '已转Router',
  ignored: '已忽略',
}

const PRIORITY_SHORT: Record<TriggerPriority, string> = {
  high: 'P0',
  medium: 'P1',
  low: 'P2',
}

// ---------------------------------------------------------------------------
// 侧边栏：按外部平台适配器分组 + 状态筛选 + 多选批量入 Todo + Sync 拉取
// ---------------------------------------------------------------------------

export function TriggerSidebar({
  collapsed,
  collapse,
  expand,
  host,
  onOpenIngestDialog,
  onOpenAdaptersDialog,
}: ModuleSidebarProps & {
  host: TriggerModuleHost
  onOpenIngestDialog: () => void
  onOpenAdaptersDialog: () => void
}) {
  const {
    items,
    selectedId,
    checkedIds,
    statusFilter,
    kindFilter,
    searchQuery,
    busyAction,
    controller,
  } = useTriggerStore()
  const { selection, select } = useWorkspace()
  const containerRef = useRef<HTMLDivElement>(null)
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>({})
  const [menu, setMenu] = useState<MenuState | null>(null)

  const pendingCount = useMemo(
    () => items.filter((x) => x.status === 'pending').length,
    [items],
  )
  const queuedCount = useMemo(
    () => items.filter((x) => x.status === 'queued_todo' || x.status === 'routed').length,
    [items],
  )

  const filteredItems = useMemo(
    () => controller.getFilteredItems(),
    [controller, items, statusFilter, kindFilter, searchQuery],
  )

  // 同步当前选中项到工作区外壳 context
  const selectedItem = useMemo(
    () => items.find((x) => x.id === selectedId) ?? null,
    [items, selectedId],
  )

  useEffect(() => {
    if (selectedItem) {
      select({
        kind: TRIGGER_ITEM_KIND,
        id: selectedItem.id,
        label: `[${selectedItem.externalId}] ${selectedItem.title}`,
      })
    } else if (selection?.kind === TRIGGER_ITEM_KIND) {
      select(null)
    }
  }, [selectedItem, selection?.kind, select])

  const handleSelectItem = useCallback(
    (item: TriggerWorkItem) => {
      controller.selectItem(item.id)
      select({
        kind: TRIGGER_ITEM_KIND,
        id: item.id,
        label: `[${item.externalId}] ${item.title}`,
      })
    },
    [controller, select],
  )

  const groupedByKind = useMemo(() => {
    const order: TriggerSourceKind[] = ['alert', 'github', 'feishu', 'webhook']
    return order
      .map((kind) => ({
        kind,
        label: SOURCE_KIND_LABELS[kind],
        shortLabel: SOURCE_KIND_SHORT[kind],
        entries: filteredItems.filter((x) => x.sourceKind === kind),
      }))
      .filter((g) => g.entries.length > 0)
  }, [filteredItems])

  const openMenuAt = useCallback((e: React.MouseEvent, next: Omit<MenuState, 'x' | 'y'>) => {
    e.preventDefault()
    const container = containerRef.current
    if (!container) return
    const rect = container.getBoundingClientRect()
    setMenu({
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
      ...next,
    })
  }, [])

  const handleItemContextMenu = useCallback(
    (e: React.MouseEvent, item: TriggerWorkItem) => {
      openMenuAt(e, {
        items: [
          {
            label: '加入 Todo 跟踪',
            disabled: !host.enqueueTodoTask || Boolean(busyAction),
            reason: !host.enqueueTodoTask ? '未注入 Todo 模块能力' : undefined,
            onSelect: () => {
              void controller.enqueueItemToTodo(item.id).catch(() => undefined)
            },
          },
          {
            label: '加入 Todo 并立即转交 Router',
            disabled: !host.enqueueTodoTask || !host.routeTrigger || Boolean(busyAction),
            reason:
              !host.enqueueTodoTask || !host.routeTrigger
                ? '需同时注入 Todo 与 Router 模块能力'
                : undefined,
            onSelect: () => {
              void controller.enqueueAndRouteItem(item.id).catch(() => undefined)
            },
          },
          {
            label: '仅转交 Router',
            disabled: !host.routeTrigger || Boolean(busyAction),
            reason: !host.routeTrigger ? '未注入 Router 模块能力' : undefined,
            onSelect: () => {
              void controller.routeItemToRouter(item.id).catch(() => undefined)
            },
          },
          { type: 'separator' },
          {
            label: '复制外部单号与原始载荷',
            onSelect: () => {
              void copyText(`[${item.externalId}] ${item.title}\n\n${item.rawBody}`)
            },
          },
          {
            label: item.status === 'ignored' ? '恢复为待处理 (Pending)' : '忽略此单 (Ignore)',
            danger: item.status !== 'ignored',
            onSelect: () => {
              controller.setItemStatus(
                item.id,
                item.status === 'ignored' ? 'pending' : 'ignored',
              )
            },
          },
        ],
      })
    },
    [busyAction, controller, host.enqueueTodoTask, host.routeTrigger, openMenuAt],
  )

  const toggleGroup = useCallback((key: string) => {
    setClosedGroups((prev) => ({ ...prev, [key]: !prev[key] }))
  }, [])

  return (
    <div className="trigger-module trigger-sidebar" ref={containerRef}>
      <SidebarFrame
        title="Triggers"
        collapsed={collapsed}
        collapse={collapse}
        expand={expand}
        items={[
          { label: '待处理', value: String(pendingCount) },
          { label: '已入列', value: String(queuedCount) },
        ]}
      >
        <div className="trigger-sidebar-inner">
          <div className="trigger-sidebar-toolbar">
            <input
              type="search"
              className="trigger-sidebar-search"
              placeholder="搜单号、标题、设备或标签…"
              aria-label="搜索外部工单"
              value={searchQuery}
              onChange={(e) => controller.setSearchQuery(e.target.value)}
            />
            <button
              type="button"
              className="trigger-icon-btn"
              title="从已启用平台适配器同步拉取工单 (Sync)"
              onClick={() => controller.syncAdapters()}
            >
              ↻
            </button>
            <button
              type="button"
              className="trigger-icon-btn"
              title="手工录入或导入 Webhook JSON 工单"
              onClick={onOpenIngestDialog}
            >
              +
            </button>
            <button
              type="button"
              className="trigger-icon-btn"
              title="配置外部平台适配器 (Adapters)"
              onClick={onOpenAdaptersDialog}
            >
              ⚙
            </button>
          </div>

          <div className="trigger-filter-bar">
            <div className="trigger-status-switch" role="group" aria-label="工单状态筛选">
              {(
                [
                  ['all', `全部 (${items.length})`],
                  ['pending', `待处理 (${pendingCount})`],
                  ['queued_todo', '已入Todo'],
                  ['ignored', '已忽略'],
                ] as Array<[TriggerStatusFilter, string]>
              ).map(([st, label]) => (
                <button
                  key={st}
                  type="button"
                  className={`trigger-filter-btn${statusFilter === st ? ' is-active' : ''}`}
                  onClick={() => controller.setStatusFilter(st)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="trigger-kind-chips" role="group" aria-label="平台适配器过滤">
              {(
                [
                  ['all', '全部源'],
                  ['github', 'GitHub'],
                  ['feishu', '飞书值班'],
                  ['alert', '设备告警'],
                  ['webhook', 'Webhook'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`trigger-kind-chip${kindFilter === k ? ' is-active' : ''}`}
                  onClick={() => controller.setKindFilter(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {checkedIds.length > 0 ? (
            <div className="trigger-batch-bar">
              <span className="trigger-mono">已选 {checkedIds.length} 单</span>
              <div className="trigger-batch-actions">
                <button
                  type="button"
                  className="trigger-mini-btn is-primary"
                  disabled={!host.enqueueTodoTask || Boolean(busyAction)}
                  title={!host.enqueueTodoTask ? '组合根未接入 Todo 模块' : undefined}
                  onClick={() => void controller.batchEnqueueToTodo(checkedIds).catch(() => undefined)}
                >
                  一键加入 Todo 跟踪
                </button>
                <button
                  type="button"
                  className="trigger-mini-btn"
                  onClick={() => controller.setCheckedIds([])}
                >
                  取消
                </button>
              </div>
            </div>
          ) : null}

          <div className="trigger-sidebar-list">
            {groupedByKind.length === 0 ? (
              <div className="trigger-sidebar-empty">
                当前筛选条件下暂无外部工作单。可点击右上角「↻」从平台适配器同步拉取，或点击「+」手工录入工单。
              </div>
            ) : (
              groupedByKind.map((group) => (
                <SidebarGroup
                  key={group.kind}
                  label={group.label}
                  open={!closedGroups[group.kind]}
                  onToggle={() => toggleGroup(group.kind)}
                  trailing={<span className="trigger-group-count">{group.entries.length}</span>}
                >
                  {group.entries.map((item) => {
                    const isChecked = checkedIds.includes(item.id)
                    return (
                      <SidebarRow
                        key={item.id}
                        active={selectedId === item.id}
                        className={`trigger-item-row is-${item.status}`}
                        label={`${item.externalId} · ${item.title}`}
                        meta={`${PRIORITY_SHORT[item.priority]} · ${item.projectName} · ${item.locationUri}`}
                        title={`${item.externalId}: ${item.title}\n发起源: ${item.requester}\n位置: ${item.locationUri}\n状态: ${STATUS_BADGE_TEXT[item.status]}`}
                        trailing={
                          <span className="trigger-row-trailing">
                            <input
                              type="checkbox"
                              className="trigger-row-check"
                              aria-label={`选择工单 ${item.externalId}`}
                              checked={isChecked}
                              onClick={(e) => e.stopPropagation()}
                              onChange={() => controller.toggleChecked(item.id)}
                            />
                            <span className={`trigger-status-pill is-${item.status}`}>
                              {STATUS_BADGE_TEXT[item.status]}
                            </span>
                          </span>
                        }
                        onClick={() => handleSelectItem(item)}
                        onContextMenu={(e) => handleItemContextMenu(e, item)}
                      />
                    )
                  })}
                </SidebarGroup>
              ))
            )}
          </div>
        </div>
      </SidebarFrame>

      <ContextMenu state={menu} onClose={() => setMenu(null)} container={containerRef.current} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// 主工作区：外部工单原始载荷 + 入列前校准区（含 DirCompleter） + 核心跨模块流转动作栏
// ---------------------------------------------------------------------------

export function TriggerWorkspace({
  host,
  onOpenIngestDialog,
  onOpenAdaptersDialog,
}: {
  host: TriggerModuleHost
  onOpenIngestDialog: () => void
  onOpenAdaptersDialog: () => void
}) {
  const {
    adapters,
    items,
    selectedId,
    busyAction,
    error,
    notice,
    controller,
  } = useTriggerStore()

  const selectedItem = useMemo(
    () => items.find((x) => x.id === selectedId) ?? null,
    [items, selectedId],
  )

  const [newTagInput, setNewTagInput] = useState('')
  const [dirPickerOpen, setDirPickerOpen] = useState(false)
  const [remoteDevices, setRemoteDevices] = useState<CompletionDevice[]>([])

  useEffect(() => {
    let active = true
    if (dirPickerOpen && host.devices) {
      void host
        .devices()
        .then((list) => {
          if (active) setRemoteDevices(list)
        })
        .catch(() => undefined)
    }
    return () => {
      active = false
    }
  }, [dirPickerOpen, host])

  const currentAdapter = useMemo(
    () => adapters.find((a) => a.id === selectedItem?.adapterId) ?? null,
    [adapters, selectedItem?.adapterId],
  )

  const handleAddTag = () => {
    if (!selectedItem) return
    const nextTokens = newTagInput
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean)
    if (nextTokens.length === 0) return
    const merged = Array.from(new Set([...selectedItem.tags, ...nextTokens]))
    controller.updateItemCalibration(selectedItem.id, { tags: merged })
    setNewTagInput('')
  }

  const handleRemoveTag = (tagToRemove: string) => {
    if (!selectedItem) return
    controller.updateItemCalibration(selectedItem.id, {
      tags: selectedItem.tags.filter((t) => t !== tagToRemove),
    })
  }

  const handleEnqueueTodo = async () => {
    if (!selectedItem) return
    await controller.enqueueItemToTodo(selectedItem.id)
  }

  const handleEnqueueAndRoute = async () => {
    if (!selectedItem) return
    await controller.enqueueAndRouteItem(selectedItem.id)
  }

  const handleRouteOnly = async () => {
    if (!selectedItem) return
    await controller.routeItemToRouter(selectedItem.id)
  }

  const handleOpenLinkedTodo = async () => {
    if (!selectedItem?.linkedTodoTaskId || !host.openTodoTask) return
    await host.openTodoTask({ taskId: selectedItem.linkedTodoTaskId })
  }

  return (
    <div className="trigger-module trigger-workspace">
      {error ? (
        <div className="trigger-banner is-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="trigger-mini-btn"
            onClick={() => controller.clearError()}
          >
            关闭
          </button>
        </div>
      ) : null}

      {notice ? (
        <div className="trigger-banner is-notice">
          <span>{notice}</span>
          <button
            type="button"
            className="trigger-mini-btn"
            onClick={() => controller.setNotice(null)}
          >
            知道了
          </button>
        </div>
      ) : null}

      {!selectedItem ? (
        <div className="trigger-empty-stage">
          <div className="trigger-empty-card">
            <h2 className="trigger-serif-title">Source &amp; Trigger · 外部平台工单接入台</h2>
            <p className="trigger-empty-lead">
              汇聚 GitHub Issues/PR、飞书值班群 <code>@ops</code> 报障、边缘设备巡检告警与 Webhook 工单；在入列前完成自由标签、关联项目与位置契约 URI（<code>file://</code> 或 <code>ssh://</code>）校准，一键送入 <strong>Todo</strong> 跟踪或转交 <strong>Router</strong> 富化派发。
            </p>
            <div className="trigger-empty-actions">
              <button
                type="button"
                className="trigger-primary-btn"
                onClick={() => controller.syncAdapters()}
              >
                ↻ 同步拉取平台适配器
              </button>
              <button
                type="button"
                className="trigger-ghost-btn"
                onClick={onOpenIngestDialog}
              >
                + 录入 / 导入外部工单
              </button>
              <button
                type="button"
                className="trigger-ghost-btn"
                onClick={onOpenAdaptersDialog}
              >
                ⚙ 配置平台适配器 ({adapters.filter((a) => a.enabled).length}/{adapters.length})
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="trigger-detail-shell">
          {/* 顶部身份与核心流转动作栏 */}
          <header className="trigger-detail-header">
            <div className="trigger-header-top">
              <div className="trigger-identity-strip">
                <span className="trigger-ext-id">{selectedItem.externalId}</span>
                <span className="trigger-source-chip">
                  {SOURCE_KIND_LABELS[selectedItem.sourceKind]}
                </span>
                <span className={`trigger-status-pill is-${selectedItem.status}`}>
                  {STATUS_BADGE_TEXT[selectedItem.status]}
                </span>
                <span className="trigger-requester">
                  发起源: <code>{selectedItem.requester}</code>
                </span>
              </div>

              <div className="trigger-header-tools">
                <button
                  type="button"
                  className="trigger-ghost-btn"
                  onClick={() => controller.syncAdapters()}
                >
                  ↻ 同步拉取
                </button>
                <button
                  type="button"
                  className="trigger-ghost-btn"
                  onClick={onOpenIngestDialog}
                >
                  + 录入工单
                </button>
                <button
                  type="button"
                  className="trigger-ghost-btn"
                  onClick={onOpenAdaptersDialog}
                >
                  ⚙ 适配器 ({adapters.filter((a) => a.enabled).length})
                </button>
              </div>
            </div>

            <h1 className="trigger-detail-title">{selectedItem.title}</h1>

            {/* 核心跨模块动作栏 */}
            <div className="trigger-action-bar">
              <button
                type="button"
                className="trigger-primary-btn"
                disabled={!host.enqueueTodoTask || Boolean(busyAction)}
                title={
                  !host.enqueueTodoTask
                    ? '组合根未接入 Todo 模块能力 (host.enqueueTodoTask)'
                    : '将该外部工单加入 todo-web 待办列表跟踪'
                }
                onClick={() => void handleEnqueueTodo().catch(() => undefined)}
              >
                {selectedItem.linkedTodoTaskId
                  ? `重新同步至 Todo (#${selectedItem.linkedTodoTaskId})`
                  : '1. 加入 Todo 跟踪'}
              </button>

              <button
                type="button"
                className="trigger-primary-btn is-strong"
                disabled={!host.enqueueTodoTask || !host.routeTrigger || Boolean(busyAction)}
                title={
                  !host.enqueueTodoTask || !host.routeTrigger
                    ? '需组合根同时注入 Todo 与 Router 模块能力'
                    : '先在 todo-web 建档拿 taskId，再立即送入 router-web 进行知识检索丰富与把关'
                }
                onClick={() => void handleEnqueueAndRoute().catch(() => undefined)}
              >
                2. 加入 Todo 并立即转交 Router →
              </button>

              <button
                type="button"
                className="trigger-ghost-btn"
                disabled={!host.routeTrigger || Boolean(busyAction)}
                title={
                  !host.routeTrigger
                    ? '组合根未接入 Router 模块能力 (host.routeTrigger)'
                    : '不经过 Todo，直接将该工单送入 router-web'
                }
                onClick={() => void handleRouteOnly().catch(() => undefined)}
              >
                仅转交 Router
              </button>

              {selectedItem.linkedTodoTaskId && host.openTodoTask ? (
                <button
                  type="button"
                  className="trigger-ghost-btn"
                  onClick={() => void handleOpenLinkedTodo().catch(() => undefined)}
                >
                  在 Todo 中查看 (#{selectedItem.linkedTodoTaskId}) ↗
                </button>
              ) : null}

              <button
                type="button"
                className="trigger-ghost-btn"
                onClick={() =>
                  controller.setItemStatus(
                    selectedItem.id,
                    selectedItem.status === 'ignored' ? 'pending' : 'ignored',
                  )
                }
              >
                {selectedItem.status === 'ignored' ? '恢复为待处理' : '忽略此单 (Ignore)'}
              </button>
            </div>

            {(selectedItem.linkedTodoTaskId || selectedItem.linkedRouterTicketId) ? (
              <div className="trigger-linked-trace">
                <span>下游追踪关联：</span>
                {selectedItem.linkedTodoTaskId ? (
                  <span className="trigger-trace-badge">
                    Todo Task: <code>{selectedItem.linkedTodoTaskId}</code>
                  </span>
                ) : null}
                {selectedItem.linkedRouterTicketId ? (
                  <span className="trigger-trace-badge">
                    Router Ticket: <code>{selectedItem.linkedRouterTicketId}</code>
                  </span>
                ) : null}
              </div>
            ) : null}
          </header>

          {/* 主体双栏：左侧外部平台原始载荷 + 右侧入列前校准区 */}
          <div className="trigger-detail-body">
            {/* 左栏：原始载荷 */}
            <section className="trigger-panel">
              <div className="trigger-panel-head">
                <h2 className="trigger-panel-title">外部工单原始载荷 (Raw Payload)</h2>
                <button
                  type="button"
                  className="trigger-mini-btn"
                  onClick={() => void copyText(selectedItem.rawBody)}
                >
                  复制原文
                </button>
              </div>

              <dl className="trigger-meta-grid">
                <div>
                  <dt>所属适配器</dt>
                  <dd>{currentAdapter?.name ?? selectedItem.adapterId}</dd>
                </div>
                <div>
                  <dt>外部单号</dt>
                  <dd className="trigger-mono">{selectedItem.externalId}</dd>
                </div>
                <div>
                  <dt>发起人 / 告警探针</dt>
                  <dd className="trigger-mono">{selectedItem.requester}</dd>
                </div>
                <div>
                  <dt>接入时间</dt>
                  <dd className="trigger-mono">
                    {new Date(selectedItem.createdAt).toLocaleString('zh-CN', {
                      hour12: false,
                    })}
                  </dd>
                </div>
              </dl>

              <label className="trigger-field-label">
                原始工单正文 / 报错现场上下文
                <textarea
                  className="trigger-textarea trigger-mono"
                  rows={10}
                  value={selectedItem.rawBody}
                  onChange={(e) =>
                    controller.updateItemCalibration(selectedItem.id, {
                      rawBody: e.target.value,
                    })
                  }
                />
              </label>

              <div className="trigger-log-preview">
                <div className="trigger-log-preview-head">
                  <span>写入 Todo 任务 Log 的格式化预览</span>
                  <button
                    type="button"
                    className="trigger-mini-btn"
                    onClick={() => void copyText(formatTriggerItemForTodoLog(selectedItem))}
                  >
                    复制 Markdown
                  </button>
                </div>
                <pre className="trigger-pre">
                  {formatTriggerItemForTodoLog(selectedItem)}
                </pre>
              </div>
            </section>

            {/* 右栏：入列前校准区 */}
            <section className="trigger-panel">
              <div className="trigger-panel-head">
                <h2 className="trigger-panel-title">入列前校准区 (Pre-enqueue Calibration)</h2>
                <span className="trigger-panel-sub">校准后直接作用于 Todo 与 Router</span>
              </div>

              <div className="trigger-form-stack">
                <label className="trigger-field-label">
                  规范化任务标题 (Title)
                  <input
                    type="text"
                    className="trigger-input"
                    aria-label="规范化任务标题"
                    value={selectedItem.title}
                    onChange={(e) =>
                      controller.updateItemCalibration(selectedItem.id, {
                        title: e.target.value,
                      })
                    }
                  />
                </label>

                <div className="trigger-form-row-2">
                  <label className="trigger-field-label">
                    优先级 (Priority)
                    <select
                      className="trigger-select"
                      aria-label="优先级"
                      value={selectedItem.priority}
                      onChange={(e) =>
                        controller.updateItemCalibration(selectedItem.id, {
                          priority: e.target.value as TriggerPriority,
                        })
                      }
                    >
                      <option value="high">{PRIORITY_LABELS.high}</option>
                      <option value="medium">{PRIORITY_LABELS.medium}</option>
                      <option value="low">{PRIORITY_LABELS.low}</option>
                    </select>
                  </label>

                  <label className="trigger-field-label">
                    目标项目名 (Project Name)
                    <input
                      type="text"
                      className="trigger-input trigger-mono"
                      aria-label="目标项目名"
                      placeholder="如 ursi-flow 或 edge-gateway"
                      value={selectedItem.projectName}
                      onChange={(e) =>
                        controller.updateItemCalibration(selectedItem.id, {
                          projectName: e.target.value,
                        })
                      }
                    />
                  </label>
                </div>

                <div className="trigger-field-label">
                  <span>
                    位置契约 URI (<code>file:///abs/path</code> 或 <code>ssh://&lt;device&gt;/abs/path</code>)
                  </span>
                  <div className="trigger-uri-row">
                    <input
                      type="text"
                      className="trigger-input trigger-mono"
                      aria-label="位置契约 URI"
                      placeholder="例如 file:///data/dev/ursi-flow 或 ssh://nm105/etc/dae"
                      value={selectedItem.locationUri}
                      onChange={(e) =>
                        controller.updateItemCalibration(selectedItem.id, {
                          locationUri: e.target.value,
                        })
                      }
                    />
                    {host.listDir ? (
                      <button
                        type="button"
                        className="trigger-ghost-btn"
                        onClick={() => setDirPickerOpen(true)}
                      >
                        浏览设备目录…
                      </button>
                    ) : null}
                  </div>
                  <div className="trigger-uri-presets">
                    <span>常用位置：</span>
                    {[
                      ['本机仓库', 'file:///data/dev/ursi-flow'],
                      ['nm105 网关配置', 'ssh://nm105/etc/dae'],
                      ['nm105 节点日志', 'ssh://nm105/var/log'],
                    ].map(([label, uri]) => (
                      <button
                        key={uri}
                        type="button"
                        className="trigger-preset-chip"
                        onClick={() =>
                          controller.updateItemCalibration(selectedItem.id, {
                            locationUri: uri,
                          })
                        }
                      >
                        {label} (<code>{uri}</code>)
                      </button>
                    ))}
                  </div>
                </div>

                <div className="trigger-field-label">
                  <span>自由标签 (Free-form Tags · 供 Router 与知识库检索匹配)</span>
                  <div className="trigger-tags-box">
                    {selectedItem.tags.map((tag) => (
                      <span key={tag} className="trigger-tag-pill">
                        #{tag}
                        <button
                          type="button"
                          className="trigger-tag-remove"
                          aria-label={`移除标签 ${tag}`}
                          onClick={() => handleRemoveTag(tag)}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="trigger-tag-add-row">
                    <input
                      type="text"
                      className="trigger-input trigger-mono"
                      placeholder="输入自由标签（支持空格或逗号分隔，回车添加），如 nm105 dae netops"
                      value={newTagInput}
                      onChange={(e) => setNewTagInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          handleAddTag()
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="trigger-ghost-btn"
                      onClick={handleAddTag}
                    >
                      + 添加标签
                    </button>
                  </div>
                </div>
              </div>
            </section>
          </div>
        </div>
      )}

      {/* 目录选择器弹窗（组合根注入 host.listDir 时可用） */}
      <Dialog
        open={dirPickerOpen}
        title="选择工单关联的本机或远程 SSH 设备目录"
        onClose={() => setDirPickerOpen(false)}
        width={620}
      >
        <div className="trigger-module trigger-dialog-body">
          <p className="trigger-dialog-desc">
            遵循 <code>@ursi/location</code> 位置契约：支持选择本机目录（<code>file:///...</code>）或已登记的远程 SSH 设备目录（<code>ssh://&lt;device&gt;/...</code>）。
          </p>
          {host.listDir && selectedItem ? (
            <DirCompleter
              variant="dialog"
              initial={selectedItem.locationUri || 'file:///data/dev/ursi-flow'}
              listDir={host.listDir}
              createDir={host.createDir}
              devices={remoteDevices}
              submitLabel="绑定此位置 URI"
              onPick={(uri) => {
                controller.updateItemCalibration(selectedItem.id, { locationUri: uri })
                setDirPickerOpen(false)
              }}
              onCancel={() => setDirPickerOpen(false)}
            />
          ) : null}
        </div>
      </Dialog>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 弹窗组件：1. 手工录入 / Webhook JSON 批量导入；2. 外部平台适配器配置与拉取
// ---------------------------------------------------------------------------

function TriggerDialogs({
  ingestOpen,
  onCloseIngest,
  adaptersOpen,
  onCloseAdapters,
}: {
  ingestOpen: boolean
  onCloseIngest: () => void
  adaptersOpen: boolean
  onCloseAdapters: () => void
}) {
  const { adapters, controller } = useTriggerStore()
  const [ingestMode, setIngestMode] = useState<'form' | 'json'>('form')
  const [extId, setExtId] = useState('')
  const [sourceKind, setSourceKind] = useState<TriggerSourceKind>('feishu')
  const [title, setTitle] = useState('')
  const [requester, setRequester] = useState('feishu:oncall-user')
  const [priority, setPriority] = useState<TriggerPriority>('high')
  const [projectName, setProjectName] = useState('edge-gateway')
  const [locationUri, setLocationUri] = useState('ssh://nm105/etc/dae')
  const [tagsText, setTagsText] = useState('nm105, dae, netops')
  const [rawBody, setRawBody] = useState('')
  const [jsonPayload, setJsonPayload] = useState(
    JSON.stringify(
      [
        {
          externalId: 'WH-901',
          sourceKind: 'webhook',
          title: 'nm105 网关定时配置备份校验异常',
          requester: 'cron-backup-agent',
          priority: 'medium',
          projectName: 'edge-gateway',
          locationUri: 'ssh://nm105/etc/dae',
          tags: ['nm105', 'backup', 'netops'],
          rawBody: '定时巡检脚本检测到 /etc/dae/config.dae 权限非 0600，需修正权限并核对配置。',
        },
      ],
      null,
      2,
    ),
  )
  const [formError, setFormError] = useState<string | null>(null)

  // 新增自定义适配器表单
  const [newAdapterName, setNewAdapterName] = useState('')
  const [newAdapterKind, setNewAdapterKind] = useState<TriggerSourceKind>('webhook')
  const [newAdapterEndpoint, setNewAdapterEndpoint] = useState('')
  const [newAdapterProject, setNewAdapterProject] = useState('ursi-flow')
  const [newAdapterUri, setNewAdapterUri] = useState('file:///data/dev/ursi-flow')
  const [newAdapterTags, setNewAdapterTags] = useState('custom, webhook')

  const handleIngestSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    setFormError(null)
    try {
      if (ingestMode === 'form') {
        if (!title.trim()) {
          setFormError('请填写工单标题')
          return
        }
        controller.ingestExternalItem({
          externalId: extId.trim() || undefined,
          sourceKind,
          title: title.trim(),
          requester: requester.trim() || `${sourceKind}:manual`,
          priority,
          projectName: projectName.trim() || 'ursi-flow',
          locationUri: locationUri.trim() || 'file:///data/dev/ursi-flow',
          tags: tagsText
            .split(/[,，\s]+/)
            .map((t) => t.trim())
            .filter(Boolean),
          rawBody: rawBody.trim() || title.trim(),
        })
      } else {
        const parsedList = parseWebhookJsonPayload(jsonPayload)
        for (const item of parsedList) {
          controller.ingestExternalItem(item)
        }
      }
      setTitle('')
      setRawBody('')
      setExtId('')
      onCloseIngest()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleAddAdapter = (e: React.FormEvent) => {
    e.preventDefault()
    if (!newAdapterName.trim()) return
    controller.addCustomAdapter({
      name: newAdapterName.trim(),
      kind: newAdapterKind,
      endpoint: newAdapterEndpoint.trim() || undefined,
      defaultProjectName: newAdapterProject.trim() || 'ursi-flow',
      defaultLocationUri: newAdapterUri.trim() || 'file:///data/dev/ursi-flow',
      defaultTags: newAdapterTags
        .split(/[,，\s]+/)
        .map((t) => t.trim())
        .filter(Boolean),
    })
    setNewAdapterName('')
    setNewAdapterEndpoint('')
  }

  return (
    <>
      <Dialog
        open={ingestOpen}
        title="录入外部工单 / Webhook JSON 批量导入"
        onClose={onCloseIngest}
        width={600}
      >
        <form className="trigger-module trigger-dialog-body" onSubmit={handleIngestSubmit}>
          <div className="trigger-mode-tabs">
            <button
              type="button"
              className={`trigger-tab-btn${ingestMode === 'form' ? ' is-active' : ''}`}
              onClick={() => setIngestMode('form')}
            >
              单条表单录入
            </button>
            <button
              type="button"
              className={`trigger-tab-btn${ingestMode === 'json' ? ' is-active' : ''}`}
              onClick={() => setIngestMode('json')}
            >
              Webhook JSON 载荷导入
            </button>
          </div>

          {ingestMode === 'form' ? (
            <div className="trigger-form-stack">
              <div className="trigger-form-row-2">
                <label className="trigger-field-label">
                  外部平台类型
                  <select
                    className="trigger-select"
                    value={sourceKind}
                    onChange={(e) => setSourceKind(e.target.value as TriggerSourceKind)}
                  >
                    <option value="github">{SOURCE_KIND_LABELS.github}</option>
                    <option value="feishu">{SOURCE_KIND_LABELS.feishu}</option>
                    <option value="alert">{SOURCE_KIND_LABELS.alert}</option>
                    <option value="webhook">{SOURCE_KIND_LABELS.webhook}</option>
                  </select>
                </label>
                <label className="trigger-field-label">
                  外部单号 (External ID · 可留空自动生成)
                  <input
                    type="text"
                    className="trigger-input trigger-mono"
                    placeholder="如 GH-512 / FEISHU-9001"
                    value={extId}
                    onChange={(e) => setExtId(e.target.value)}
                  />
                </label>
              </div>

              <label className="trigger-field-label">
                工单标题 (Title)
                <input
                  type="text"
                  className="trigger-input"
                  placeholder="简要描述需要处理的告警、故障或研发需求…"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>

              <div className="trigger-form-row-2">
                <label className="trigger-field-label">
                  发起人 / 告警源 (Requester)
                  <input
                    type="text"
                    className="trigger-input trigger-mono"
                    value={requester}
                    onChange={(e) => setRequester(e.target.value)}
                  />
                </label>
                <label className="trigger-field-label">
                  优先级 (Priority)
                  <select
                    className="trigger-select"
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as TriggerPriority)}
                  >
                    <option value="high">{PRIORITY_LABELS.high}</option>
                    <option value="medium">{PRIORITY_LABELS.medium}</option>
                    <option value="low">{PRIORITY_LABELS.low}</option>
                  </select>
                </label>
              </div>

              <div className="trigger-form-row-2">
                <label className="trigger-field-label">
                  关联项目名 (Project Name)
                  <input
                    type="text"
                    className="trigger-input trigger-mono"
                    value={projectName}
                    onChange={(e) => setProjectName(e.target.value)}
                  />
                </label>
                <label className="trigger-field-label">
                  位置契约 URI (file:// 或 ssh://)
                  <input
                    type="text"
                    className="trigger-input trigger-mono"
                    value={locationUri}
                    onChange={(e) => setLocationUri(e.target.value)}
                  />
                </label>
              </div>

              <label className="trigger-field-label">
                自由标签 (逗号或空格分隔)
                <input
                  type="text"
                  className="trigger-input trigger-mono"
                  value={tagsText}
                  onChange={(e) => setTagsText(e.target.value)}
                />
              </label>

              <label className="trigger-field-label">
                原始工单报文 / 群聊上下文 (Raw Body)
                <textarea
                  className="trigger-textarea trigger-mono"
                  rows={5}
                  placeholder="粘贴报错堆栈、Prometheus 告警详情或飞书群报障原文…"
                  value={rawBody}
                  onChange={(e) => setRawBody(e.target.value)}
                />
              </label>
            </div>
          ) : (
            <div className="trigger-form-stack">
              <p className="trigger-dialog-desc">
                支持粘贴单条 JSON 对象或 JSON 数组，字段包含 <code>title</code>、<code>externalId</code>、<code>sourceKind</code>、<code>priority</code>、<code>tags</code>、<code>projectName</code>、<code>locationUri</code>、<code>rawBody</code>。
              </p>
              <textarea
                className="trigger-textarea trigger-mono"
                rows={12}
                value={jsonPayload}
                onChange={(e) => setJsonPayload(e.target.value)}
              />
            </div>
          )}

          {formError ? <div className="trigger-inline-err">{formError}</div> : null}

          <div className="trigger-dialog-foot">
            <button type="button" className="trigger-ghost-btn" onClick={onCloseIngest}>
              取消
            </button>
            <button type="submit" className="trigger-primary-btn">
              接入工单
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={adaptersOpen}
        title="外部平台适配器配置 (Source Adapters)"
        onClose={onCloseAdapters}
        width={680}
      >
        <div className="trigger-module trigger-dialog-body">
          <div className="trigger-adapters-list">
            {adapters.map((adapter) => (
              <div key={adapter.id} className="trigger-adapter-card">
                <div className="trigger-adapter-head">
                  <div>
                    <strong>{adapter.name}</strong>
                    <span className="trigger-source-chip">{SOURCE_KIND_SHORT[adapter.kind]}</span>
                  </div>
                  <div className="trigger-adapter-controls">
                    <button
                      type="button"
                      className="trigger-mini-btn"
                      disabled={!adapter.enabled}
                      onClick={() => controller.syncAdapters(adapter.id)}
                    >
                      ↻ 立即拉取
                    </button>
                    <label className="trigger-switch-label">
                      <input
                        type="checkbox"
                        checked={adapter.enabled}
                        onChange={() => controller.toggleAdapterEnabled(adapter.id)}
                      />
                      <span>{adapter.enabled ? '已启用' : '已禁用'}</span>
                    </label>
                  </div>
                </div>
                <p className="trigger-adapter-desc">{adapter.description}</p>
                <div className="trigger-adapter-meta trigger-mono">
                  <span>端点: {adapter.endpoint ?? 'local'}</span>
                  <span>默认项目: {adapter.defaultProjectName ?? '-'}</span>
                  <span>默认位置: {adapter.defaultLocationUri ?? '-'}</span>
                </div>
              </div>
            ))}
          </div>

          <form className="trigger-new-adapter-form" onSubmit={handleAddAdapter}>
            <h3 className="trigger-sub-heading">+ 新增自定义外部源适配器</h3>
            <div className="trigger-form-row-2">
              <label className="trigger-field-label">
                适配器名称
                <input
                  type="text"
                  className="trigger-input"
                  placeholder="例如：GitLab 生产仓 Issues"
                  value={newAdapterName}
                  onChange={(e) => setNewAdapterName(e.target.value)}
                />
              </label>
              <label className="trigger-field-label">
                平台类别
                <select
                  className="trigger-select"
                  value={newAdapterKind}
                  onChange={(e) => setNewAdapterKind(e.target.value as TriggerSourceKind)}
                >
                  <option value="github">GitHub / Git 托管</option>
                  <option value="feishu">飞书 / IM 群聊</option>
                  <option value="alert">设备 / 监控告警</option>
                  <option value="webhook">自定义 HTTP JSON / Webhook</option>
                </select>
              </label>
            </div>
            <div className="trigger-form-row-2">
              <label className="trigger-field-label">
                数据源端点 / 标识
                <input
                  type="text"
                  className="trigger-input trigger-mono"
                  placeholder="https://... 或 webhook://..."
                  value={newAdapterEndpoint}
                  onChange={(e) => setNewAdapterEndpoint(e.target.value)}
                />
              </label>
              <label className="trigger-field-label">
                默认位置契约 URI
                <input
                  type="text"
                  className="trigger-input trigger-mono"
                  value={newAdapterUri}
                  onChange={(e) => setNewAdapterUri(e.target.value)}
                />
              </label>
            </div>
            <div className="trigger-form-row-2">
              <label className="trigger-field-label">
                默认关联项目名
                <input
                  type="text"
                  className="trigger-input trigger-mono"
                  value={newAdapterProject}
                  onChange={(e) => setNewAdapterProject(e.target.value)}
                />
              </label>
              <label className="trigger-field-label">
                默认自由标签
                <input
                  type="text"
                  className="trigger-input trigger-mono"
                  value={newAdapterTags}
                  onChange={(e) => setNewAdapterTags(e.target.value)}
                />
              </label>
            </div>
            <div className="trigger-dialog-foot">
              <button
                type="submit"
                className="trigger-primary-btn"
                disabled={!newAdapterName.trim()}
              >
                添加适配器
              </button>
              <button type="button" className="trigger-ghost-btn" onClick={onCloseAdapters}>
                完成
              </button>
            </div>
          </form>
        </div>
      </Dialog>
    </>
  )
}

function TriggerStatus() {
  const { items, selectedId } = useTriggerStore()
  const pending = items.filter((x) => x.status === 'pending').length
  const queued = items.filter((x) => x.status === 'queued_todo' || x.status === 'routed').length
  const current = items.find((x) => x.id === selectedId)
  return (
    <span>
      外部工单 待处理 {pending} · 已入列 {queued}
      {current ? ` · ${current.externalId}` : ''}
    </span>
  )
}

export function createTriggerModule(
  options: TriggerModuleOptions = {},
): WorkspaceModule & { commands: TriggerCommands; controller: TriggerController } {
  const storageKey = options.storageKey ?? 'ursi.trigger'
  const host: TriggerModuleHost = options.host ?? {}
  const controller = createTriggerController(storageKey, host)

  const dialogListeners = new Set<() => void>()
  let dialogState = {
    ingestOpen: false,
    adaptersOpen: false,
  }
  const setDialogs = (next: Partial<typeof dialogState>) => {
    dialogState = { ...dialogState, ...next }
    for (const fn of dialogListeners) fn()
  }

  function SidebarWithDialogs(props: ModuleSidebarProps) {
    const [, force] = useState(0)
    useEffect(() => {
      const fn = () => force((n) => n + 1)
      dialogListeners.add(fn)
      return () => {
        dialogListeners.delete(fn)
      }
    }, [])
    return (
      <TriggerSidebar
        {...props}
        host={host}
        onOpenIngestDialog={() => setDialogs({ ingestOpen: true })}
        onOpenAdaptersDialog={() => setDialogs({ adaptersOpen: true })}
      />
    )
  }

  function WorkspaceWithDialogs() {
    const [, force] = useState(0)
    useEffect(() => {
      const fn = () => force((n) => n + 1)
      dialogListeners.add(fn)
      return () => {
        dialogListeners.delete(fn)
      }
    }, [])
    return (
      <>
        <TriggerWorkspace
          host={host}
          onOpenIngestDialog={() => setDialogs({ ingestOpen: true })}
          onOpenAdaptersDialog={() => setDialogs({ adaptersOpen: true })}
        />
        <TriggerDialogs
          ingestOpen={dialogState.ingestOpen}
          onCloseIngest={() => setDialogs({ ingestOpen: false })}
          adaptersOpen={dialogState.adaptersOpen}
          onCloseAdapters={() => setDialogs({ adaptersOpen: false })}
        />
      </>
    )
  }

  const actions: WorkspaceAction[] = [
    {
      id: 'trigger.enqueue-todo',
      label: '加入 Todo 跟踪',
      appliesTo: (sel) => sel?.kind === TRIGGER_ITEM_KIND,
      disabledReason: (sel, shell) => {
        if (!sel) return '未选中外部工单'
        if (!host.enqueueTodoTask) return '组合根未接入 Todo 模块能力'
        if (!shell.enabled('todo')) return 'Todo 模块未在当前 profile 中启用'
        const item = controller.getState().items.find((x) => x.id === sel.id)
        if (!item) return '工单不在当前列表中'
        return null
      },
      run: async (sel) => {
        if (!sel) return
        await controller.enqueueItemToTodo(sel.id)
      },
    },
    {
      id: 'trigger.enqueue-and-route',
      label: '加入 Todo 并立即转交 Router',
      appliesTo: (sel) => sel?.kind === TRIGGER_ITEM_KIND,
      disabledReason: (sel, shell) => {
        if (!sel) return '未选中外部工单'
        if (!host.enqueueTodoTask) return '组合根未接入 Todo 模块能力'
        if (!host.routeTrigger) return '组合根未接入 Router 模块能力'
        if (!shell.enabled('todo')) return 'Todo 模块未在当前 profile 中启用'
        if (!shell.enabled('router')) return 'Router 模块未在当前 profile 中启用'
        const item = controller.getState().items.find((x) => x.id === sel.id)
        if (!item) return '工单不在当前列表中'
        return null
      },
      run: async (sel, shell) => {
        if (!sel) return
        await controller.enqueueAndRouteItem(sel.id)
        shell.reveal('router')
      },
    },
    {
      id: 'trigger.route-only',
      label: '仅转交 Router',
      appliesTo: (sel) => sel?.kind === TRIGGER_ITEM_KIND,
      disabledReason: (sel, shell) => {
        if (!sel) return '未选中外部工单'
        if (!host.routeTrigger) return '组合根未接入 Router 模块能力'
        if (!shell.enabled('router')) return 'Router 模块未在当前 profile 中启用'
        const item = controller.getState().items.find((x) => x.id === sel.id)
        if (!item) return '工单不在当前列表中'
        return null
      },
      run: async (sel, shell) => {
        if (!sel) return
        await controller.routeItemToRouter(sel.id)
        shell.reveal('router')
      },
    },
    {
      id: 'trigger.open-todo',
      label: '在 Todo 中打开关联任务',
      appliesTo: (sel) => sel?.kind === TRIGGER_ITEM_KIND,
      disabledReason: (sel, shell) => {
        if (!sel) return '未选中外部工单'
        if (!host.openTodoTask) return '组合根未接入 Todo 跳转能力'
        if (!shell.enabled('todo')) return 'Todo 模块未在当前 profile 中启用'
        const item = controller.getState().items.find((x) => x.id === sel.id)
        if (!item?.linkedTodoTaskId) return '该工单尚未加入 Todo 跟踪'
        return null
      },
      run: async (sel, shell) => {
        if (!sel || !host.openTodoTask) return
        const item = controller.getState().items.find((x) => x.id === sel.id)
        if (!item?.linkedTodoTaskId) return
        await host.openTodoTask({ taskId: item.linkedTodoTaskId })
        shell.reveal('todo')
      },
    },
    {
      id: 'trigger.ignore',
      label: '忽略此外部工单',
      appliesTo: (sel) => sel?.kind === TRIGGER_ITEM_KIND,
      disabledReason: (sel) => {
        if (!sel) return '未选中外部工单'
        const item = controller.getState().items.find((x) => x.id === sel.id)
        if (!item) return '工单不在当前列表中'
        if (item.status === 'ignored') return '该工单已处于忽略状态'
        return null
      },
      run: async (sel) => {
        if (!sel) return
        controller.setItemStatus(sel.id, 'ignored')
      },
    },
  ]

  const commands: TriggerCommands = {
    ingestExternalItem: (item) => controller.ingestExternalItem(item),
    openItem: ({ id }) => controller.selectItem(id),
  }

  return {
    id: 'trigger',
    title: 'Triggers',
    version,
    Provider: ({ children }) => (
      <TriggerProvider controller={controller}>{children}</TriggerProvider>
    ),
    Sidebar: SidebarWithDialogs,
    Workspace: WorkspaceWithDialogs,
    context: {
      kind: TRIGGER_ITEM_KIND,
      summary: (selection) => selection.label ?? selection.id,
      Status: TriggerStatus,
    },
    actions,
    collapsedSidebarSize: 32,
    minSidebarSize: 260,
    keepMounted: false,
    commands,
    controller,
  }
}
