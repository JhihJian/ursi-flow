import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { buildPrRevisePrompt, buildRevisePrompt, buildTidyPrompt } from './annotations'
import { createKbApiClient, type KbApiClient } from './api'
import type {
  KbAgentTarget,
  KbAnnotation,
  KbAnnotationType,
  KbEntryDetail,
  KbGitRemoteStatus,
  KbModuleHost,
  KbOverviewResponse,
  KbPullRequestDetail,
  KbPullRequestSummary,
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
  remoteStatus: KbGitRemoteStatus | null
  prs: KbPullRequestSummary[]
  prsMessage: string | null
  selectedPrNumber: number | null
  prDetail: KbPullRequestDetail | null
  prLoading: boolean
  selectedPrFilePath: string | null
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
    remoteStatus: null,
    prs: [],
    prsMessage: null,
    selectedPrNumber: null,
    prDetail: null,
    prLoading: false,
    selectedPrFilePath: null,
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
      const [overview, remoteRes, prsRes] = await Promise.all([
        api.getOverview(),
        api.getRemoteStatus().catch(() => null),
        api.listPrs().catch(() => null),
      ])
      patch({
        overview,
        loading: false,
        ...(remoteRes ? { remoteStatus: remoteRes } : {}),
        ...(prsRes ? { prs: prsRes.prs, prsMessage: prsRes.message ?? null } : {}),
      })
      if (keepSelection && state.selectedPrNumber !== null) {
        const stillOpen = prsRes?.prs.some((p) => p.number === state.selectedPrNumber) ?? false
        if (stillOpen) {
          await selectPr(state.selectedPrNumber)
        } else {
          patch({ selectedPrNumber: null, prDetail: null, selectedPrFilePath: null })
        }
      } else if (keepSelection && state.selectedPath) {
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

  async function selectPr(prNumber: number | null): Promise<void> {
    if (prNumber === null) {
      patch({ selectedPrNumber: null, prDetail: null, prLoading: false, selectedPrFilePath: null })
      return
    }
    patch({
      selectedPrNumber: prNumber,
      selectedPath: null,
      entryDetail: null,
      prLoading: true,
      error: null,
    })
    try {
      const detail = await api.getPrDetail(prNumber)
      const firstFile = detail.files[0]?.path ?? null
      patch({
        prDetail: detail,
        prLoading: false,
        selectedPrFilePath:
          state.selectedPrFilePath && detail.files.some((f) => f.path === state.selectedPrFilePath)
            ? state.selectedPrFilePath
            : firstFile,
      })
    } catch (err) {
      patch({
        prLoading: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  function selectPrFile(filePath: string | null) {
    patch({ selectedPrFilePath: filePath })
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
    patch({
      selectedPath: path,
      selectedPrNumber: null,
      prDetail: null,
      selectedPrFilePath: null,
      entryLoading: true,
      error: null,
    })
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

  async function updateKbHome(nextHome: string, cloneUrl?: string): Promise<boolean> {
    patch({ busyAction: 'config', error: null, notice: null })
    try {
      await api.updateConfig(nextHome, cloneUrl)
      patch({
        selectedPath: null,
        entryDetail: null,
        selectedPrNumber: null,
        prDetail: null,
        selectedPrFilePath: null,
        busyAction: null,
      })
      await refreshOverview(false)
      patch({ notice: cloneUrl ? '已克隆 GitHub 仓库并初始化知识库' : '已切换知识库根目录' })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  async function bindRemote(remoteUrl: string): Promise<boolean> {
    patch({ busyAction: 'remote', error: null, notice: null })
    try {
      await api.bindRemote(remoteUrl)
      await refreshOverview(true)
      patch({ busyAction: null, notice: `已绑定 origin 远端：${remoteUrl}` })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  async function pullMain(): Promise<boolean> {
    patch({ busyAction: 'pull', error: null, notice: '正在从 origin 拉取最新 main…' })
    try {
      const res = await api.pullMain()
      await refreshOverview(true)
      patch({ busyAction: null, notice: `已同步最新 main：${res.output}` })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  async function mergePr(prNumber: number): Promise<boolean> {
    patch({ busyAction: 'merge-pr', error: null, notice: `正在校验门禁并合并 PR #${prNumber}…` })
    try {
      await api.mergePr(prNumber)
      patch({ selectedPrNumber: null, prDetail: null, selectedPrFilePath: null, busyAction: null })
      await refreshOverview(false)
      patch({ notice: `PR #${prNumber} 已通过门禁并合入 main（已同步最新 HEAD）` })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  async function closePr(prNumber: number): Promise<boolean> {
    patch({ busyAction: 'close-pr', error: null, notice: null })
    try {
      await api.closePr(prNumber)
      patch({ selectedPrNumber: null, prDetail: null, selectedPrFilePath: null, busyAction: null })
      await refreshOverview(false)
      patch({ notice: `已关闭 PR #${prNumber}` })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  async function revisePrWithAgent(
    prNumber: number,
    filePath: string,
    globalNote?: string,
  ): Promise<boolean> {
    if (!host.dispatchAgent && !host.prompt) {
      patch({ error: '当前环境未注入 Agent 执行能力，请复制返工指令交给 CLI 执行' })
      return false
    }
    const detail = state.prDetail
    const file = detail?.files.find((f) => f.path === filePath)
    if (!detail || !file) return false

    patch({
      busyAction: 'revise',
      error: null,
      notice: `正在准备 PR #${prNumber} worktree 并调用 Agent (${state.agentTarget}) 返工…`,
    })
    try {
      const { worktreePath, branch } = await api.preparePrWorktree(prNumber)
      const annotations = state.annotationsByPath[filePath] ?? []
      const instruct = buildPrRevisePrompt({
        worktreePath,
        prNumber,
        branch,
        path: filePath,
        kind: file.kind,
        annotations,
        lintIssues: file.lintIssues,
        globalNote,
      })
      await runAgentInstruct(instruct, worktreePath)
      clearAnnotations(filePath)
      await selectPr(prNumber)
      patch({
        busyAction: null,
        notice: `Agent 已在分支 ${branch} 完成返工并更新 PR #${prNumber}，请核对最新 Diff`,
      })
      return true
    } catch (err) {
      patch({
        busyAction: null,
        error: `PR 返工失败：${err instanceof Error ? err.message : String(err)}`,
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
    selectPr,
    selectPrFile,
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
    revisePrWithAgent,
    tidyFolder,
    updateKbHome,
    bindRemote,
    pullMain,
    mergePr,
    closePr,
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
