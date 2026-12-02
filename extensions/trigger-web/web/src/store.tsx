import {
  createContext,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  ADAPTER_SYNC_FEED_POOL,
  DEFAULT_ADAPTERS,
  fetchGithubIssues,
  formatTriggerItemForTodoLog,
  INITIAL_WORK_ITEMS,
  parseGithubTarget,
} from './adapters'
import type {
  TriggerItemStatus,
  TriggerModuleHost,
  TriggerSourceAdapter,
  TriggerSourceKind,
  TriggerWorkItem,
} from './types'

export type TriggerStatusFilter = 'all' | TriggerItemStatus
export type TriggerKindFilter = 'all' | TriggerSourceKind

export interface TriggerStoreState {
  adapters: TriggerSourceAdapter[]
  items: TriggerWorkItem[]
  selectedId: string | null
  checkedIds: string[]
  statusFilter: TriggerStatusFilter
  kindFilter: TriggerKindFilter
  searchQuery: string
  busyAction: string | null
  error: string | null
  notice: string | null
}

function loadPersistedState(storageKey: string): {
  adapters: TriggerSourceAdapter[]
  items: TriggerWorkItem[]
} {
  try {
    if (typeof localStorage === 'undefined') {
      return {
        adapters: DEFAULT_ADAPTERS.map((a) => ({ ...a })),
        items: INITIAL_WORK_ITEMS.map((item) => ({ ...item, tags: [...item.tags] })),
      }
    }
    const rawAdapters = localStorage.getItem(`${storageKey}.adapters.v1`)
    const rawItems = localStorage.getItem(`${storageKey}.items.v1`)
    const adapters = rawAdapters
      ? (JSON.parse(rawAdapters) as TriggerSourceAdapter[])
      : DEFAULT_ADAPTERS.map((a) => ({ ...a }))
    const items = rawItems
      ? (JSON.parse(rawItems) as TriggerWorkItem[])
      : INITIAL_WORK_ITEMS.map((item) => ({ ...item, tags: [...item.tags] }))
    return {
      adapters: Array.isArray(adapters) && adapters.length > 0 ? adapters : DEFAULT_ADAPTERS,
      items: Array.isArray(items) && items.length > 0 ? items : INITIAL_WORK_ITEMS,
    }
  } catch {
    return {
      adapters: DEFAULT_ADAPTERS.map((a) => ({ ...a })),
      items: INITIAL_WORK_ITEMS.map((item) => ({ ...item, tags: [...item.tags] })),
    }
  }
}

function savePersistedState(
  storageKey: string,
  adapters: TriggerSourceAdapter[],
  items: TriggerWorkItem[],
): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(`${storageKey}.adapters.v1`, JSON.stringify(adapters))
    localStorage.setItem(`${storageKey}.items.v1`, JSON.stringify(items))
  } catch {
    // 忽略无痕模式或无 localStorage 的单测环境
  }
}

let idSeq = 1

