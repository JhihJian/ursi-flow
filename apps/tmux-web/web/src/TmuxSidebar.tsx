import { useState } from 'react'
import { region } from '@demand/react'
import { SidebarFrame, type ModuleSidebarProps } from '@ursi/workspace-shell'
import { DeviceTree } from './components/DeviceTree'
import { TmuxContainerProvider, useTmuxStore } from './tmux-context'
import { STATE_LABEL } from './terminal-state'

/** tmux-web 侧边栏：设备树 + 折叠条；容器 ref 供右键菜单换算坐标。 */
export function TmuxSidebar({ collapsed, collapse, expand }: ModuleSidebarProps) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const terminals = useTmuxStore((state) => state.terminals)
  const activeTerminalKey = useTmuxStore((state) => state.activeTerminalKey)
  const activeTab = terminals.find((tab) => tab.key === activeTerminalKey)

  const items = [
    ...(activeTab ? [{ label: '会话', value: activeTab.tmuxSession ?? 'ssh-main' }] : []),
    { label: '状态', value: STATE_LABEL[activeTab?.state ?? 'closed'] ?? '未连接' },
    ...(terminals.length > 1 ? [{ label: '标签', value: String(terminals.length) }] : []),
  ]

  return (
    <div className="tmux-embed tmux-embed-col" ref={setContainer}>
      <TmuxContainerProvider value={container}>
        <SidebarFrame
          title={activeTab?.device ?? '终端'}
          collapsed={collapsed}
          collapse={collapse}
          expand={expand}
          items={items}
        >
          <div className="tmux-tree-region" {...region('device-tree')}>
            <DeviceTree />
          </div>
        </SidebarFrame>
      </TmuxContainerProvider>
    </div>
  )
}
