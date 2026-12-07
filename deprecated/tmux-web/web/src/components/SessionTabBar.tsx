import { build } from '@ursi/location'
import { useOptionalShell } from '@ursi/workspace-shell'
import { resolveTabCwd } from '../store/tmux-store'
import { useTmuxHost, useTmuxStore } from '../tmux-context'

/** 顶部标签栏：每个打开的 tmux 会话一个标签，点击激活，中键或 × 关闭；"+" 新建会话。 */
export function SessionTabBar() {
  const host = useTmuxHost()
  const shell = useOptionalShell()
  const terminals = useTmuxStore((state) => state.terminals)
  const activeTerminalKey = useTmuxStore((state) => state.activeTerminalKey)
  const activeDevice = useTmuxStore((state) => state.activeDevice)
  const windowsByTab = useTmuxStore((state) => state.windowsByTab)
  const oscCwdByTab = useTmuxStore((state) => state.oscCwdByTab)
  const activateTerminal = useTmuxStore((state) => state.activateTerminal)
  const closeTerminal = useTmuxStore((state) => state.closeTerminal)
  const openSessionForm = useTmuxStore((state) => state.openSessionForm)

  const activeTab = terminals.find((tab) => tab.key === activeTerminalKey)
  const activeCwd = activeTab
    ? resolveTabCwd(activeTab, windowsByTab[activeTab.key]?.windows, oscCwdByTab[activeTab.key])
    : null

  const labelOf = (tmuxSession: string | null): string => tmuxSession ?? 'main'

  return (
    <div className="tmux-tabbar" role="tablist">
      <div className="tmux-tabbar-strip">
        {terminals.map((tab) => (
          <div
            key={tab.key}
            role="tab"
            aria-selected={tab.key === activeTerminalKey}
            title={labelOf(tab.tmuxSession)}
            className={
              tab.key === activeTerminalKey
                ? `tmux-tab active state-${tab.state}`
                : `tmux-tab state-${tab.state}`
            }
            onClick={() => activateTerminal(tab.key)}
            onAuxClick={(event) => {
              if (event.button === 1) closeTerminal(tab.key)
            }}
          >
            <span className="tmux-tab-label">{labelOf(tab.tmuxSession)}</span>
            <button
              type="button"
              className="tmux-tab-close"
              aria-label="关闭会话"
              onClick={(event) => {
                event.stopPropagation()
                closeTerminal(tab.key)
              }}
            >
              ×
            </button>
          </div>
        ))}
        {terminals.length === 0 ? <div className="tmux-tabbar-empty">无会话</div> : null}
      </div>
      {host.openInFiles && activeTab && activeCwd ? (
        <button
          type="button"
          className="tmux-tabbar-files"
          title={`在文件栏打开当前目录（${activeCwd}）`}
          aria-label="在文件栏打开当前目录"
          onClick={() => {
            const uri = build('ssh', activeTab.device, activeCwd).uri
            void host.openInFiles?.({
              uri,
              source: 'tmux',
              label: `${activeTab.device}:${activeTab.tmuxSession ?? 'main'}`,
            })
            if (shell?.enabled('fs-web')) shell.reveal('fs-web')
          }}
        >
          目录
        </button>
      ) : null}
      <button
        type="button"
        className="tmux-tabbar-add"
        title="新建 tmux 会话"
        aria-label="新建 tmux 会话"
        disabled={activeDevice === null}
        onClick={openSessionForm}
      >
        +
      </button>
    </div>
  )
}
