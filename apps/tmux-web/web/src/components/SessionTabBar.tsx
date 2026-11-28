import { useTmuxStore } from '../tmux-context'

/** 顶部标签栏：每个打开的 tmux 会话一个标签，点击激活，中键或 × 关闭；"+" 新建会话。 */
export function SessionTabBar() {
  const terminals = useTmuxStore((state) => state.terminals)
  const activeTerminalKey = useTmuxStore((state) => state.activeTerminalKey)
  const activeDevice = useTmuxStore((state) => state.activeDevice)
  const activateTerminal = useTmuxStore((state) => state.activateTerminal)
  const closeTerminal = useTmuxStore((state) => state.closeTerminal)
  const openSessionForm = useTmuxStore((state) => state.openSessionForm)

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
