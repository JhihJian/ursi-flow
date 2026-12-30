import { create } from 'zustand'
import { childOf, parse, type Location } from '@ursi/location'
import type { TerminalHostBindings } from '@ursi/workspace-shell'
import { ApiClientError, WorkspaceApi, keyAppend, keyName, keySegments, keyToParent, makeKey } from './api.ts'
import type { EntryDto, WorkspaceInfo } from './api.ts'
import { readFollowEnabled, saveFollowEnabled } from './follow-path.ts'

/**
 * 宿主注入的能力：组合根决定接哪些模块，fs-web 自己不 import 任何兄弟模块。
 * 只有「在此打开终端」一项，本机位置不显示该入口。
 */
export type FsHostBindings = TerminalHostBindings

/** 外部模块同步过来的目标位置。 */
export interface FollowTarget {
  /** 目标目录（位置 URI 或本机路径简写）。 */
  uri: string
  /** 来源模块标识（例如 'tmux' | 'todo'）。 */
  source?: string
  /** 来源摘要（例如项目名或设备:会话）。 */
  label?: string
}

export interface DirState {
  entries: EntryDto[]
  status: 'idle' | 'loading' | 'ready' | 'error'
  error?: string
  /** 操作后置位；刷新或重取时清除。 */
  stale?: boolean
}

export interface OpenDir {
  key: string
  depth: number
}

interface TreeState {
  api: WorkspaceApi
  /** 宿主注入的跨模块能力，由 FsScope 在挂载时写入。 */
  host: FsHostBindings
  workspaces: WorkspaceInfo[]
  workspaceError?: string
  activeWorkspaceId: string | null
  dirs: Record<string, DirState>
  openDirs: OpenDir[]
  selectedDirKey: string | null
  lastError: string | null
  /** 面板当前是否展开可见（右侧常驻栏折叠时为 false，不主动发跟随请求）。 */
  panelVisible: boolean
  /** 当前停靠方位（影响跨模块打开文件时激活伴随面板还是全局选中）。 */
  dock: 'left' | 'right'
  /** 是否开启自动跟随当前活动模块的路径。 */
  followEnabled: boolean
  /** 外部模块最近一次同步过来的目标。 */
  followTarget: FollowTarget | null
  followLoading: boolean
  followError: string | null

  loadWorkspaces: () => Promise<void>
  selectWorkspace: (id: string | null) => void
  /** 运行时添加目录；成功后刷新清单并选中新 workspace。 */
  addWorkspace: (root: string) => Promise<string | null>
  /** 将当前临时跟随目录固定进持久化清单。 */
  pinWorkspace: (root: string) => Promise<void>
  /** 改显示名/说明；id 与 root 不变，FileKey 与展开状态无需迁移。 */
  renameWorkspace: (id: string, fields: { label?: string; description?: string }) => Promise<void>
  /** 从清单移除；返回被移除时是否是当前激活项（调用方负责清理编辑器与外壳选中）。 */
  removeWorkspace: (id: string) => Promise<boolean>
  toggleDir: (key: string) => Promise<void>
  reloadDir: (key: string) => Promise<void>
  refreshAll: () => Promise<void>
  selectDir: (key: string | null) => void
  /** 展开并选中指定路径（用于从外部链接跳转定位文件）。 */
  revealPath: (workspaceId: string, segments: string[]) => Promise<void>
  createDir: (parentKey: string, name: string) => Promise<boolean>
  createFile: (parentKey: string, name: string) => Promise<string | null>
  uploadFiles: (targetDirKey: string, files: File[]) => Promise<{ uploaded: number; failed: string[] }>
  downloadEntry: (key: string) => Promise<void>
  renameEntry: (key: string, newName: string) => Promise<void>
  removeEntry: (key: string) => Promise<void>
  setStaleAll: () => void
  clearError: () => void
  setApi: (api: WorkspaceApi) => void
  setHost: (host: FsHostBindings) => void
  setPanelVisible: (visible: boolean) => void
  setDock: (dock: 'left' | 'right') => void
  setFollowEnabled: (enabled: boolean) => void
  /** 外部模块被动同步目录；仅当面板可见且开启跟随时才请求服务端。 */
  syncLocation: (target: FollowTarget | null) => void
  /** 立即按临时跟随槽位打开目标目录（不写入 workspaces.json）。 */
  followTargetNow: (target: FollowTarget) => Promise<WorkspaceInfo | null>
  /** 把一次操作失败报到侧栏错误条（点击可关闭）。 */
  reportError: (message: string) => void
  /** 一个目录 FileKey 对应的位置：workspace root 位置 + 相对路径段。 */
  locationOf: (key: string) => Location | null
}

