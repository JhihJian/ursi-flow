import { create } from 'zustand'
import { ApiClientError, isBinaryImageName, keyName, keySegments } from './api.ts'
import type { WorkspaceApi } from './api.ts'

export interface EditorEntry {
  status: 'loading' | 'ready' | 'error'
  draft: string
  /** 打开时基线，保存携带做乐观锁。 */
  mtime: number
  dirty: boolean
  /** 保存遇 409 后置位；提供覆盖保存 / 放弃两条路。 */
  conflict?: boolean
  /** 外部重读或放弃修改时递增，驱动非受控编辑器（如 ProseMirror）重挂载。 */
  reloadVersion?: number
  error?: string
}

interface EditorState {
  editors: Record<string, EditorEntry>
  /** 已打开文件 key 顺序，供标签切换与关闭回退使用。 */
  openOrder: string[]
  /** 当前激活查看的文件 key（脱离外壳全局 selection，避免与主模块选中冲突）。 */
  activeFileKey: string | null
  openFile: (api: WorkspaceApi, key: string) => Promise<void>
  refreshFile: (api: WorkspaceApi, key: string, options?: { minIntervalMs?: number }) => Promise<void>
  refreshOpenFiles: (api: WorkspaceApi) => Promise<void>
  setActiveFile: (key: string | null) => void
  closeFile: (key: string) => void
  /** workspace 被移除时批量关闭它的全部文件视图。 */
  closeWorkspaceFiles: (workspaceId: string) => void
  updateDraft: (key: string, value: string) => void
  save: (api: WorkspaceApi, key: string, overwrite?: boolean) => Promise<void>
  discard: (key: string) => Promise<void>
  clearFileError: (key: string) => void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const lastCheckedAt = new Map<string, number>()
const inflightRefresh = new Map<string, Promise<void>>()

export const useEditorStore = create<EditorState>((set, get) => ({
  editors: {},
  openOrder: [],
  activeFileKey: null,

  setActiveFile: (key) => {
    set({ activeFileKey: key })
    if (!key || !injectedApi) return
    const entry = get().editors[key]
    if (entry?.status === 'ready' && !entry.dirty && !entry.conflict) {
      void get().refreshFile(injectedApi, key, { minIntervalMs: 1500 })
    }
  },

  openFile: async (api, key) => {
    const existing = get().editors[key]
    if (isBinaryImageName(keyName(key))) {
      set((current) => ({
        activeFileKey: key,
        openOrder: current.openOrder.includes(key) ? current.openOrder : [...current.openOrder, key],
        editors: existing?.status === 'ready'
          ? current.editors
          : {
              ...current.editors,
              [key]: {
                status: 'ready',
                draft: '',
                mtime: Date.now(),
                dirty: false,
                reloadVersion: (current.editors[key]?.reloadVersion ?? 0) + 1,
              },
            },
      }))
      return
    }
    set((current) => ({
      activeFileKey: key,
      openOrder: current.openOrder.includes(key) ? current.openOrder : [...current.openOrder, key],
      editors: existing?.status === 'ready' && !existing.conflict
        ? current.editors
        : {
            ...current.editors,
            [key]: existing?.status === 'ready'
              ? existing
              : { status: 'loading', draft: '', mtime: 0, dirty: false },
          },
    }))
    if (existing?.status === 'ready' && !existing.conflict) {
      if (!existing.dirty) {
        void get().refreshFile(api, key, { minIntervalMs: 1500 })
      }
      return
    }
    try {
      const { workspaceId, path } = keySegments(key)
      const result = await api.read(workspaceId, path)
      lastCheckedAt.set(key, Date.now())
      set((current) => ({
        editors: {
          ...current.editors,
          [key]: {
            status: 'ready',
            draft: result.content,
            mtime: result.mtime,
            dirty: false,
            reloadVersion: (current.editors[key]?.reloadVersion ?? 0) + 1,
          },
        },
      }))
    } catch (error) {
      set((current) => ({
        editors: {
          ...current.editors,
          [key]: { status: 'error', draft: '', mtime: 0, dirty: false, error: messageOf(error) },
        },
      }))
    }
  },

  refreshFile: async (api, key, options) => {
    if (isBinaryImageName(keyName(key))) return
    const entry = get().editors[key]
    if (!entry || entry.status !== 'ready' || entry.dirty || entry.conflict) return

    const minIntervalMs = options?.minIntervalMs ?? 0
    if (minIntervalMs > 0) {
      const last = lastCheckedAt.get(key) ?? 0
      if (Date.now() - last < minIntervalMs) return
    }

    const existingPromise = inflightRefresh.get(key)
    if (existingPromise) return existingPromise

    const task = (async () => {
      try {
        const { workspaceId, path } = keySegments(key)
        const result = await api.read(workspaceId, path)
        lastCheckedAt.set(key, Date.now())
        set((current) => {
          const latest = current.editors[key]
          // 异步返回期间若已关闭、被编辑成脏状态或进入冲突，则放弃覆盖。
          if (!latest || latest.status !== 'ready' || latest.dirty || latest.conflict) {
            return current
          }
          if (latest.mtime === result.mtime && latest.draft === result.content) {
            return current
          }
          return {
            editors: {
              ...current.editors,
              [key]: {
                ...latest,
                draft: result.content,
                mtime: result.mtime,
                dirty: false,
                error: undefined,
                reloadVersion: (latest.reloadVersion ?? 0) + 1,
              },
            },
          }
        })
      } catch {
        // 静默重检失败不打断当前阅读，更新时间避免失败后高频重试。
        lastCheckedAt.set(key, Date.now())
      } finally {
        inflightRefresh.delete(key)
      }
    })()

    inflightRefresh.set(key, task)
    return task
  },

  refreshOpenFiles: async (api) => {
    const keys = get().openOrder
    await Promise.all(keys.map((key) => get().refreshFile(api, key)))
  },

  closeFile: (key) => {
    lastCheckedAt.delete(key)
    set((current) => {
      const editors = { ...current.editors }
      delete editors[key]
      const openOrder = current.openOrder.filter((item) => item !== key)
      const activeFileKey =
        current.activeFileKey === key ? (openOrder[openOrder.length - 1] ?? null) : current.activeFileKey
      return { editors, openOrder, activeFileKey }
    })
  },

  closeWorkspaceFiles: (workspaceId) => {
    set((current) => {
      const editors: Record<string, EditorEntry> = {}
      for (const [key, entry] of Object.entries(current.editors)) {
        if (keySegments(key).workspaceId !== workspaceId) {
          editors[key] = entry
        } else {
          lastCheckedAt.delete(key)
        }
      }
      const openOrder = current.openOrder.filter((key) => keySegments(key).workspaceId !== workspaceId)
      const activeFileKey =
        current.activeFileKey && keySegments(current.activeFileKey).workspaceId === workspaceId
          ? (openOrder[openOrder.length - 1] ?? null)
          : current.activeFileKey
      return { editors, openOrder, activeFileKey }
    })
  },

  updateDraft: (key, value) => {
    set((current) => {
      const entry = current.editors[key]
      if (!entry) return current
      return { editors: { ...current.editors, [key]: { ...entry, draft: value, dirty: true, error: undefined } } }
    })
  },

  save: async (api, key, overwrite = false) => {
    if (isBinaryImageName(keyName(key))) return
    const entry = get().editors[key]
    if (!entry || entry.status !== 'ready') return
    try {
      const { workspaceId, path } = keySegments(key)
      const result = await api.write(workspaceId, path, entry.draft, {
        expectMtime: entry.mtime,
        overwrite,
      })
      lastCheckedAt.set(key, Date.now())
      set((current) => ({
        editors: {
          ...current.editors,
          [key]: {
            ...current.editors[key]!,
            draft: entry.draft,
            mtime: result.mtime,
            dirty: false,
            conflict: undefined,
            error: undefined,
          },
        },
      }))
      saveListener?.(workspaceId)
    } catch (error) {
      if (error instanceof ApiClientError && error.code === 'conflict') {
        set((current) => ({
          editors: { ...current.editors, [key]: { ...current.editors[key]!, conflict: true } },
        }))
        return
      }
      set((current) => ({
        editors: { ...current.editors, [key]: { ...current.editors[key]!, error: messageOf(error) } },
      }))
    }
  },

  discard: async (key) => {
    // 放弃修改：重新拉取服务端内容。
    const entry = get().editors[key]
    if (!entry) return
    set((current) => ({
      editors: { ...current.editors, [key]: { ...current.editors[key]!, conflict: undefined, status: 'loading' } },
    }))
    const { workspaceId, path } = keySegments(key)
    try {
      const result = await getApiOf().read(workspaceId, path)
      lastCheckedAt.set(key, Date.now())
      set((current) => ({
        editors: {
          ...current.editors,
          [key]: {
            status: 'ready',
            draft: result.content,
            mtime: result.mtime,
            dirty: false,
            reloadVersion: (current.editors[key]?.reloadVersion ?? 0) + 1,
          },
        },
      }))
    } catch (error) {
      set((current) => ({
        editors: { ...current.editors, [key]: { ...current.editors[key]!, status: 'error', error: messageOf(error) } },
      }))
    }
  },

  clearFileError: (key) => {
    set((current) => {
      const entry = current.editors[key]
      if (!entry?.error) return current
      return { editors: { ...current.editors, [key]: { ...entry, error: undefined } } }
    })
  },
}))

// discard 需要发请求；api 实例由模块注入，避免重复构造。
let injectedApi: WorkspaceApi | null = null
export function injectEditorApi(api: WorkspaceApi): void {
  injectedApi = api
}
function getApiOf(): WorkspaceApi {
  if (!injectedApi) throw new Error('editor api 未注入')
  return injectedApi
}

// 保存成功后通知 git-store 刷新快照；由模块层注入避免依赖环。
let saveListener: ((workspaceId: string) => void) | null = null
export function registerGitSaveListener(fn: (workspaceId: string) => void): void {
  saveListener = fn
}
