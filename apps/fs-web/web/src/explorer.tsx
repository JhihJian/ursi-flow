import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { keyToParent, makeKey } from './api.ts'
import { MenuContainerProvider } from './menu-container.ts'
import type { WorkspaceApi } from './api.ts'
import { injectEditorApi, useEditorStore, registerGitSaveListener } from './editor-store.ts'
import {
  registerEditorApiInjector,
  registerEphemeralWorkspaceCloseListener,
  registerRefreshOpenFilesListener,
  scheduleGitRefresh,
  useTreeStore,
  registerGitRefresh,
} from './tree-store.ts'
import { useGitStore } from './git-store.ts'
import { GitBar } from './git-bar.tsx'
import { GitSyncStatus } from './git-sync-status.tsx'
import { FileTree } from './tree.tsx'
import { DirActions, type CreatingMode } from './dir-actions.tsx'
import { WorkspaceList } from './workspace-list.tsx'

// store 间回调注入：放在 explorer 模块层，module 与 standalone 共用同一份。
registerEditorApiInjector(injectEditorApi)
registerGitRefresh(useGitStore.getState())
registerGitSaveListener((workspaceId) => {
  const { api, workspaces } = useTreeStore.getState()
  scheduleGitRefresh(api, workspaces, workspaceId)
})
registerEphemeralWorkspaceCloseListener((workspaceId) => {
  useEditorStore.getState().closeWorkspaceFiles(workspaceId)
})
registerRefreshOpenFilesListener((api) => useEditorStore.getState().refreshOpenFiles(api))

function RefreshButton() {
  const activeWorkspaceId = useTreeStore((state) => state.activeWorkspaceId)
  const refreshAll = useTreeStore((state) => state.refreshAll)
  const [refreshing, setRefreshing] = useState(false)
  if (!activeWorkspaceId) return null
  const onClick = (): void => {
    if (refreshing) return
    setRefreshing(true)
    void refreshAll().finally(() => setRefreshing(false))
  }
  return (
    <button
      type="button"
      className="wsx-refresh-btn"
      title="刷新目录与 Git 状态"
      aria-label="刷新目录与 Git 状态"
      disabled={refreshing}
      onClick={onClick}
    >
      <RefreshCw size={12} className={refreshing ? 'wsx-spin' : undefined} aria-hidden="true" />
    </button>
  )
}

function FollowBar() {
  const dock = useTreeStore((state) => state.dock)
  const followEnabled = useTreeStore((state) => state.followEnabled)
  const setFollowEnabled = useTreeStore((state) => state.setFollowEnabled)
  const followTarget = useTreeStore((state) => state.followTarget)
  const followLoading = useTreeStore((state) => state.followLoading)
  const followError = useTreeStore((state) => state.followError)
  const workspaces = useTreeStore((state) => state.workspaces)
  const activeWorkspaceId = useTreeStore((state) => state.activeWorkspaceId)
  const pinWorkspace = useTreeStore((state) => state.pinWorkspace)

  const activeWorkspace = workspaces.find((item) => item.id === activeWorkspaceId)
  const isEphemeral = Boolean(activeWorkspace?.ephemeral)
  const showBar = dock === 'right' || followTarget !== null || isEphemeral || !followEnabled || followError !== null
  if (!showBar) {
    return activeWorkspaceId ? (
      <div className="wsx-tree-toolbar">
        <RefreshButton />
      </div>
    ) : null
  }

  const sourceLabel = followTarget?.source
    ? `${followTarget.source}${followTarget.label ? ` · ${followTarget.label}` : ''}`
    : (followTarget?.label ?? '')
  const pathText = activeWorkspace?.root ?? followTarget?.uri ?? ''

  return (
    <div className="wsx-follow-bar">
      <button
        type="button"
        className={'wsx-follow-toggle' + (followEnabled ? ' is-active' : '')}
        aria-pressed={followEnabled}
        title={followEnabled ? '已开启自动跟随当前模块目录（点击暂停）' : '已暂停自动跟随（点击开启）'}
        onClick={() => setFollowEnabled(!followEnabled)}
      >
        跟随
      </button>
      {followLoading ? (
        <span className="wsx-follow-text">同步中…</span>
      ) : followError ? (
        <span className="wsx-follow-error" title={followError}>
          {followError}
        </span>
      ) : followTarget || isEphemeral ? (
        <span className="wsx-follow-text" title={sourceLabel ? `${sourceLabel} · ${pathText}` : pathText}>
          {sourceLabel ? `${sourceLabel} · ` : ''}
          {pathText}
        </span>
      ) : (
        <span className="wsx-follow-text wsx-follow-text--muted">
          {followEnabled ? '等待活动模块路径' : '已暂停'}
        </span>
      )}
      {isEphemeral && activeWorkspace ? (
        <button
          type="button"
          className="wsx-follow-pin"
          title={`将 ${activeWorkspace.root} 固定到目录列表`}
          onClick={() => void pinWorkspace(activeWorkspace.root)}
        >
          固定
        </button>
      ) : null}
      <RefreshButton />
    </div>
  )
}

