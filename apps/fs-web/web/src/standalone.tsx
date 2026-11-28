import { useEffect, useRef, useState } from 'react'
import { Group, Panel, Separator, usePanelRef, type PanelSize } from 'react-resizable-panels'
import { WorkspaceApi, keyName, keySegments } from './api.ts'
import { useEditorStore } from './editor-store.ts'
import type { FsHostBindings } from './tree-store.ts'
import { reloadParentOf } from './explorer.tsx'
import { useGitStore } from './git-store.ts'
import { FsScope, FsSidebar, FsWorkspace, SIDEBAR_MIN_SIZE } from './parts.tsx'
import { version } from '../package.json'

/**
 * 独立预览入口：不依赖工作区外壳（@ursi/workspace-shell）的固定骨架，
 * 自带一栏可折叠侧边栏与工作区；模块组件与嵌入模式完全相同。
 */

export interface FsWebStandaloneOptions {
  apiBaseUrl?: string
  /** 宿主能力，与嵌入模式的 host 同形；不传则没有「在此打开终端」。 */
  host?: FsHostBindings
}

const SIDEBAR_COLLAPSED_SIZE = 28
const NO_HOST: FsHostBindings = {}

export function FsWebStandalone(options: FsWebStandaloneOptions = {}) {
  const api = new WorkspaceApi(options.apiBaseUrl ?? '/api/fs-web')
  // host 在工厂里固定引用：FsScope 的 effect 以引用比较，重渲染不会反复注入。工厂不是组件，不能用 hook。
  const host = options.host ?? NO_HOST

  const Standalone = () => {
    const [selectedFile, setSelectedFile] = useState<string | null>(null)
    const panelRef = usePanelRef()
    const [collapsed, setCollapsed] = useState(false)
    const lastExpanded = useRef(420)

    useEffect(() => {
      if (panelRef.current?.isCollapsed()) setCollapsed(true)
    }, [panelRef])

    const onResize = (size: PanelSize) => {
      const next = size.inPixels <= SIDEBAR_COLLAPSED_SIZE + 1
      if (!next) lastExpanded.current = size.inPixels
      setCollapsed(next)
    }

    const handleWorkspaceRemoved = (workspaceId: string, wasActive: boolean): void => {
      useEditorStore.getState().closeWorkspaceFiles(workspaceId)
      setSelectedFile((current) =>
        current && keySegments(current).workspaceId === workspaceId ? null : current,
      )
      if (wasActive) useGitStore.getState().reset()
    }

    return (
      <FsScope api={api} host={host}>
        <div className="wsx-root">
          <Group orientation="horizontal" className="wsx-app">
          <Panel
            id="fs-side"
            className="wsx-app-side"
            panelRef={panelRef}
            defaultSize={lastExpanded.current}
            minSize={SIDEBAR_MIN_SIZE}
            maxSize={720}
            collapsible
            collapsedSize={SIDEBAR_COLLAPSED_SIZE}
            groupResizeBehavior="preserve-pixel-size"
            onResize={onResize}
          >
            <FsSidebar
              api={api}
              collapsed={collapsed}
              collapse={() => panelRef.current?.collapse()}
              expand={() => panelRef.current?.resize(lastExpanded.current)}
              onOpenFile={(key) => {
                void useEditorStore.getState().openFile(api, key)
                setSelectedFile(key)
              }}
              onFileDeleted={(key) => {
                useEditorStore.getState().closeFile(key)
                reloadParentOf(key)
                setSelectedFile((current) => (current === key ? null : current))
              }}
              onWorkspaceRemoved={handleWorkspaceRemoved}
            />
          </Panel>
          <Separator className="wsx-separator" title="拖动调整宽度，拖到底或点 « 折叠" />
          <Panel id="fs-main" className="wsx-app-main" minSize={280}>
            <FsWorkspace fileKey={selectedFile} />
          </Panel>
          </Group>
          <footer className="wsx-version">fs-web v{version}</footer>
        </div>
      </FsScope>
    )
  }
  return Standalone
}

/** keyName 供独立入口的标题使用（预留）。 */
export { keyName }