export function createTriggerController(storageKey: string, host: TriggerModuleHost) {
  const initial = loadPersistedState(storageKey)
  const listeners = new Set<() => void>()

  let state: TriggerStoreState = {
    adapters: initial.adapters,
    items: initial.items,
    selectedId: initial.items[0]?.id ?? null,
    checkedIds: [],
    statusFilter: 'all',
    kindFilter: 'all',
    searchQuery: '',
    busyAction: null,
    error: null,
    notice: null,
  }

  function emit() {
    for (const fn of listeners) fn()
  }

  function patch(partial: Partial<TriggerStoreState>, persist = false) {
    state = { ...state, ...partial }
    if (persist) {
      savePersistedState(storageKey, state.adapters, state.items)
    }
    emit()
  }

  function selectItem(id: string | null) {
    patch({ selectedId: id, error: null })
  }

  function setStatusFilter(statusFilter: TriggerStatusFilter) {
    patch({ statusFilter })
  }

  function setKindFilter(kindFilter: TriggerKindFilter) {
    patch({ kindFilter })
  }

  function setSearchQuery(searchQuery: string) {
    patch({ searchQuery })
  }

  function setNotice(notice: string | null) {
    patch({ notice })
  }

  function clearError() {
    patch({ error: null })
  }

  function toggleChecked(id: string) {
    const exists = state.checkedIds.includes(id)
    const next = exists
      ? state.checkedIds.filter((x) => x !== id)
      : [...state.checkedIds, id]
    patch({ checkedIds: next })
  }

  function setCheckedIds(ids: string[]) {
    patch({ checkedIds: ids })
  }

  function getFilteredItems(): TriggerWorkItem[] {
    const q = state.searchQuery.trim().toLowerCase()
    return state.items.filter((item) => {
      if (state.statusFilter !== 'all' && item.status !== state.statusFilter) {
        return false
      }
      if (state.kindFilter !== 'all' && item.sourceKind !== state.kindFilter) {
        return false
      }
      if (!q) return true
      const hay = [
        item.externalId,
        item.title,
        item.rawBody,
        item.requester,
        item.projectName,
        item.locationUri,
        item.tags.join(' '),
      ]
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
  }

  /**
   * 入列前校准：修改工单的标题、优先级、自由标签、关联项目名、位置契约 URI 或原始正文。
   */
  function updateItemCalibration(
    id: string,
    changes: Partial<
      Pick<
        TriggerWorkItem,
        'title' | 'priority' | 'tags' | 'projectName' | 'locationUri' | 'rawBody' | 'requester'
      >
    >,
  ) {
    const nextItems = state.items.map((item) => {
      if (item.id !== id) return item
      return {
        ...item,
        ...changes,
        tags: changes.tags ? changes.tags.map((t) => t.trim()).filter(Boolean) : item.tags,
      }
    })
    patch({ items: nextItems }, true)
  }

  /**
   * 外部或手工注入一条新工单，返回工单 id。
   */
  function ingestExternalItem(
    partial: Partial<TriggerWorkItem> & { title: string },
  ): string {
    const now = Date.now()
    const sourceKind: TriggerSourceKind = 'github'
    const matchedAdapter =
      state.adapters.find((a) => a.id === partial.adapterId) ??
      state.adapters.find((a) => a.kind === sourceKind) ??
      state.adapters[0]

    const id = partial.id?.trim() || `trg-${now}-${idSeq++}`
    const externalId =
      partial.externalId?.trim() ||
      `GH-${Math.floor(100 + Math.random() * 900)}`

    const newItem: TriggerWorkItem = {
      id,
      externalId,
      externalUrl: partial.externalUrl?.trim() || undefined,
      adapterId: partial.adapterId || matchedAdapter?.id || 'adapter-github-main',
      sourceKind,
      title: partial.title.trim(),
      rawBody: partial.rawBody ?? partial.title.trim(),
      requester: partial.requester?.trim() || `${sourceKind}:external`,
      priority: partial.priority ?? 'medium',
      tags:
        partial.tags && partial.tags.length > 0
          ? partial.tags.map((t) => t.trim()).filter(Boolean)
          : matchedAdapter?.defaultTags ?? [sourceKind],
      projectName:
        partial.projectName?.trim() || matchedAdapter?.defaultProjectName || 'ursi-flow',
      locationUri:
        partial.locationUri?.trim() ||
        matchedAdapter?.defaultLocationUri ||
        'file:///data/dev/ursi-flow',
      status: partial.status ?? 'pending',
      linkedTodoTaskId: partial.linkedTodoTaskId,
      linkedRouterTicketId: partial.linkedRouterTicketId,
      createdAt: partial.createdAt ?? now,
    }

    const existsIdx = state.items.findIndex(
      (x) => x.id === newItem.id || x.externalId === newItem.externalId,
    )
    let nextItems: TriggerWorkItem[]
    if (existsIdx >= 0) {
      nextItems = state.items.map((x, idx) => (idx === existsIdx ? { ...x, ...newItem, id: x.id } : x))
    } else {
      nextItems = [newItem, ...state.items]
    }

    patch(
      {
        items: nextItems,
        selectedId: existsIdx >= 0 ? state.items[existsIdx]!.id : newItem.id,
        notice: `已接入外部工单 ${newItem.externalId}：${newItem.title}`,
      },
      true,
    )
    return existsIdx >= 0 ? state.items[existsIdx]!.id : newItem.id
  }

  /**
   * 从已启用的平台适配器同步拉取增量工单（按 externalId 去重）。
   */
  function syncAdapters(adapterId?: string): { addedCount: number; newIds: string[] } {
    const activeAdapters = state.adapters.filter(
      (a) => a.enabled && (!adapterId || a.id === adapterId),
    )
    if (activeAdapters.length === 0) {
      patch({ error: '没有处于启用状态的平台适配器可同步' })
      return { addedCount: 0, newIds: [] }
    }

    const existingExtIds = new Set(state.items.map((x) => x.externalId))
    const activeAdapterIds = new Set(activeAdapters.map((a) => a.id))
    const now = Date.now()
    const added: TriggerWorkItem[] = []

    for (const candidate of ADAPTER_SYNC_FEED_POOL) {
      if (!activeAdapterIds.has(candidate.adapterId)) continue
      if (existingExtIds.has(candidate.externalId)) continue
      const newItem: TriggerWorkItem = {
        ...candidate,
        tags: [...candidate.tags],
        id: `trg-sync-${now}-${idSeq++}`,
        status: 'pending',
        createdAt: now - added.length * 1000,
      }
      added.push(newItem)
      existingExtIds.add(newItem.externalId)
    }

    // 如果内置增量池都已拉取过且指定了具体适配器，为自定义或重复同步生成一条演练心跳单
    if (added.length === 0 && adapterId) {
      const targetAdapter = activeAdapters[0]!
      const pulseExtId = `${targetAdapter.kind.toUpperCase()}-SYNC-${String(now).slice(-4)}`
      const pulseItem: TriggerWorkItem = {
        id: `trg-sync-${now}-${idSeq++}`,
        externalId: pulseExtId,
        adapterId: targetAdapter.id,
        sourceKind: targetAdapter.kind,
        title: `[${targetAdapter.name}] 增量巡检工单 (${pulseExtId})`,
        rawBody: `来源适配器: ${targetAdapter.name}\n端点: ${targetAdapter.endpoint ?? 'local'}\n拉取时间: ${new Date(now).toISOString()}`,
        requester: `${targetAdapter.kind}:sync-poller`,
        priority: 'medium',
        tags: [...(targetAdapter.defaultTags ?? [targetAdapter.kind])],
        projectName: targetAdapter.defaultProjectName || 'ursi-flow',
        locationUri: targetAdapter.defaultLocationUri || 'file:///data/dev/ursi-flow',
        status: 'pending',
        createdAt: now,
      }
      added.push(pulseItem)
    }

    const nextAdapters = state.adapters.map((a) =>
      activeAdapterIds.has(a.id) ? { ...a, lastSyncedAt: now } : a,
    )
    const nextItems = [...added, ...state.items]
    patch(
      {
        adapters: nextAdapters,
        items: nextItems,
        selectedId: added[0]?.id ?? state.selectedId,
        notice:
          added.length > 0
            ? `已从 ${activeAdapters.length} 个平台适配器同步拉取 ${added.length} 条新工单`
            : `已同步 ${activeAdapters.length} 个适配器，当前无新增外部工单`,
        error: null,
      },
      true,
    )
    return { addedCount: added.length, newIds: added.map((x) => x.id) }
  }

  /**
   * 切换适配器启用状态
   */
  function toggleAdapterEnabled(adapterId: string) {
    const nextAdapters = state.adapters.map((a) =>
      a.id === adapterId ? { ...a, enabled: !a.enabled } : a,
    )
    patch({ adapters: nextAdapters }, true)
  }

  /**
   * 更新外部源适配器配置
   */
  function updateAdapter(
    adapterId: string,
    changes: Partial<
      Pick<
        TriggerSourceAdapter,
        | 'name'
        | 'repo'
        | 'token'
        | 'endpoint'
        | 'enabled'
        | 'defaultProjectName'
        | 'defaultLocationUri'
        | 'defaultTags'
      >
    >,
  ) {
    const nextAdapters = state.adapters.map((a) =>
      a.id === adapterId ? { ...a, ...changes } : a,
    )
    patch({ adapters: nextAdapters }, true)
  }

  /**
   * 异步同步所有已启用的适配器：配置了 repo 的适配器直连 GitHub Issues API，未配置 repo 的走内置增量池。
   */
  async function syncGithubAdapters(
    adapterId?: string,
    fetchImpl?: typeof fetch,
  ): Promise<{ addedCount: number; newIds: string[] }> {
    const activeAdapters = state.adapters.filter(
      (a) => a.enabled && (!adapterId || a.id === adapterId),
    )
    if (activeAdapters.length === 0) {
      patch({ error: '没有处于启用状态的平台适配器可同步' })
      return { addedCount: 0, newIds: [] }
    }

    const repoAdapters = activeAdapters.filter((a) => Boolean(a.repo?.trim()))
    const localAdapters = activeAdapters.filter((a) => !a.repo?.trim())

    let totalAdded = 0
    const allNewIds: string[] = []

    if (localAdapters.length > 0 && repoAdapters.length === 0) {
      return syncAdapters(adapterId)
    }

    if (localAdapters.length > 0) {
      for (const local of localAdapters) {
        const res = syncAdapters(local.id)
        totalAdded += res.addedCount
        allNewIds.push(...res.newIds)
      }
    }

    if (repoAdapters.length === 0) {
      return { addedCount: totalAdded, newIds: allNewIds }
    }

    patch({ busyAction: 'sync:github', error: null })
    try {
      const now = Date.now()
      const existingExtIds = new Set(state.items.map((x) => x.externalId))
      const fetchedItems: TriggerWorkItem[] = []

      for (const adapter of repoAdapters) {
        const res = await fetchGithubIssues({
          target: adapter.repo!,
          token: adapter.token,
          adapterId: adapter.id,
          defaultProjectName: adapter.defaultProjectName,
          defaultLocationUri: adapter.defaultLocationUri,
          defaultTags: adapter.defaultTags,
          fetchImpl,
        })
        for (const candidate of res.items) {
          if (candidate.externalId && existingExtIds.has(candidate.externalId)) continue
          const newId = `trg-gh-${now}-${idSeq++}`
          const extId = candidate.externalId || `GH-${idSeq}`
          existingExtIds.add(extId)
          fetchedItems.push({
            id: newId,
            externalId: extId,
            externalUrl: candidate.externalUrl,
            adapterId: adapter.id,
            sourceKind: 'github',
            title: candidate.title,
            rawBody: candidate.rawBody ?? candidate.title,
            requester: candidate.requester ?? 'github',
            priority: candidate.priority ?? 'medium',
            tags: candidate.tags ?? ['github'],
            projectName: candidate.projectName || adapter.defaultProjectName || res.repo,
            locationUri:
              candidate.locationUri || adapter.defaultLocationUri || 'file:///data/dev/ursi-flow',
            status: 'pending',
            createdAt: candidate.createdAt ?? now,
          })
          allNewIds.push(newId)
        }
      }

      const syncedIds = new Set(repoAdapters.map((a) => a.id))
      const nextAdapters = state.adapters.map((a) =>
        syncedIds.has(a.id) ? { ...a, lastSyncedAt: now } : a,
      )
      const nextItems = [...fetchedItems, ...state.items]
      totalAdded += fetchedItems.length

      patch(
        {
          adapters: nextAdapters,
          items: nextItems,
          selectedId: fetchedItems[0]?.id ?? state.selectedId,
          busyAction: null,
          notice:
            fetchedItems.length > 0
              ? `已从 GitHub 同步拉取 ${fetchedItems.length} 条新 Issue`
              : '已同步 GitHub 仓库，当前无新增 Issue',
          error: null,
        },
        true,
      )
      return { addedCount: totalAdded, newIds: allNewIds }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      patch({ busyAction: null, error: msg })
      throw err
    }
  }

  /**
   * 直连 GitHub Issues：按仓库 (owner/repo) 或单条 Issue URL 拉取并接入工单。
   */
  async function connectGithubTarget(input: {
    target: string
    token?: string
    projectName?: string
    locationUri?: string
    fetchImpl?: typeof fetch
  }): Promise<{ addedCount: number; ids: string[] }> {
    patch({ busyAction: 'connect:github', error: null })
    try {
      const res = await fetchGithubIssues({
        target: input.target,
        token: input.token,
        defaultProjectName: input.projectName,
        defaultLocationUri: input.locationUri,
        fetchImpl: input.fetchImpl,
      })

      const existingByExtId = new Map(state.items.map((x) => [x.externalId, x]))
      const newItems: TriggerWorkItem[] = []
      const ids: string[] = []
      const now = Date.now()

      for (const candidate of res.items) {
        const extId = candidate.externalId!
        const existing = existingByExtId.get(extId)
        if (existing) {
          ids.push(existing.id)
          continue
        }
        const id = `trg-gh-${now}-${idSeq++}`
        newItems.push({
          id,
          externalId: extId,
          externalUrl: candidate.externalUrl,
          adapterId: 'adapter-github-main',
          sourceKind: 'github',
          title: candidate.title,
          rawBody: candidate.rawBody ?? candidate.title,
          requester: candidate.requester ?? 'github',
          priority: candidate.priority ?? 'medium',
          tags: candidate.tags ?? ['github'],
          projectName: candidate.projectName || res.repo.split('/')[1] || res.repo,
          locationUri: candidate.locationUri || 'file:///data/dev/ursi-flow',
          status: 'pending',
          createdAt: candidate.createdAt ?? now,
        })
        ids.push(id)
      }

      const nextItems = [...newItems, ...state.items]
      patch(
        {
          items: nextItems,
          selectedId: newItems[0]?.id ?? ids[0] ?? state.selectedId,
          busyAction: null,
          notice:
            newItems.length > 0
              ? `已直连 GitHub (${res.repo}) 接入 ${newItems.length} 条 Issue`
              : `GitHub (${res.repo}) 的 ${ids.length} 条 Issue 已在列表中`,
          error: null,
        },
        true,
      )
      return { addedCount: newItems.length, ids }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      patch({ busyAction: null, error: msg })
      throw err
    }
  }

  /**
   * 新增自定义外部源适配器
   */
  function addCustomAdapter(input: {
    name: string
    kind: TriggerSourceKind
    repo?: string
    token?: string
    description?: string
    endpoint?: string
    defaultProjectName?: string
    defaultLocationUri?: string
    defaultTags?: string[]
  }): TriggerSourceAdapter {
    const parsedRepo =
      input.repo?.trim() ||
      (input.endpoint ? (() => {
        const t = parseGithubTarget(input.endpoint)
        return t ? `${t.owner}/${t.repo}` : undefined
      })() : undefined)
    const adapter: TriggerSourceAdapter = {
      id: `adapter-${input.kind}-${Date.now()}-${idSeq++}`,
      name: input.name.trim(),
      kind: input.kind,
      description: input.description?.trim() || `${input.name.trim()} GitHub 仓库触发源`,
      enabled: true,
      repo: parsedRepo,
      token: input.token?.trim() || undefined,
      endpoint: input.endpoint?.trim() || (parsedRepo ? `https://github.com/${parsedRepo}/issues` : `${input.kind}://custom/feed`),
      defaultProjectName: input.defaultProjectName?.trim() || (parsedRepo?.split('/')[1] || 'ursi-flow'),
      defaultLocationUri: input.defaultLocationUri?.trim() || 'file:///data/dev/ursi-flow',
      defaultTags:
        input.defaultTags && input.defaultTags.length > 0
          ? input.defaultTags
          : [input.kind],
    }
    const nextAdapters = [...state.adapters, adapter]
    patch(
      {
        adapters: nextAdapters,
        notice: `已新增平台适配器：${adapter.name}`,
      },
      true,
    )
    return adapter
  }

  /**
   * 将单条工作单加入 `todo-web` 跟踪
   */
  async function enqueueItemToTodo(
    id: string,
  ): Promise<{ taskId: string; projectId: string | null }> {
    if (!host.enqueueTodoTask) {
      const msg = '组合根未注入 Todo 模块能力 (host.enqueueTodoTask)'
      patch({ error: msg })
      throw new Error(msg)
    }
    const item = state.items.find((x) => x.id === id)
    if (!item) {
      const msg = `工单 ${id} 不存在`
      patch({ error: msg })
      throw new Error(msg)
    }

    patch({ busyAction: `todo:${id}`, error: null })
    try {
      const formattedLog = formatTriggerItemForTodoLog(item)
      const res = await host.enqueueTodoTask({
        title: `[${item.externalId}] ${item.title}`.trim(),
        priority: item.priority,
        tags: item.tags,
        projectName: item.projectName || null,
        locationUri: item.locationUri || null,
        log: formattedLog,
      })

      const nextItems = state.items.map((x) =>
        x.id === id
          ? {
              ...x,
              status: (x.status === 'routed' ? 'routed' : 'queued_todo') as TriggerItemStatus,
              linkedTodoTaskId: res.taskId,
            }
          : x,
      )
      patch(
        {
          items: nextItems,
          checkedIds: state.checkedIds.filter((cid) => cid !== id),
          busyAction: null,
          notice: `工单 ${item.externalId} 已加入 Todo 跟踪（Task #${res.taskId}）`,
        },
        true,
      )
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      patch({ busyAction: null, error: `加入 Todo 失败：${msg}` })
      throw err
    }
  }

  /**
   * 批量将多选的工作单加入 `todo-web` 跟踪
   */
  async function batchEnqueueToTodo(
    ids?: string[],
  ): Promise<Array<{ id: string; taskId: string }>> {
    if (!host.enqueueTodoTask) {
      const msg = '组合根未注入 Todo 模块能力 (host.enqueueTodoTask)'
      patch({ error: msg })
      throw new Error(msg)
    }
    const targetIds =
      ids && ids.length > 0
        ? ids
        : state.checkedIds.length > 0
          ? state.checkedIds
          : state.items.filter((x) => x.status === 'pending').map((x) => x.id)

    const results: Array<{ id: string; taskId: string }> = []
    for (const id of targetIds) {
      const item = state.items.find((x) => x.id === id)
      if (!item) continue
      const res = await enqueueItemToTodo(id)
      results.push({ id, taskId: res.taskId })
    }
    patch(
      {
        checkedIds: [],
        notice: `已批量将 ${results.length} 条外部工单加入 Todo 跟踪`,
      },
      true,
    )
    return results
  }

  /**
   * 将工作单直接转交 `router-web`（或携带已关联的 todoTaskId 转交）
   */
  async function routeItemToRouter(
    id: string,
    explicitTodoTaskId?: string | null,
  ): Promise<{ ticketId: string }> {
    if (!host.routeTrigger) {
      const msg = '组合根未注入 Router 模块能力 (host.routeTrigger)'
      patch({ error: msg })
      throw new Error(msg)
    }
    const item = state.items.find((x) => x.id === id)
    if (!item) {
      const msg = `工单 ${id} 不存在`
      patch({ error: msg })
      throw new Error(msg)
    }

    patch({ busyAction: `route:${id}`, error: null })
    try {
      const todoTaskId = explicitTodoTaskId ?? item.linkedTodoTaskId ?? null
      const res = await host.routeTrigger({
        sourceId: item.externalId,
        title: item.title,
        rawBody: item.rawBody,
        priority: item.priority,
        tags: item.tags,
        projectName: item.projectName || null,
        locationUri: item.locationUri || null,
        todoTaskId,
      })

      const nextItems = state.items.map((x) =>
        x.id === id
          ? {
              ...x,
              status: 'routed' as TriggerItemStatus,
              linkedTodoTaskId: todoTaskId ?? x.linkedTodoTaskId,
              linkedRouterTicketId: res.ticketId,
            }
          : x,
      )
      patch(
        {
          items: nextItems,
          checkedIds: state.checkedIds.filter((cid) => cid !== id),
          busyAction: null,
          notice: `工单 ${item.externalId} 已送入 Router 把关台（Ticket #${res.ticketId}）`,
        },
        true,
      )
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      patch({ busyAction: null, error: `转交 Router 失败：${msg}` })
      throw err
    }
  }

  /**
   * 一键「加入 Todo 并立即转交 Router」：先在 todo-web 建档拿 taskId，再带 taskId 送进 router-web
   */
  async function enqueueAndRouteItem(
    id: string,
  ): Promise<{ taskId: string; ticketId: string }> {
    const item = state.items.find((x) => x.id === id)
    if (!item) {
      throw new Error(`工单 ${id} 不存在`)
    }
    let taskId = item.linkedTodoTaskId
    if (!taskId) {
      const todoRes = await enqueueItemToTodo(id)
      taskId = todoRes.taskId
    }
    const routeRes = await routeItemToRouter(id, taskId)
    return { taskId, ticketId: routeRes.ticketId }
  }

  /**
   * 忽略或恢复工单状态
   */
  function setItemStatus(id: string, status: TriggerItemStatus) {
    const item = state.items.find((x) => x.id === id)
    if (!item) return
    const nextItems = state.items.map((x) => (x.id === id ? { ...x, status } : x))
    patch(
      {
        items: nextItems,
        checkedIds: state.checkedIds.filter((cid) => cid !== id),
        notice:
          status === 'ignored'
            ? `已忽略外部工单 ${item.externalId}`
            : `已将外部工单 ${item.externalId} 恢复为 ${status}`,
      },
      true,
    )
  }

  return {
    getState: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    getFilteredItems,
    selectItem,
    setStatusFilter,
    setKindFilter,
    setSearchQuery,
    setNotice,
    clearError,
    toggleChecked,
    setCheckedIds,
    updateItemCalibration,
    ingestExternalItem,
    syncAdapters,
    syncGithubAdapters,
    connectGithubTarget,
    toggleAdapterEnabled,
    updateAdapter,
    addCustomAdapter,
    enqueueItemToTodo,
    batchEnqueueToTodo,
    routeItemToRouter,
    enqueueAndRouteItem,
    setItemStatus,
  }
}

export type TriggerController = ReturnType<typeof createTriggerController>

const TriggerContext = createContext<TriggerController | null>(null)

export function TriggerProvider({
  controller,
  children,
}: {
  controller: TriggerController
  children: ReactNode
}) {
  return <TriggerContext.Provider value={controller}>{children}</TriggerContext.Provider>
}

export function useTriggerStore() {
  const controller = useContext(TriggerContext)
  if (!controller) {
    throw new Error('useTriggerStore 必须在 TriggerProvider 内部调用')
  }
  const snap = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  )
  return {
    ...snap,
    controller,
  }
}
