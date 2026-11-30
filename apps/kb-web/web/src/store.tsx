import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { buildRevisePrompt, buildTidyPrompt } from './annotations'
import { createKbApiClient, type KbApiClient } from './api'
import type {
  KbAgentTarget,
  KbAnnotation,
  KbAnnotationType,
  KbEntryDetail,
  KbModuleHost,
  KbOverviewResponse,
} from './types'

export type KbViewTab = 'diff' | 'read' | 'edit' | 'history'

interface KbStoreState {
  overview: KbOverviewResponse | null
  loading: boolean
  error: string | null
  notice: string | null
  selectedPath: string | null
  entryDetail: KbEntryDetail | null
  entryLoading: boolean
  activeTab: KbViewTab
  busyAction: string | null
  annotationsByPath: Record<string, KbAnnotation[]>
  agentTarget: KbAgentTarget
}

function loadSavedAgentTarget(storageKey: string): KbAgentTarget {
  try {
    const raw = localStorage.getItem(`${storageKey}.agentTarget.v1`)
    return raw === 'agy' || raw === 'pi' ? raw : 'pi'
  } catch {
    return 'pi'
  }
}

function saveAgentTarget(storageKey: string, target: KbAgentTarget): void {
  try {
    localStorage.setItem(`${storageKey}.agentTarget.v1`, target)
  } catch {
    // 忽略无痕窗口或配额限制
  }
}

function loadSavedAnnotations(storageKey: string): Record<string, KbAnnotation[]> {
  try {
    const raw = localStorage.getItem(`${storageKey}.annotations.v1`)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, KbAnnotation[]>
  } catch {
    return {}
  }
}

function saveAnnotationsToStorage(
  storageKey: string,
  map: Record<string, KbAnnotation[]>,
): void {
  try {
    localStorage.setItem(`${storageKey}.annotations.v1`, JSON.stringify(map))
  } catch {
    // 忽略无痕窗口或配额限制
  }
}

