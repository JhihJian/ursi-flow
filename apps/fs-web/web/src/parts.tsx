import { useEffect, type ReactNode } from 'react'
import { SidebarFrame, useOptionalWorkspace, type ModuleSidebarProps } from '@ursi/workspace-shell'
import { keyName, type WorkspaceApi } from './api.ts'
import { FileExplorer } from './explorer.tsx'
import { FileView } from './file-view.tsx'
import { useEditorStore } from './editor-store.ts'
import { registerFileUiOpener } from './module.tsx'
import { useTreeStore, type FsHostBindings } from './tree-store.ts'

/** 模块级注入：api 与宿主能力，侧边栏与工作区共用同一份，折叠侧边栏时工作区仍能保存。 */
const NO_HOST: FsHostBindings = {}

export function FsScope({
  api,
  host = NO_HOST,
  children,
}: {
  api: WorkspaceApi
  /** 不传表示独立运行：没有设备切换，也没有「在此打开终端」。 */
  host?: FsHostBindings
  children: ReactNode
}) {
  const workspace = useOptionalWorkspace()
  const setApi = useTreeStore((state) => state.setApi)
  const setHost = useTreeStore((state) => state.setHost)
  useEffect(() => {
    setApi(api)
  }, [setApi, api])
  useEffect(() => {
    setHost(host)
  }, [setHost, host])
  useEffect(() => {
    registerFileUiOpener((fileKey) => {
      if (useTreeStore.getState().dock === 'right') {
        workspace?.setCompanionOpen(true)
      } else {
        workspace?.select({ kind: 'workspace.file', id: fileKey, label: keyName(fileKey) })
      }
    })
    return () => registerFileUiOpener(null)
  }, [workspace])
  return <>{children}</>
}

/**
 * 独立入口默认最小宽度：左 144px 目录列 + 8px 间距 + 约 172px git 摘要条 + 右侧留白。
 * 嵌入右侧栏时支持一键/窄栏自适应收起目录列，最小宽度可下探到 SIDEBAR_COMPACT_MIN_SIZE。
 */
export const SIDEBAR_MIN_SIZE = 340
export const SIDEBAR_COMPACT_MIN_SIZE = 240

export interface FsSidebarProps extends ModuleSidebarProps {
  api: WorkspaceApi
  onOpenFile: (key: string) => void
  onFileDeleted: (key: string) => void
  onWorkspaceRemoved: (workspaceId: string, wasActive: boolean) => void
}

/** fs 模块的侧边栏：目录列表 + 文件树；左侧模式带手风琴折叠框，右侧模式直铺填满面板。 */
export function FsSidebar({
  api,
  onOpenFile,
  onFileDeleted,
  onWorkspaceRemoved,
  collapsed,
  collapse,
  expand,
  dock = 'left',
}: FsSidebarProps) {
  const editors = useEditorStore((state) => state.editors)
  const open = Object.keys(editors).length
  const dirty = Object.values(editors).filter((entry) => entry.dirty).length
  const setPanelVisible = useTreeStore((state) => state.setPanelVisible)
  const setDock = useTreeStore((state) => state.setDock)

  useEffect(() => {
    setDock(dock)
  }, [setDock, dock])

  useEffect(() => {
    setPanelVisible(!collapsed)
  }, [setPanelVisible, collapsed])

  const body = (
    <div className={dock === 'right' ? 'wsx-panel wsx-panel-fill wsx-panel-right' : 'wsx-panel wsx-panel-fill'}>
      <FileExplorer
        api={api}
        dock={dock === 'right' ? 'right' : 'left'}
        onOpenFile={onOpenFile}
        onFileDeleted={onFileDeleted}
        onWorkspaceRemoved={onWorkspaceRemoved}
      />
    </div>
  )

  if (dock === 'right') {
    return collapsed ? null : body
  }

  return (
    <SidebarFrame
      title="文件"
      collapsed={collapsed}
      collapse={collapse}
      expand={expand}
      items={
        dirty > 0
          ? [
              { label: '未保存', value: String(dirty) },
              { label: '打开', value: String(open) },
            ]
          : [{ label: '打开', value: String(open) }]
      }
    >
      {body}
    </SidebarFrame>
  )
}

/** fs 模块的工作区：只渲染打开的文件，不含标题区。 */
export function FsWorkspace({ fileKey }: { fileKey: string | null }) {
  return (
    <div className="wsx-panel">
      {fileKey ? (
        <FileView fileKey={fileKey} />
      ) : (
        <div className="wsx-view-empty">在左侧选择文件打开</div>
      )}
    </div>
  )
}