function messageOf(error: unknown): string {
  if (error instanceof ApiClientError) return error.message
  return error instanceof Error ? error.message : String(error)
}

function dirOf(dirs: Record<string, DirState>, key: string): DirState {
  return dirs[key] ?? { entries: [], status: 'idle' }
}

/** 判断 workspace 是否支持 git 视图：优先看服务端下发的 capabilities.git，缺省按 file provider 回退。 */
export function isGitCapable(workspaces: WorkspaceInfo[], id: string | null): id is string {
  if (id === null) return false
  const ws = workspaces.find((item) => item.id === id)
  if (!ws) return false
  return ws.capabilities ? ws.capabilities.git : ws.provider === 'file'
}

function refreshGitIfLocal(api: WorkspaceApi, workspaces: WorkspaceInfo[], id: string | null): void {
  if (isGitCapable(workspaces, id)) {
    void useGitRefreshOf().refresh(api, id)
  }
}

let remoteRefreshTimer: ReturnType<typeof setTimeout> | null = null

/** 远程目录自动刷新做 300ms 防抖，避免连续保存/操作打满 SSH 通道；本机仍立即刷新。 */
export function scheduleGitRefresh(api: WorkspaceApi, workspaces: WorkspaceInfo[], id: string | null): void {
  if (!isGitCapable(workspaces, id)) return
  const ws = workspaces.find((item) => item.id === id)
  if (ws?.provider !== 'ssh') {
    void useGitRefreshOf().refresh(api, id)
    return
  }
  if (remoteRefreshTimer !== null) clearTimeout(remoteRefreshTimer)
  remoteRefreshTimer = setTimeout(() => {
    remoteRefreshTimer = null
    void useGitRefreshOf().refresh(api, id)
  }, 300)
}

export interface TreeRowData {
  key: string
  depth: number
  kind: 'dir' | 'file'
  entry: EntryDto
  isOpen?: boolean
}

/**
 * 先序遍历：已展开目录产出自身行 + 子项行（子目录行仅当子目录已加载时才递归）。
 * 传入 rootKey 时即使根节点处于折叠态也会保留根行，避免点击根节点折叠后整棵树变空白。
 */
export function flattenOpen(
  openDirs: OpenDir[],
  dirs: Record<string, DirState>,
  rootKey?: string | null,
): TreeRowData[] {
  const rows: TreeRowData[] = []
  const openSet = new Set(openDirs.map((dir) => dir.key))

  const visit = (dirKey: string, depth: number): void => {
    const dir = dirs[dirKey]
    rows.push({ key: dirKey, depth, kind: 'dir', entry: { name: keyName(dirKey), type: 'dir', size: 0, mtime: 0 }, isOpen: openSet.has(dirKey) })
    if (!openSet.has(dirKey) || dir?.status !== 'ready') return
    for (const entry of dir.entries) {
      const childKey = keyAppend(dirKey, entry.name)
      if (entry.type === 'dir') {
        visit(childKey, depth + 1)
      } else {
        rows.push({ key: childKey, depth: depth + 1, kind: 'file', entry })
      }
    }
  }

  const roots = rootKey
    ? [rootKey]
    : openDirs.filter((dir) => !keyToParent(dir.key)).map((dir) => dir.key)
  for (const key of roots) {
    visit(key, 0)
  }
  return rows
}

function normalizedUriOf(root: string): string {
  try {
    return parse(root).uri
  } catch {
    return root
  }
}

let followSeq = 0
/** 已确认不存在的位置：终端停在被删或搬走的目录里时，别每帧都去问一次服务端。 */
const missingTargets = new Set<string>()
const ACTIVE_WORKSPACE_STORAGE_KEY = 'fs-web.activeWorkspaceId'

function readLastWorkspaceId(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)
  } catch {
    return null
  }
}

