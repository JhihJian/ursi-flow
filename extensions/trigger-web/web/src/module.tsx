import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { copyText } from '@ursi/clipboard'
import {
  buildEntityUri,
  parseEntityUri,
  tryParseEntityUri,
  type EntityCard,
  type EntityProvider,
  type EntityRelation,
  type EntityUri,
  type ObjectStatus,
} from '@ursi/entity'
import { DirCompleter, type CompletionDevice } from '@ursi/directory-picker'
import { ContextMenu, Dialog, SidebarGroup, SidebarRow, type MenuState } from '@ursi/sidebar'
import type { ModuleSidebarProps, WorkspaceAction, WorkspaceModule } from '@ursi/workspace-shell'
import { SidebarFrame, useWorkspace } from '@ursi/workspace-shell'
import { version } from '../package.json'
import {
  formatTriggerItemForTodoLog,
  parseWebhookJsonPayload,
  PRIORITY_LABELS,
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
    adapters,
    items,
    selectedId,
    checkedIds,
    statusFilter,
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
    [controller, items, statusFilter, searchQuery],
  )

  // 同步当前选中项到工作区外壳 context
  const selectedItem = useMemo(
    () => items.find((x) => x.id === selectedId) ?? null,
    [items, selectedId],
  )

  // 只在本地选中变化时同步到外壳；用 ref 读当前外壳选中，避免切到 Profiles/Registry 等视图或别的模块时把选中抢回来。
  const selectionRef = useRef(selection)
  selectionRef.current = selection

  useEffect(() => {
    if (selectedItem) {
      select({
        kind: TRIGGER_ITEM_KIND,
        id: selectedItem.id,
        label: `[${selectedItem.externalId}] ${selectedItem.title}`,
      })
    } else if (selectionRef.current?.kind === TRIGGER_ITEM_KIND) {
      select(null)
    }
  }, [selectedItem, select])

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

  const groupedByProject = useMemo(() => {
    const adapterRepoById = new Map(
      adapters.map((a) => [a.id, a.repo?.trim() || '']),
    )
    const groups = new Map<string, TriggerWorkItem[]>()
    for (const item of filteredItems) {
      const extRepoMatch = item.externalId.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#\d+$/)
      const projectKey =
        extRepoMatch?.[1] ||
        adapterRepoById.get(item.adapterId) ||
        item.projectName.trim() ||
        'github'
      const list = groups.get(projectKey)
      if (list) {
        list.push(item)
      } else {
        groups.set(projectKey, [item])
      }
    }
    return Array.from(groups.entries()).map(([project, entries]) => ({
      project,
      entries,
    }))
  }, [adapters, filteredItems])

  const toggleGroup = useCallback((key: string) => {
    setClosedGroups((prev) => ({ ...prev, [key]: !prev[key] }))
  }, [])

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
              disabled={busyAction === 'sync:github'}
              title="从已启用适配器同步拉取工单 (Sync)"
              onClick={() => void controller.syncGithubAdapters().catch(() => undefined)}
            >
              {busyAction === 'sync:github' ? '…' : '↻'}
            </button>
            <button
              type="button"
              className="trigger-icon-btn"
              title="连接 GitHub Issues 或手工录入工单"
              onClick={onOpenIngestDialog}
            >
              +
            </button>
            <button
              type="button"
              className="trigger-icon-btn"
              title="配置 GitHub 适配器 (Adapters)"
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
            {groupedByProject.length === 0 ? (
              <div className="trigger-sidebar-empty">
                当前筛选条件下暂无工单。可点击「+」直连 GitHub Issues，或点击「↻」同步拉取。
              </div>
            ) : (
              groupedByProject.map((group) => (
                <SidebarGroup
                  key={group.project}
                  label={group.project}
                  open={!closedGroups[group.project]}
                  onToggle={() => toggleGroup(group.project)}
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
                        meta={`${PRIORITY_SHORT[item.priority]} · ${item.locationUri}`}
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
              汇聚 GitHub Issues / PR Reviews 工单；在入列前完成自由标签、关联项目与位置契约 URI（<code>file://</code> 或 <code>ssh://</code>）校准，一键送入 <strong>Todo</strong> 跟踪或转交 <strong>Router</strong> 富化派发。
            </p>
            <div className="trigger-empty-actions">
              <button
                type="button"
                className="trigger-primary-btn"
                onClick={() => void controller.syncGithubAdapters().catch(() => undefined)}
              >
                ↻ 同步 GitHub Issues
              </button>
              <button
                type="button"
                className="trigger-ghost-btn"
                onClick={onOpenIngestDialog}
              >
                + 连接 GitHub / 录入工单
              </button>
              <button
                type="button"
                className="trigger-ghost-btn"
                onClick={onOpenAdaptersDialog}
              >
                ⚙ 配置适配器 ({adapters.filter((a) => a.enabled).length}/{adapters.length})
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
                {selectedItem.externalUrl ? (
                  <a
                    className="trigger-ext-id trigger-ext-link"
                    href={selectedItem.externalUrl}
                    target="_blank"
                    rel="noreferrer"
                    title="在 GitHub 中打开此 Issue"
                  >
                    {selectedItem.externalId} ↗
                  </a>
                ) : (
                  <span className="trigger-ext-id">{selectedItem.externalId}</span>
                )}
                <span className={`trigger-status-pill is-${selectedItem.status}`}>
                  {STATUS_BADGE_TEXT[selectedItem.status]}
                </span>
                <span className="trigger-requester">
                  <code>{selectedItem.requester}</code>
                </span>
                <span className="trigger-panel-sub trigger-mono">
                  {new Date(selectedItem.createdAt).toLocaleString('zh-CN', {
                    hour12: false,
                  })}
                </span>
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

            {selectedItem.linkedRouterTicketId ? (
              <div className="trigger-linked-trace">
                <span className="trigger-trace-badge">
                  Router Ticket: <code>{selectedItem.linkedRouterTicketId}</code>
                </span>
              </div>
            ) : null}
          </header>

          {/* 主体双栏：左侧外部平台原始载荷 + 右侧入列前校准区 */}
          <div className="trigger-detail-body">
            {/* 左栏：原始载荷 */}
            <section className="trigger-panel">
              <div className="trigger-panel-head">
                <div>
                  <h2 className="trigger-panel-title">原始载荷</h2>
                  <span className="trigger-panel-sub">
                    {currentAdapter?.name ?? selectedItem.adapterId}
                  </span>
                </div>
                <div className="trigger-batch-actions">
                  <button
                    type="button"
                    className="trigger-mini-btn"
                    onClick={() => void copyText(selectedItem.rawBody)}
                  >
                    复制原文
                  </button>
                  <button
                    type="button"
                    className="trigger-mini-btn"
                    onClick={() => void copyText(formatTriggerItemForTodoLog(selectedItem))}
                  >
                    复制 Todo Markdown
                  </button>
                </div>
              </div>

              <textarea
                className="trigger-textarea trigger-mono"
                aria-label="原始工单正文"
                rows={14}
                value={selectedItem.rawBody}
                onChange={(e) =>
                  controller.updateItemCalibration(selectedItem.id, {
                    rawBody: e.target.value,
                  })
                }
              />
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
  const { adapters, busyAction, controller } = useTriggerStore()
  const [ingestMode, setIngestMode] = useState<'github' | 'form' | 'json'>('github')
  const [githubTarget, setGithubTarget] = useState('')
  const [githubToken, setGithubToken] = useState('')
  const [extId, setExtId] = useState('')
  const [title, setTitle] = useState('')
  const [requester, setRequester] = useState('github:@oncall-user')
  const [priority, setPriority] = useState<TriggerPriority>('medium')
  const [projectName, setProjectName] = useState('')
  const [locationUri, setLocationUri] = useState('file:///data/dev/ursi-flow')
  const [tagsText, setTagsText] = useState('github')
  const [rawBody, setRawBody] = useState('')
  const [jsonPayload, setJsonPayload] = useState(
    JSON.stringify(
      [
        {
          externalId: 'GH-901',
          title: '示例导入工单',
          requester: 'github:@ops-bot',
          priority: 'medium',
          projectName: 'ursi-flow',
          locationUri: 'file:///data/dev/ursi-flow',
          tags: ['github'],
          rawBody: '粘贴 GitHub Issue JSON 载荷后可直接批量导入。',
        },
      ],
      null,
      2,
    ),
  )
  const [formError, setFormError] = useState<string | null>(null)

  // 新增 GitHub 仓库适配器表单
  const [newAdapterName, setNewAdapterName] = useState('')
  const [newAdapterRepo, setNewAdapterRepo] = useState('')
  const [newAdapterToken, setNewAdapterToken] = useState('')
  const [newAdapterProject, setNewAdapterProject] = useState('')
  const [newAdapterUri, setNewAdapterUri] = useState('file:///data/dev/ursi-flow')
  const [newAdapterTags, setNewAdapterTags] = useState('github')

  const handleIngestSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setFormError(null)
    try {
      if (ingestMode === 'github') {
        if (!githubTarget.trim()) {
          setFormError('请输入 GitHub 仓库 (owner/repo) 或 Issue 链接')
          return
        }
        await controller.connectGithubTarget({
          target: githubTarget.trim(),
          token: githubToken.trim() || undefined,
          projectName: projectName.trim() || undefined,
          locationUri: locationUri.trim() || undefined,
        })
        setGithubTarget('')
      } else if (ingestMode === 'form') {
        if (!title.trim()) {
          setFormError('请填写工单标题')
          return
        }
        controller.ingestExternalItem({
          externalId: extId.trim() || undefined,
          sourceKind: 'github',
          title: title.trim(),
          requester: requester.trim() || 'github:manual',
          priority,
          projectName: projectName.trim() || 'ursi-flow',
          locationUri: locationUri.trim() || 'file:///data/dev/ursi-flow',
          tags: tagsText
            .split(/[,，\s]+/)
            .map((t) => t.trim())
            .filter(Boolean),
          rawBody: rawBody.trim() || title.trim(),
        })
        setTitle('')
        setRawBody('')
        setExtId('')
      } else {
        const parsedList = parseWebhookJsonPayload(jsonPayload)
        for (const item of parsedList) {
          controller.ingestExternalItem(item)
        }
      }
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
      kind: 'github',
      repo: newAdapterRepo.trim() || undefined,
      token: newAdapterToken.trim() || undefined,
      defaultProjectName: newAdapterProject.trim() || undefined,
      defaultLocationUri: newAdapterUri.trim() || 'file:///data/dev/ursi-flow',
      defaultTags: newAdapterTags
        .split(/[,，\s]+/)
        .map((t) => t.trim())
        .filter(Boolean),
    })
    setNewAdapterName('')
    setNewAdapterRepo('')
    setNewAdapterToken('')
  }

  return (
    <>
      <Dialog
        open={ingestOpen}
        title="连接 GitHub Issues / 录入工单"
        onClose={onCloseIngest}
        width={600}
      >
        <form className="trigger-module trigger-dialog-body" onSubmit={(e) => void handleIngestSubmit(e)}>
          <div className="trigger-mode-tabs">
            <button
              type="button"
              className={`trigger-tab-btn${ingestMode === 'github' ? ' is-active' : ''}`}
              onClick={() => {
                setFormError(null)
                setIngestMode('github')
              }}
            >
              连接 GitHub Issues
            </button>
            <button
              type="button"
              className={`trigger-tab-btn${ingestMode === 'form' ? ' is-active' : ''}`}
              onClick={() => {
                setFormError(null)
                setIngestMode('form')
              }}
            >
              手工录入
            </button>
            <button
              type="button"
              className={`trigger-tab-btn${ingestMode === 'json' ? ' is-active' : ''}`}
              onClick={() => {
                setFormError(null)
                setIngestMode('json')
              }}
            >
              JSON 导入
            </button>
          </div>

          {ingestMode === 'github' ? (
            <div className="trigger-form-stack">
              <p className="trigger-dialog-desc">
                输入 GitHub 仓库（如 <code>owner/repo</code>）拉取开放 Issues，或粘贴单条 Issue 链接（如 <code>https://github.com/owner/repo/issues/123</code>）直接接入。
              </p>
              <label className="trigger-field-label">
                GitHub 仓库或 Issue 链接
                <input
                  type="text"
                  className="trigger-input trigger-mono"
                  aria-label="GitHub 仓库或 Issue 链接"
                  placeholder="owner/repo 或 https://github.com/owner/repo/issues/123"
                  value={githubTarget}
                  onChange={(e) => setGithubTarget(e.target.value)}
                />
              </label>

              <label className="trigger-field-label">
                GitHub Token（可选 · 用于私有仓库或避免匿名限流）
                <input
                  type="password"
                  className="trigger-input trigger-mono"
                  aria-label="GitHub Token"
                  placeholder="ghp_...（仅保存在本地）"
                  value={githubToken}
                  onChange={(e) => setGithubToken(e.target.value)}
                />
              </label>

              <div className="trigger-form-row-2">
                <label className="trigger-field-label">
                  关联项目名（留空默认取仓库名）
                  <input
                    type="text"
                    className="trigger-input trigger-mono"
                    placeholder="如 ursi-flow"
                    value={projectName}
                    onChange={(e) => setProjectName(e.target.value)}
                  />
                </label>
                <label className="trigger-field-label">
                  默认位置契约 URI
                  <input
                    type="text"
                    className="trigger-input trigger-mono"
                    value={locationUri}
                    onChange={(e) => setLocationUri(e.target.value)}
                  />
                </label>
              </div>
            </div>
          ) : ingestMode === 'form' ? (
            <div className="trigger-form-stack">
              <div className="trigger-form-row-2">
                <label className="trigger-field-label">
                  外部单号 (External ID · 可留空自动生成)
                  <input
                    type="text"
                    className="trigger-input trigger-mono"
                    placeholder="如 GH-512"
                    value={extId}
                    onChange={(e) => setExtId(e.target.value)}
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
                  发起人 (Requester)
                  <input
                    type="text"
                    className="trigger-input trigger-mono"
                    value={requester}
                    onChange={(e) => setRequester(e.target.value)}
                  />
                </label>
                <label className="trigger-field-label">
                  关联项目名 (Project Name)
                  <input
                    type="text"
                    className="trigger-input trigger-mono"
                    placeholder="ursi-flow"
                    value={projectName}
                    onChange={(e) => setProjectName(e.target.value)}
                  />
                </label>
              </div>

              <div className="trigger-form-row-2">
                <label className="trigger-field-label">
                  位置契约 URI (file:// 或 ssh://)
                  <input
                    type="text"
                    className="trigger-input trigger-mono"
                    value={locationUri}
                    onChange={(e) => setLocationUri(e.target.value)}
                  />
                </label>
                <label className="trigger-field-label">
                  自由标签 (逗号或空格分隔)
                  <input
                    type="text"
                    className="trigger-input trigger-mono"
                    value={tagsText}
                    onChange={(e) => setTagsText(e.target.value)}
                  />
                </label>
              </div>

              <label className="trigger-field-label">
                原始工单报文 (Raw Body)
                <textarea
                  className="trigger-textarea trigger-mono"
                  rows={5}
                  placeholder="粘贴 GitHub Issue / PR 详情或报错堆栈…"
                  value={rawBody}
                  onChange={(e) => setRawBody(e.target.value)}
                />
              </label>
            </div>
          ) : (
            <div className="trigger-form-stack">
              <p className="trigger-dialog-desc">
                支持粘贴单条 JSON 对象或 JSON 数组，字段包含 <code>title</code>、<code>externalId</code>、<code>externalUrl</code>、<code>priority</code>、<code>tags</code>、<code>projectName</code>、<code>locationUri</code>、<code>rawBody</code>。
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
            <button
              type="submit"
              className="trigger-primary-btn"
              disabled={busyAction === 'connect:github'}
            >
              {busyAction === 'connect:github'
                ? '拉取中…'
                : ingestMode === 'github'
                  ? '拉取并接入'
                  : '接入工单'}
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={adaptersOpen}
        title="GitHub 适配器配置 (Source Adapters)"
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
                    <span className="trigger-source-chip">
                      {adapter.repo ? `github:${adapter.repo}` : SOURCE_KIND_SHORT[adapter.kind]}
                    </span>
                  </div>
                  <div className="trigger-adapter-controls">
                    <button
                      type="button"
                      className="trigger-mini-btn"
                      disabled={!adapter.enabled || busyAction === 'sync:github'}
                      onClick={() =>
                        void controller.syncGithubAdapters(adapter.id).catch(() => undefined)
                      }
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
                <div className="trigger-form-row-2">
                  <label className="trigger-field-label">
                    GitHub 仓库 (owner/repo)
                    <input
                      type="text"
                      className="trigger-input trigger-mono"
                      placeholder="留空则使用本地示例池，如 vercel/next.js"
                      value={adapter.repo ?? ''}
                      onChange={(e) =>
                        controller.updateAdapter(adapter.id, { repo: e.target.value })
                      }
                    />
                  </label>
                  <label className="trigger-field-label">
                    GitHub Token (可选)
                    <input
                      type="password"
                      className="trigger-input trigger-mono"
                      placeholder="ghp_..."
                      value={adapter.token ?? ''}
                      onChange={(e) =>
                        controller.updateAdapter(adapter.id, { token: e.target.value })
                      }
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>

          <form className="trigger-new-adapter-form" onSubmit={handleAddAdapter}>
            <h3 className="trigger-sub-heading">+ 新增 GitHub 仓库适配器</h3>
            <div className="trigger-form-row-2">
              <label className="trigger-field-label">
                适配器名称
                <input
                  type="text"
                  className="trigger-input"
                  placeholder="例如：ursi-flow 主仓 Issues"
                  value={newAdapterName}
                  onChange={(e) => setNewAdapterName(e.target.value)}
                />
              </label>
              <label className="trigger-field-label">
                GitHub 仓库 (owner/repo)
                <input
                  type="text"
                  className="trigger-input trigger-mono"
                  placeholder="owner/repo 或 https://github.com/owner/repo"
                  value={newAdapterRepo}
                  onChange={(e) => setNewAdapterRepo(e.target.value)}
                />
              </label>
            </div>
            <div className="trigger-form-row-2">
              <label className="trigger-field-label">
                GitHub Token (可选)
                <input
                  type="password"
                  className="trigger-input trigger-mono"
                  placeholder="ghp_..."
                  value={newAdapterToken}
                  onChange={(e) => setNewAdapterToken(e.target.value)}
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
                  placeholder="留空默认取仓库名"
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
): WorkspaceModule & { commands: TriggerCommands; controller: TriggerController; entityProvider: EntityProvider } {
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
    ingest: async (input) => {
      parseEntityUri(input.caller)
      const id = controller.ingestExternalItem(input)
      return {
        entity: buildEntityUri({ app: 'trigger', entityType: 'object', kind: 'issue', localId: id }),
        entityType: 'object',
        data: { id },
      }
    },
    openItem: ({ id }) => controller.selectItem(id),
  }

  const issueToCard = (item: (ReturnType<typeof controller.getState>)['items'][number]): EntityCard => {
    const status: ObjectStatus =
      item.status === 'pending'
        ? 'pending'
        : item.status === 'ignored'
          ? 'completed'
          : 'in_progress'
    return {
      uri: buildEntityUri({ app: 'trigger', entityType: 'object', kind: 'issue', localId: item.id }),
      app: 'trigger',
      entityType: 'object',
      kind: 'issue',
      status,
      title: item.title,
      locationUri: item.locationUri || undefined,
      badges: [
        { label: item.status, tone: 'neutral' },
        { label: item.priority, tone: item.priority === 'high' ? 'strong' : 'muted' },
      ],
      fields: [
        { key: 'source', label: '来源', value: `${item.sourceKind} · ${item.externalId}`, format: 'mono' },
      ],
      excerpt: item.rawBody ? { format: 'text', content: item.rawBody.slice(0, 300) } : undefined,
      createdAt: new Date(item.createdAt).toISOString(),
      updatedAt: new Date(item.createdAt).toISOString(),
    }
  }

  const entityProvider: EntityProvider = {
    meta: async () => ({
      app: 'trigger',
      title: 'Triggers',
      primaryObjectKind: 'issue',
      objectKinds: [{ kind: 'issue', label: '外部工单' }],
      itemKinds: [],
    }),
    listObjects: async (filter) => {
      const items = controller.getState().items
      const cards: EntityCard[] = []
      for (const item of items) {
        const card = issueToCard(item)
        if (filter?.status) {
          const allowed = Array.isArray(filter.status) ? filter.status : [filter.status]
          if (card.entityType === 'object' && !allowed.includes(card.status)) continue
        }
        if (filter?.locationUri && card.locationUri !== filter.locationUri) continue
        if (filter?.query && !item.title.toLowerCase().includes(filter.query.toLowerCase())) continue
        cards.push(card)
        if (filter?.limit && cards.length >= filter.limit) break
      }
      return cards
    },
    resolve: async (uris) => {
      const items = controller.getState().items
      const uriSet = new Set(uris)
      const cards: EntityCard[] = []
      const relations: EntityRelation[] = []
      const missing: EntityUri[] = []

      for (const rawUri of uris) {
        const parsed = tryParseEntityUri(rawUri)
        if (!parsed || parsed.app !== 'trigger' || parsed.kind !== 'issue') {
          missing.push(rawUri)
          continue
        }
        const hit = items.find((i) => i.id === parsed.localId)
        if (hit) cards.push(issueToCard(hit))
        else missing.push(rawUri)
      }

      for (const item of items) {
        const from = buildEntityUri({ app: 'trigger', entityType: 'object', kind: 'issue', localId: item.id })
        const at = new Date(item.createdAt).toISOString()
        if (item.linkedTodoTaskId) {
          const to = buildEntityUri({ app: 'todo', entityType: 'object', kind: 'task', localId: item.linkedTodoTaskId })
          if (uriSet.has(from) || uriSet.has(to)) {
            relations.push({ from, to, verb: 'enqueue', createdAt: at })
          }
        }
        if (item.linkedRouterTicketId) {
          const to = buildEntityUri({ app: 'router', entityType: 'object', kind: 'ticket', localId: item.linkedRouterTicketId })
          if (uriSet.has(from) || uriSet.has(to)) {
            relations.push({ from, to, verb: 'submit', createdAt: at })
          }
        }
      }

      return { cards, relations, missing }
    },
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
    entityProvider,
  }
}