export function createKbController(
  apiBaseUrl: string,
  storageKey: string,
  host: KbModuleHost,
) {
  const api: KbApiClient = createKbApiClient(apiBaseUrl)
  const listeners = new Set<() => void>()

  let state: KbStoreState = {
    overview: null,
    loading: false,
    error: null,
    notice: null,
    selectedPath: null,
    entryDetail: null,
    entryLoading: false,
    activeTab: 'read',
    busyAction: null,
    annotationsByPath: loadSavedAnnotations(storageKey),
    agentTarget: loadSavedAgentTarget(storageKey),
  }

  let entryReqGen = 0

  function emit() {
    for (const fn of listeners) fn()
  }

  function patch(partial: Partial<KbStoreState>) {
    state = { ...state, ...partial }
    emit()
  }

  async function refreshOverview(keepSelection = true): Promise<KbOverviewResponse | null> {
    patch({ loading: true, error: null })
    try {
      const overview = await api.getOverview()
      patch({ overview, loading: false })
      if (keepSelection && state.selectedPath) {
        const stillExists =
          overview.pendingChanges.some((p) => p.path === state.selectedPath) ||
          overview.headEntries.some((e) => e.path === state.selectedPath)
        if (stillExists) {
          await selectEntry(state.selectedPath, { preserveTab: true })
        } else {
          patch({ selectedPath: null, entryDetail: null })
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

  async function selectEntry(
    path: string | null,
    opts?: { preserveTab?: boolean; preferTab?: KbViewTab },
  ): Promise<void> {
    if (!path) {
      patch({ selectedPath: null, entryDetail: null, entryLoading: false })
      return
    }
    const myGen = ++entryReqGen
    patch({ selectedPath: path, entryLoading: true, error: null })
    try {
      const detail = await api.getEntry(path)
      if (myGen !== entryReqGen) return
      let nextTab = state.activeTab
      if (opts?.preferTab) {
        nextTab = opts.preferTab
      } else if (!opts?.preserveTab) {
        nextTab = detail.working ? 'diff' : 'read'
      } else if (nextTab === 'diff' && !detail.working) {
        nextTab = 'read'
      }
      patch({
        entryDetail: detail,
        entryLoading: false,
        activeTab: nextTab,
      })
    } catch (err) {
      if (myGen !== entryReqGen) return
      patch({
        entryLoading: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  function setActiveTab(tab: KbViewTab) {
    patch({ activeTab: tab })
  }

  function setNotice(notice: string | null) {
    patch({ notice })
  }

  function clearError() {
    patch({ error: null })
  }

  function addAnnotation(input: {
    path: string
    type: KbAnnotationType
    quote: string
    comment?: string
    lineStart: number
    lineEnd: number
  }) {
    const ann: KbAnnotation = {
      id: `ann_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      path: input.path,
      type: input.type,
      quote: input.quote,
      comment: input.comment?.trim() || undefined,
      lineStart: input.lineStart,
      lineEnd: input.lineEnd,
      createdAt: Date.now(),
    }
    const existing = state.annotationsByPath[input.path] ?? []
    const nextMap = {
      ...state.annotationsByPath,
      [input.path]: [...existing, ann],
    }
    saveAnnotationsToStorage(storageKey, nextMap)
    patch({ annotationsByPath: nextMap })
  }

  function removeAnnotation(path: string, id: string) {
    const existing = state.annotationsByPath[path] ?? []
    const filtered = existing.filter((a) => a.id !== id)
    const nextMap = { ...state.annotationsByPath }
    if (filtered.length > 0) {
      nextMap[path] = filtered
    } else {
      delete nextMap[path]
    }
    saveAnnotationsToStorage(storageKey, nextMap)
    patch({ annotationsByPath: nextMap })
  }

  function clearAnnotations(path: string) {
    if (!state.annotationsByPath[path]) return
    const nextMap = { ...state.annotationsByPath }
    delete nextMap[path]
    saveAnnotationsToStorage(storageKey, nextMap)
    patch({ annotationsByPath: nextMap })
  }

  async function approveEntry(path: string, message?: string): Promise<boolean> {
    patch({ busyAction: 'approve', error: null, notice: null })
    try {
      await api.approveChanges(path, message)
      clearAnnotations(path)
      const overview = await api.getOverview()
      const stillInHead = overview.headEntries.some((h) => h.path === path)
      patch({
        overview,
        busyAction: null,
        notice: `已 Approve 入库：${path}`,
      })
      if (stillInHead) {
        await selectEntry(path, { preferTab: 'read' })
      } else {
        patch({ selectedPath: null, entryDetail: null })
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

  async function discardEntry(path: string): Promise<boolean> {
    patch({ busyAction: 'discard', error: null, notice: null })
    try {
      await api.discardChanges(path)
      clearAnnotations(path)
      const overview = await api.getOverview()
      const existsInHead = overview.headEntries.some((h) => h.path === path)
      patch({
        overview,
        busyAction: null,
        notice: `已丢弃未入库变更：${path}`,
      })
      if (existsInHead) {
        await selectEntry(path, { preferTab: 'read' })
      } else {
        patch({ selectedPath: null, entryDetail: null })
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

  async function saveEntryContent(input: {
    path: string
    content: string
    commit?: boolean
    message?: string
  }): Promise<boolean> {
    patch({ busyAction: input.commit ? 'save-commit' : 'save-draft', error: null, notice: null })
    try {
      const detail = await api.saveEntry(input)
      const overview = await api.getOverview()
      if (input.commit) clearAnnotations(input.path)
      patch({
        overview,
        selectedPath: detail.path,
        entryDetail: detail,
        activeTab: detail.working ? 'diff' : 'read',
        busyAction: null,
        notice: input.commit ? `已保存并入库：${detail.path}` : `已写入工作区待审：${detail.path}`,
      })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  async function deleteEntryPath(path: string, commit = false): Promise<boolean> {
    patch({ busyAction: 'delete', error: null, notice: null })
    try {
      await api.deleteEntry(path, commit)
      clearAnnotations(path)
      const overview = await api.getOverview()
      const stillPending = overview.pendingChanges.some((p) => p.path === path)
      patch({
        overview,
        busyAction: null,
        notice: commit ? `已删除并提交：${path}` : `已在工作区标记删除：${path}`,
      })
      if (stillPending) {
        await selectEntry(path, { preferTab: 'diff' })
      } else {
        patch({ selectedPath: null, entryDetail: null })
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

  function setAgentTarget(target: KbAgentTarget) {
    saveAgentTarget(storageKey, target)
    patch({ agentTarget: target })
  }

  async function runAgentInstruct(instruct: string, cwd: string): Promise<void> {
    if (host.dispatchAgent) {
      await host.dispatchAgent({ target: state.agentTarget, instruct, cwd, wait: true })
      return
    }
    if (host.prompt) {
      await host.prompt({ instruct, cwd, wait: true })
      return
    }
    throw new Error('当前环境未注入 Agent 执行能力')
  }

  async function reviseWithAgent(path: string, globalNote?: string): Promise<boolean> {
    if (!host.dispatchAgent && !host.prompt) {
      patch({ error: '当前环境未注入 Agent 执行能力，请点击「复制返工指令」交给 CLI 执行' })
      return false
    }
    const rootDir = state.overview?.rootDir
    if (!rootDir) return false

    const annotations = state.annotationsByPath[path] ?? []
    const currentDetail = state.entryDetail?.path === path ? state.entryDetail : null
    const lintIssues = currentDetail?.working?.lintIssues
    const kind = currentDetail?.working?.kind ?? currentDetail?.head?.kind

    const instruct = buildRevisePrompt({
      rootDir,
      path,
      kind,
      annotations,
      lintIssues,
      globalNote,
    })

    patch({ busyAction: 'revise', error: null, notice: `正在调用 Agent (${state.agentTarget}) 按批注返工 ${path}…` })
    try {
      await runAgentInstruct(instruct, rootDir)
      clearAnnotations(path)
      const overview = await api.getOverview()
      patch({
        overview,
        busyAction: null,
        notice: `Agent 已完成修订：${path}，请核对最新 Diff 后 Approve 入库`,
      })
      await selectEntry(path, { preferTab: 'diff' })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: `Agent 返工失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return false
    }
  }

  async function tidyFolder(folderPrefix: string, extraInstruction?: string): Promise<boolean> {
    if (!host.dispatchAgent && !host.prompt) {
      patch({ error: '当前环境未注入 Agent 执行能力，无法直接发起自动整理' })
      return false
    }
    const rootDir = state.overview?.rootDir
    if (!rootDir) return false

    const instruct = buildTidyPrompt({ rootDir, folderPrefix, extraInstruction })
    const label = folderPrefix || '全库'
    patch({ busyAction: 'tidy', error: null, notice: `正在由 Agent (${state.agentTarget}) 整理 ${label}…` })
    try {
      await runAgentInstruct(instruct, rootDir)
      const overview = await api.getOverview()
      patch({
        overview,
        busyAction: null,
        notice:
          overview.pendingChanges.length > 0
            ? `整理完成：产生 ${overview.pendingChanges.length} 项待审变更，请逐项核对`
            : `${label} 结构良好，无需改动（Nothing to change）`,
      })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: `目录整理失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return false
    }
  }

  async function updateKbHome(nextHome: string): Promise<boolean> {
    patch({ busyAction: 'config', error: null, notice: null })
    try {
      await api.updateConfig(nextHome)
      patch({ selectedPath: null, entryDetail: null, busyAction: null })
      await refreshOverview(false)
      patch({ notice: '已切换知识库根目录' })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  return {
    api,
    getState: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    refreshOverview,
    selectEntry,
    setActiveTab,
    setNotice,
    clearError,
    addAnnotation,
    removeAnnotation,
    clearAnnotations,
    approveEntry,
    discardEntry,
    saveEntryContent,
    deleteEntryPath,
    setAgentTarget,
    reviseWithAgent,
    tidyFolder,
    updateKbHome,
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
  useEffect(() => {
    if (!controller.getState().overview && !controller.getState().loading) {
      void controller.refreshOverview(true)
    }
  }, [controller])

  return <KbContext.Provider value={controller}>{children}</KbContext.Provider>
}

export function useKbStore() {
  const controller = useContext(KbContext)
  if (!controller) {
    throw new Error('useKbStore 必须在 KbProvider 内部调用')
  }
  const snap = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)

  const currentAnnotations = useMemo(
    () => (snap.selectedPath ? (snap.annotationsByPath[snap.selectedPath] ?? []) : []),
    [snap.annotationsByPath, snap.selectedPath],
  )

  const openEntry = useCallback(
    (path: string | null, preferTab?: KbViewTab) => {
      void controller.selectEntry(path, preferTab ? { preferTab } : undefined)
    },
    [controller],
  )

  return {
    ...snap,
    currentAnnotations,
    controller,
    openEntry,
  }
}
