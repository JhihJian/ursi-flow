import { useEffect, useState } from 'react'
import { keyToParent } from './api.ts'
import { MenuContainerProvider } from './menu-container.ts'
import type { WorkspaceApi } from './api.ts'
import { injectEditorApi, useEditorStore, registerGitSaveListener } from './editor-store.ts'
import { registerEditorApiInjector, scheduleGitRefresh, useTreeStore, registerGitRefresh } from './tree-store.ts'
import { useGitStore } from './git-store.ts'
import { GitBar } from './git-bar.tsx'
import { GitSyncStatus } from './git-sync-status.tsx'
import { FileTree } from './tree.tsx'
import { DirActions } from './dir-actions.tsx'
import { WorkspaceList } from './workspace-list.tsx'

// store 间回调注入：放在 explorer 模块层，module 与 standalone 共用同一份。
registerEditorApiInjector(injectEditorApi)
registerGitRefresh(useGitStore.getState())
registerGitSaveListener((workspaceId) => {
  const { api, workspaces } = useTreeStore.getState()
  scheduleGitRefresh(api, workspaces, workspaceId)
})

export interface FileExplorerProps {
  /** 宿主构造的 API 客户端（含注入的 apiBaseUrl）。 */
  api: WorkspaceApi
  /** 文件被打开（树内点击）时回调；嵌入模式发布外壳选中，独立模式切本地视图。 */
  onOpenFile: (key: string) => void
  /** 文件删除成功后回调（宿主清理编辑视图）。 */
  onFileDeleted: (key: string) => void
  /** 移除 workspace 后的清理：关闭编辑器、清外壳选中与 git 快照。 */
  onWorkspaceRemoved: (workspaceId: string, wasActive: boolean) => void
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
  const [creating, setCreating] = useState(false)
  const [menuContainer, setMenuContainer] = useState<HTMLDivElement | null>(null)
  const [innerListCollapsed, setInnerListCollapsed] = useState(false)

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
      className={listCollapsed ? 'wsx-explorer wsx-explorer--list-collapsed' : 'wsx-explorer'}
      ref={setMenuContainer}
    >
      <MenuContainerProvider value={menuContainer}>
        <WorkspaceList
          onRemove={onWorkspaceRemoved}
          collapsed={listCollapsed}
          onExpand={handleExpandList}
          onCollapse={handleCollapseList}
        />
        <div className="wsx-tree-pane">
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
                onCreateDir={() => setCreating(true)}
              />
              <DirActions
                selectedDirKey={selectedDirKey}
                creating={creating}
                onCreatingDone={() => setCreating(false)}
              />
              <GitSyncStatus />
            </>
          ) : (
            <div className="wsx-explorer-empty">从左侧选择目录，或用左侧「+」添加</div>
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