function saveLastWorkspaceId(id: string | null): void {
  try {
    if (id === null) window.localStorage.removeItem(ACTIVE_WORKSPACE_STORAGE_KEY)
    else window.localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, id)
  } catch {
    // 忽略受限环境存储失败。
  }
}

export const useTreeStore = create<TreeState>((set, get) => ({
  api: new WorkspaceApi('/api/fs-web'),
  host: {},
  workspaces: [],
  activeWorkspaceId: null,
  dirs: {},
  openDirs: [],
  selectedDirKey: null,
  lastError: null,
  panelVisible: true,
  dock: 'left',
  followEnabled: readFollowEnabled(),
  followTarget: null,
  followLoading: false,
  followError: null,

  loadWorkspaces: async () => {
    try {
      const workspaces = await get().api.workspaces()
      // 当前选中在新清单中消失（被其他页面移除或服务重启清空）时复位。
      const current = get().activeWorkspaceId
      const stillExists = current !== null && workspaces.some((workspace) => workspace.id === current)
      set({ workspaces, workspaceError: undefined })
      if (current !== null && !stillExists) {
        get().selectWorkspace(null)
      }
      if (get().activeWorkspaceId === null) {
        const lastId = readLastWorkspaceId()
        const remembered = lastId !== null && workspaces.some((workspace) => workspace.id === lastId && workspace.ready)
          ? lastId
          : null
        const target = remembered ?? workspaces.find((workspace) => workspace.ready)?.id ?? null
        if (target) get().selectWorkspace(target)
      }
    } catch (error) {
      set({ workspaceError: messageOf(error) })
    }
  },

  selectWorkspace: (id) => {
    if (get().activeWorkspaceId === id) return
    useGitRefreshOf().reset()
    saveLastWorkspaceId(id)
    if (id === null) {
      set({ activeWorkspaceId: null, dirs: {}, openDirs: [], selectedDirKey: null })
      return
    }
    const rootKey = makeKey(id, [])
    set({ activeWorkspaceId: id, dirs: {}, openDirs: [{ key: rootKey, depth: 0 }], selectedDirKey: null })
    void get().reloadDir(rootKey)
    refreshGitIfLocal(get().api, get().workspaces, id)
  },

  addWorkspace: async (root) => {
    try {
      const workspace = await get().api.addWorkspace(root)
      set((current) => ({
        // 同名条目可能已在其他页面添加过（或刚从临时跟随目录转正）：按 id 去重后重建列表。
        workspaces: [...current.workspaces.filter((item) => item.id !== workspace.id), workspace],
        workspaceError: undefined,
      }))
      get().selectWorkspace(workspace.id)
      return workspace.id
    } catch (error) {
      set({ workspaceError: messageOf(error) })
      return null
    }
  },

  pinWorkspace: async (root) => {
    const id = await get().addWorkspace(root)
    if (id !== null) {
      set({ followError: null })
    }
  },

  renameWorkspace: async (id, fields) => {
    try {
      const workspace = await get().api.renameWorkspace(id, fields)
      set((current) => ({
        workspaces: current.workspaces.map((item) => (item.id === id ? workspace : item)),
      }))
    } catch (error) {
      set({ lastError: messageOf(error) })
    }
  },

  removeWorkspace: async (id) => {
    const wasActive = get().activeWorkspaceId === id
    try {
      await get().api.removeWorkspace(id)
      const rest = get().workspaces.filter((workspace) => workspace.id !== id)
      set({ workspaces: rest })
      if (wasActive) get().selectWorkspace(rest.find((workspace) => workspace.ready)?.id ?? null)
    } catch (error) {
      set({ lastError: messageOf(error) })
    }
    return wasActive
  },

  reloadDir: async (key) => {
    set((current) => ({
      dirs: { ...current.dirs, [key]: { ...dirOf(current.dirs, key), status: 'loading', stale: false } },
    }))
    try {
      const { workspaceId, path } = keySegments(key)
      const { entries } = await get().api.list(workspaceId, path)
      set((current) => ({ dirs: { ...current.dirs, [key]: { entries, status: 'ready' } } }))
    } catch (error) {
      set((current) => ({
        dirs: { ...current.dirs, [key]: { ...dirOf(current.dirs, key), status: 'error', error: messageOf(error) } },
      }))
    }
  },

  toggleDir: async (key) => {
    const state = get()
    if (state.openDirs.some((dir) => dir.key === key)) {
      // 折叠：移除自身与全部后代（子孙的 segments 数组以自身为前缀）。
      const ancestor = JSON.parse(key) as string[]
      const isDescendant = (child: string): boolean => {
        const parts = JSON.parse(child) as string[]
        return parts.length > ancestor.length && ancestor.every((segment, index) => parts[index] === segment)
      }
      const kept = state.openDirs.filter((dir) => dir.key !== key && !isDescendant(dir.key))
      set({ openDirs: kept })
      return
    }
    // 展开：depth 取父目录深度 + 1（根为 0）。
    const parent = keyToParent(key)
    const parentDepth = parent
      ? (state.openDirs.find((dir) => dir.key === parent.parentKey)?.depth ?? 0)
      : -1
    set({ openDirs: [...state.openDirs, { key, depth: parentDepth + 1 }] })
    await get().reloadDir(key)
  },

  refreshAll: async () => {
    for (const dir of get().openDirs) await get().reloadDir(dir.key)
    refreshGitIfLocal(get().api, get().workspaces, get().activeWorkspaceId)
    await refreshOpenFilesListener?.(get().api)
  },

  selectDir: (key) => set({ selectedDirKey: key }),

  revealPath: async (workspaceId, segments) => {
    if (segments.length === 0) return
    const ancestors = segments.slice(0, -1)
    let currentKey = makeKey(workspaceId, [])
    const toEnsure: OpenDir[] = [{ key: currentKey, depth: 0 }]
    for (let index = 0; index < ancestors.length; index += 1) {
      currentKey = keyAppend(currentKey, ancestors[index]!)
      toEnsure.push({ key: currentKey, depth: index + 1 })
    }
    set((state) => {
      const existing = new Set(state.openDirs.map((dir) => dir.key))
      const added = toEnsure.filter((dir) => !existing.has(dir.key))
      return {
        openDirs: added.length > 0 ? [...state.openDirs, ...added] : state.openDirs,
        selectedDirKey: makeKey(workspaceId, segments),
      }
    })
    for (const dir of toEnsure) {
      if (get().dirs[dir.key]?.status !== 'ready') {
        await get().reloadDir(dir.key)
      }
    }
  },

  createDir: async (parentKey, name) => {
    try {
      const { workspaceId, path } = keySegments(parentKey)
      await get().api.mkdir(workspaceId, [...path, name])
      if (!get().openDirs.some((dir) => dir.key === parentKey)) {
        await get().toggleDir(parentKey)
      } else {
        await get().reloadDir(parentKey)
      }
      scheduleGitRefresh(get().api, get().workspaces, workspaceId)
      return true
    } catch (error) {
      set({ lastError: messageOf(error) })
      return false
    }
  },

  createFile: async (parentKey, name) => {
    try {
      const { workspaceId, path } = keySegments(parentKey)
      const fileSegments = [...path, name]
      await get().api.write(workspaceId, fileSegments, '', { overwrite: false })
      if (!get().openDirs.some((dir) => dir.key === parentKey)) {
        await get().toggleDir(parentKey)
      } else {
        await get().reloadDir(parentKey)
      }
      scheduleGitRefresh(get().api, get().workspaces, workspaceId)
      const fileKey = makeKey(workspaceId, fileSegments)
      set({ selectedDirKey: fileKey })
      return fileKey
    } catch (error) {
      set({ lastError: messageOf(error) })
      return null
    }
  },

  uploadFiles: async (targetDirKey, files) => {
    if (files.length === 0) return { uploaded: 0, failed: [] }
    const { workspaceId, path } = keySegments(targetDirKey)
    let uploaded = 0
    const failed: string[] = []
    for (const file of files) {
      try {
        await get().api.upload(workspaceId, [...path, file.name], file, { overwrite: false })
        uploaded += 1
      } catch (error) {
        failed.push(`${file.name}：${messageOf(error)}`)
      }
    }
    if (uploaded > 0) {
      if (!get().openDirs.some((dir) => dir.key === targetDirKey)) {
        await get().toggleDir(targetDirKey)
      } else {
        await get().reloadDir(targetDirKey)
      }
      scheduleGitRefresh(get().api, get().workspaces, workspaceId)
    }
    if (failed.length > 0) {
      set({ lastError: `上传失败：\n${failed.join('\n')}` })
    }
    return { uploaded, failed }
  },

  downloadEntry: async (key) => {
    try {
      const { workspaceId, path } = keySegments(key)
      const { filename, blob } = await get().api.download(workspaceId, path)
      const url = URL.createObjectURL(blob)
      try {
        const link = document.createElement('a')
        link.href = url
        link.download = filename
        link.style.display = 'none'
        document.body.appendChild(link)
        link.click()
        document.body.removeChild(link)
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
    } catch (error) {
      set({ lastError: messageOf(error) })
    }
  },

  renameEntry: async (key, newName) => {
    const parent = keyToParent(key)
    if (!parent) return
    try {
      const { workspaceId, path } = keySegments(key)
      await get().api.rename(workspaceId, path, newName)
      // 迁移展开缓存：目录改名后自身与后代的 key 全部前缀替换，深度不变。
      const parts = JSON.parse(key) as string[]
      const renamed = JSON.stringify([...parts.slice(0, -1), newName])
      const remap = (candidate: string): string => {
        const segment = JSON.parse(candidate) as string[]
        const isSelfOrBelow =
          segment.length >= parts.length && parts.every((part, index) => segment[index] === part)
        if (!isSelfOrBelow) return candidate
        return JSON.stringify([...segment.slice(0, parts.length - 1), newName, ...segment.slice(parts.length)])
      }
      set((current) => ({
        openDirs: current.openDirs.map((dir) => ({ key: remap(dir.key), depth: dir.depth })),
        dirs: Object.fromEntries(
          Object.entries(current.dirs).map(([dirKey, dir]) => [remap(dirKey), dir]),
        ),
        selectedDirKey: current.selectedDirKey ? remap(current.selectedDirKey) : null,
      }))
      await get().reloadDir(parent.parentKey)
      scheduleGitRefresh(get().api, get().workspaces, workspaceId)
    } catch (error) {
      set({ lastError: messageOf(error) })
    }
  },

  removeEntry: async (key) => {
    const parent = keyToParent(key)
    if (!parent) return
    try {
      const { workspaceId, path } = keySegments(key)
      await get().api.delete(workspaceId, path)
      await get().reloadDir(parent.parentKey)
      scheduleGitRefresh(get().api, get().workspaces, workspaceId)
    } catch (error) {
      set({ lastError: messageOf(error) })
    }
  },

  setStaleAll: () => {
    const dirs = get().dirs
    const next: Record<string, DirState> = {}
    for (const [key, dir] of Object.entries(dirs)) {
      next[key] = dir.status === 'ready' ? { ...dir, stale: true } : dir
    }
    set({ dirs: next })
  },

  clearError: () => set({ lastError: null }),

  /** 模块工厂注入宿主配置的 apiBaseUrl。 */
  setApi: (api) => {
    set({ api })
    // 编辑器 discard 走注入实例。
    injectEditorApiOf(api)
  },

  setHost: (host) => set({ host }),

  setPanelVisible: (visible) => {
    const previous = get().panelVisible
    if (previous === visible) return
    set({ panelVisible: visible })
    if (visible && get().followEnabled && get().followTarget) {
      void get().followTargetNow(get().followTarget!)
    }
  },

  setDock: (dock) => {
    if (get().dock !== dock) set({ dock })
  },

  setFollowEnabled: (enabled) => {
    saveFollowEnabled(enabled)
    set({ followEnabled: enabled, followError: null })
    if (enabled && get().panelVisible && get().followTarget) {
      void get().followTargetNow(get().followTarget!)
    }
  },

  syncLocation: (target) => {
    const prev = get().followTarget
    if (
      prev?.uri === target?.uri &&
      prev?.source === target?.source &&
      prev?.label === target?.label
    ) {
      return
    }
    set({ followTarget: target, followError: null })
    if (!target || !get().followEnabled || !get().panelVisible) return
    void get().followTargetNow(target)
  },

  followTargetNow: async (target) => {
    const seq = ++followSeq
    const targetUri = normalizedUriOf(target.uri)
    const active = get().workspaces.find((item) => item.id === get().activeWorkspaceId)
    if (active && normalizedUriOf(active.root) === targetUri) {
      set({ followError: null, followLoading: false })
      return active
    }
    const localMatch = get().workspaces.find(
      (item) => !item.ephemeral && normalizedUriOf(item.root) === targetUri,
    )
    if (localMatch) {
      set({ followError: null, followLoading: false })
      get().selectWorkspace(localMatch.id)
      return localMatch
    }

    if (missingTargets.has(targetUri)) {
      set({ followLoading: false, followError: null })
      return null
    }

    set({ followLoading: true, followError: null })
    try {
      const workspace = await get().api.followWorkspace(target.uri, target.label)
      missingTargets.delete(targetUri)
      if (seq !== followSeq) return null
      const replacedEphemerals = get().workspaces.filter(
        (item) => item.ephemeral && item.id !== workspace.id,
      )
      for (const old of replacedEphemerals) {
        ephemeralCloseListener?.(old.id)
      }
      set((current) => ({
        workspaces: [
          ...current.workspaces.filter((item) => !item.ephemeral && item.id !== workspace.id),
          workspace,
        ],
        followLoading: false,
        followError: null,
      }))
      get().selectWorkspace(workspace.id)
      return workspace
    } catch (error) {
      if (seq !== followSeq) return null
      // 目标目录已不存在（终端停在已删除或搬走的目录里）：这不是错误，
      // 外部模块同步过来的位置只是「想跟到那儿」，跟不到就留在原处，
      // 也不要在侧栏弹一条用户无从处理的错误。
      if (error instanceof ApiClientError && error.code === 'not_found') {
        missingTargets.add(targetUri)
        set({ followLoading: false, followError: null })
        return null
      }
      set({ followLoading: false, followError: messageOf(error) })
      return null
    }
  },

  reportError: (message) => set({ lastError: message }),

  locationOf: (key) => {
    const { workspaceId, path } = keySegments(key)
    const workspace = get().workspaces.find((item) => item.id === workspaceId)
    if (!workspace) return null
    return path.reduce((loc, name) => childOf(loc, name), parse(workspace.root))
  },
}))

/**
 * 解析当前 fs-web 选中的目录位置 URI：
 * - 侧边栏折叠（panelVisible 为 false）时选中目录状态不生效，返回 null；
 * - 只由目录和设备选中面板的激活 workspace 决定，取该 workspace 根目录；
 * - 文件树侧面板内的节点选中（selectedDirKey）不影响全局位置上下文；
 * - 无激活 workspace 时返回 null。
 */
export function resolveSelectedLocationUri(
  state: Pick<TreeState, 'activeWorkspaceId' | 'panelVisible' | 'locationOf'>,
): string | null {
  const { activeWorkspaceId, panelVisible, locationOf } = state
  if (!panelVisible || !activeWorkspaceId) return null

  return locationOf(makeKey(activeWorkspaceId, []))?.uri ?? null
}

export { useGitRefreshOf }

// 避免 tree-store 直接依赖 editor-store 造成环：用注入回调。
let editorApiInjector: ((api: WorkspaceApi) => void) | null = null
export function registerEditorApiInjector(fn: (api: WorkspaceApi) => void): void {
  editorApiInjector = fn
}
function injectEditorApiOf(api: WorkspaceApi): void {
  editorApiInjector?.(api)
}

// 同理，git-store 的 refresh 由模块层注入，避免模块依赖环。
interface GitRefreshLike {
  refresh: (api: WorkspaceApi, workspaceId: string) => Promise<void>
  reset: () => void
}
let gitRefresh: GitRefreshLike | null = null
export function registerGitRefresh(fn: GitRefreshLike): void {
  gitRefresh = fn
}
function useGitRefreshOf(): GitRefreshLike {
  if (!gitRefresh) throw new Error('git refresh 未注入')
  return gitRefresh
}

let ephemeralCloseListener: ((workspaceId: string) => void) | null = null
export function registerEphemeralWorkspaceCloseListener(fn: (workspaceId: string) => void): void {
  ephemeralCloseListener = fn
}

let refreshOpenFilesListener: ((api: WorkspaceApi) => Promise<void>) | null = null
export function registerRefreshOpenFilesListener(fn: (api: WorkspaceApi) => Promise<void>): void {
  refreshOpenFilesListener = fn
}
