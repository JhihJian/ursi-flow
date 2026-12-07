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
  const refreshDevices = useTmuxStore((state) => state.refreshDevices)
  const activeTab = terminals.find((tab) => tab.key === activeTerminalKey)

  // 标题恒为「终端」：它是模块名，也是折叠后找回这一节的唯一线索。
  // 当前设备与会话名放进摘要项，别顶掉标题，否则打开会话后整节在侧栏里认不出来。
  const items = [
    ...(activeTab ? [{ label: '设备', value: activeTab.device }] : []),
    ...(activeTab ? [{ label: '会话', value: activeTab.tmuxSession ?? 'ssh-main' }] : []),
    { label: '状态', value: STATE_LABEL[activeTab?.state ?? 'closed'] ?? '未连接' },
    ...(terminals.length > 1 ? [{ label: '标签', value: String(terminals.length) }] : []),
  ]

  return (
    <div className="tmux-embed tmux-embed-col" ref={setContainer}>
      <TmuxContainerProvider value={container}>
        <SidebarFrame
          title="终端"
          collapsed={collapsed}
          collapse={collapse}
          expand={expand}
          items={items}
          actions={
            <button
              type="button"
              title="刷新设备清单与当前设备会话"
              aria-label="刷新设备清单"
              onClick={() => void refreshDevices()}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                <path
                  d="M9.75 4.75A4 4 0 0 0 2.65 3.65M2.25 7.25A4 4 0 0 0 9.35 8.35"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  strokeLinecap="square"
                />
                <path
                  d="M9.75 2.25V4.75H7.25M2.25 9.75V7.25H4.75"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  strokeLinecap="square"
                  strokeLinejoin="miter"
                />
              </svg>
            </button>
          }
        >
          <div className="tmux-tree-region" {...region('device-tree')}>
            <DeviceTree />
          </div>
        </SidebarFrame>
      </TmuxContainerProvider>
    </div>
  )
}
