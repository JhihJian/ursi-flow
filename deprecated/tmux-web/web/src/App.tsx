import { useEffect, useRef, useState } from 'react'
import { Group, Panel, Separator, usePanelRef, type PanelSize } from 'react-resizable-panels'
import { TmuxSidebar } from './TmuxSidebar'
import { TmuxWorkspaceArea } from './TmuxWorkspaceArea'
import { TmuxStatus } from './components/TmuxStatus'
import { TmuxModuleProvider, type TmuxController } from './tmux-context'
import { version } from '../package.json'

const COLLAPSED_SIZE = 32

/**
 * 独立入口：左栏设备树，右栏终端，二者与嵌入外壳用的是同一批组件。
 * controller 由 main.tsx 创建；设备清单加载由 TmuxModuleProvider 统一负责。
 */
export default function App({ controller }: { controller: TmuxController }) {
  return (
    <TmuxModuleProvider controller={controller}>
      <StandaloneLayout />
    </TmuxModuleProvider>
  )
}

function StandaloneLayout() {
  const panelRef = usePanelRef()
  const [collapsed, setCollapsed] = useState(false)
  const lastExpanded = useRef(320)

  useEffect(() => {
    if (panelRef.current?.isCollapsed()) setCollapsed(true)
  }, [panelRef])

  const onResize = (size: PanelSize) => {
    const next = size.inPixels <= COLLAPSED_SIZE + 1
    if (!next) lastExpanded.current = size.inPixels
    setCollapsed(next)
  }

  return (
    <div className="tmux-embed tmux-standalone-root">
      <Group orientation="horizontal" className="tmux-standalone-body">
        <Panel
          id="tmux-side"
          className="tmux-embed-col"
          panelRef={panelRef}
          defaultSize={lastExpanded.current}
          minSize={220}
          maxSize={560}
          collapsible
          collapsedSize={COLLAPSED_SIZE}
          groupResizeBehavior="preserve-pixel-size"
          onResize={onResize}
        >
          <TmuxSidebar
            collapsed={collapsed}
            collapse={() => panelRef.current?.collapse()}
            expand={() => panelRef.current?.resize(lastExpanded.current)}
          />
        </Panel>
        <Separator className="tmux-standalone-separator" />
        <Panel id="tmux-main" className="tmux-embed-col" minSize={320}>
          <TmuxWorkspaceArea />
        </Panel>
      </Group>
      <footer className="tmux-standalone-status">
        <TmuxStatus />
        <span className="tmux-standalone-version">tmux-web v{version}</span>
      </footer>
    </div>
  )
}