export interface FileExplorerProps {
  /** 宿主构造的 API 客户端（含注入的 apiBaseUrl）。 */
  api: WorkspaceApi
  /** 文件被打开（树内点击）时回调；嵌入模式发布外壳选中，独立模式切本地视图。 */
  onOpenFile: (key: string) => void
  /** 文件删除成功后回调（宿主清理编辑视图）。 */
  onFileDeleted: (key: string) => void
  /** 移除 workspace 后的清理：关闭编辑器、清外壳选中与 git 快照。 */
  onWorkspaceRemoved: (workspaceId: string, wasActive: boolean) => void
  /**
   * 停靠位置：右侧常驻栏里文件树在前、目录列表靠右，让树紧贴左侧编辑区；
   * 左侧手风琴里目录列表在前（缺省）。
   */
  dock?: 'left' | 'right'
  /** 一级列表折叠态；未受控时内部支持点击折叠按钮与窄栏自适应。 */
  listCollapsed?: boolean
  onExpandList?: () => void
  onCollapseList?: () => void
}

/**
 * 二级侧边栏布局：一级为记录的目录列表（WorkspaceList），
 * 二级为当前目录的 git 摘要与文件树。
 */
export function FileExplorer({
  api,
  onOpenFile,
  onFileDeleted,
  onWorkspaceRemoved,
  dock = 'left',
  listCollapsed: controlledCollapsed,
  onExpandList,
  onCollapseList,
}: FileExplorerProps) {
  const injectedApi = useTreeStore((state) => state.api)
  const workspaceError = useTreeStore((state) => state.workspaceError)
  const lastError = useTreeStore((state) => state.lastError)
  const clearError = useTreeStore((state) => state.clearError)
  const setApi = useTreeStore((state) => state.setApi)
  const loadWorkspaces = useTreeStore((state) => state.loadWorkspaces)
  const activeWorkspaceId = useTreeStore((state) => state.activeWorkspaceId)
  const selectedDirKey = useTreeStore((state) => state.selectedDirKey)
  const [creating, setCreating] = useState<{ mode: Exclude<CreatingMode, null>; targetDirKey: string } | null>(null)
  const [menuContainer, setMenuContainer] = useState<HTMLDivElement | null>(null)
  const [innerListCollapsed, setInnerListCollapsed] = useState(false)

  useEffect(() => {
    setCreating(null)
  }, [activeWorkspaceId])

  const listCollapsed = controlledCollapsed ?? innerListCollapsed
  const handleExpandList = onExpandList ?? (() => setInnerListCollapsed(false))
  const handleCollapseList = onCollapseList ?? (() => setInnerListCollapsed(true))

  useEffect(() => {
    setApi(api)
    void loadWorkspaces()
  }, [setApi, loadWorkspaces, api])
  // 窄栏自适应：容器宽度低于 310px 时自动收起一级目录列，保证右侧 git 摘要条与文件树可读。
  useEffect(() => {
    if (!menuContainer || controlledCollapsed !== undefined) return
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      if (width > 0 && width < 310) setInnerListCollapsed(true)
    })
    observer.observe(menuContainer)
    return () => observer.disconnect()
  }, [menuContainer, controlledCollapsed])
  // injectedApi 在首次注入后与 api 相同，仅为订阅需要保留读取。
  void injectedApi

  return (
    <div
      className={[
        'wsx-explorer',
        dock === 'right' ? 'wsx-explorer--dock-right' : '',
        listCollapsed ? 'wsx-explorer--list-collapsed' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      ref={setMenuContainer}
    >
      <MenuContainerProvider value={menuContainer}>
        <WorkspaceList
          onRemove={onWorkspaceRemoved}
          dock={dock}
          collapsed={listCollapsed}
          onExpand={handleExpandList}
          onCollapse={handleCollapseList}
        />
        <div className="wsx-tree-pane">
          <FollowBar />
          {workspaceError ? <div className="wsx-panel-error">{workspaceError}</div> : null}
          {lastError ? (
            <button type="button" className="wsx-panel-error" onClick={clearError}>
              {lastError}（点击关闭）
            </button>
          ) : null}
          {activeWorkspaceId ? (
            <>
              <GitBar onOpenFile={onOpenFile} />
              <FileTree
                onOpenFile={onOpenFile}
                onFileDeleted={onFileDeleted}
                onStartCreate={(mode, targetDirKey) => setCreating({ mode, targetDirKey })}
              />
              <DirActions
                targetDirKey={creating?.targetDirKey ?? selectedDirKey ?? makeKey(activeWorkspaceId, [])}
                creating={creating?.mode ?? null}
                onFileCreated={onOpenFile}
                onCreatingDone={() => setCreating(null)}
              />
              <GitSyncStatus />
            </>
          ) : (
            <div className="wsx-explorer-empty">从目录列表选择目录，或用「+」添加</div>
          )}
        </div>
      </MenuContainerProvider>
    </div>
  )
}

/** 删除文件后刷新其父目录（树与 DirActions 共用的善后）。 */
export function reloadParentOf(key: string): void {
  const parent = keyToParent(key)
  void useTreeStore.getState().reloadDir(parent?.parentKey ?? key)
}
