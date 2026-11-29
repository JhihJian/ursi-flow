import { useEffect, useRef, useState } from 'react'
import { build } from '@ursi/location'
import { NewSessionForm } from './components/NewSessionForm'
import { ResourcePanel } from './components/ResourcePanel'
import { SessionTabBar } from './components/SessionTabBar'
import { TerminalPane } from './components/TerminalPane'
import { resolveTabCwd } from './store/tmux-store'
import { TmuxContainerProvider, useTmuxHost, useTmuxStore } from './tmux-context'

/** 工作区挂载期间（即终端模块处于展开态），把激活终端的远端工作目录同步到文件栏。 */
function TmuxFilesSync() {
  const host = useTmuxHost()
  const activeTerminalKey = useTmuxStore((state) => state.activeTerminalKey)
  const activeTab = useTmuxStore((state) =>
    state.terminals.find((tab) => tab.key === state.activeTerminalKey),
  )
  const windows = useTmuxStore((state) =>
    activeTerminalKey ? state.windowsByTab[activeTerminalKey]?.windows : undefined,
  )
  const oscCwd = useTmuxStore((state) =>
    activeTerminalKey ? state.oscCwdByTab[activeTerminalKey] : undefined,
  )
  const cwd = activeTab ? resolveTabCwd(activeTab, windows, oscCwd) : null

  useEffect(() => {
    if (!host.syncFilesLocation || !activeTab || !cwd) return
    const uri = build('ssh', activeTab.device, cwd).uri
    host.syncFilesLocation({
      uri,
      source: 'tmux',
      label: `${activeTab.device}:${activeTab.tmuxSession ?? 'main'}`,
    })
  }, [host, activeTab?.device, activeTab?.tmuxSession, cwd])

  return null
}

/** 一次终端搜索请求；key 为单调递增计数，激活的 TerminalPane 只响应比上次更新的 key。 */
export interface SearchRequest {
  key: number
}

/** tmux-web 工作区：会话标签栏 + 终端栈 + 资源面板；不含模块标题区。 */
export function TmuxWorkspaceArea() {
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const terminals = useTmuxStore((state) => state.terminals)
  const activeTerminalKey = useTmuxStore((state) => state.activeTerminalKey)
  const sessionFormOpen = useTmuxStore((state) => state.sessionFormOpen)
  const resourcesOpen = useTmuxStore((state) => state.resourcesOpen)
  const [searchKey, setSearchKey] = useState(0)
  const seenSearchKey = useRef(0)

  const handleSearchDone = (): void => {
    seenSearchKey.current = searchKey
  }

  // 搜索快捷键挂工作区容器（capture）：只在终端区内拦截，不抢宿主的 Ctrl+F。
  const handleKeyDown = (event: React.KeyboardEvent): void => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      event.stopPropagation()
      setSearchKey((key) => key + 1)
    }
  }

  return (
    <div className="tmux-embed tmux-embed-col" ref={setContainer} onKeyDownCapture={handleKeyDown}>
      <TmuxContainerProvider value={container}>
        <TmuxFilesSync />
        <div className="tmux-main">
          <SessionTabBar />
          {sessionFormOpen ? <NewSessionForm /> : null}
          <div className="tmux-main-body">
            <div className="tmux-terminal-stack">
              {terminals.map((tab) => (
                <TerminalPane
                  key={tab.key}
                  tab={tab}
                  active={tab.key === activeTerminalKey}
                  searchKey={searchKey}
                  onSearchHandled={handleSearchDone}
                />
              ))}
              {terminals.length === 0 ? (
                <div className="tmux-terminal tmux-terminal-placeholder">
                  从左侧选择 tmux 会话，或右键新建
                </div>
              ) : null}
            </div>
            {resourcesOpen ? <ResourcePanel /> : null}
          </div>
        </div>
      </TmuxContainerProvider>
    </div>
  )
}
