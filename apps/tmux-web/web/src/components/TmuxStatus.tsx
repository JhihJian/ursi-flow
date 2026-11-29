import { resolveTabPiSession } from '../store/tmux-store'
import { useTmuxStore } from '../tmux-context'
import { latencyText, memoryPercent, percentText } from '../resource-metrics'
import { STATE_LABEL } from '../terminal-state'

/**
 * 状态栏：激活终端的设备、会话、生命周期，以及该设备的缩略指标（负载 / 内存 / 延迟）。
 * 模块嵌入时由工作区外壳的状态栏槽位渲染，独立入口在底部自绘一条同样高度的栏；
 * 「资源」按钮开合工作区右侧的设备资源面板。
 */
export function TmuxStatus() {
  const terminals = useTmuxStore((state) => state.terminals)
  const activeTerminalKey = useTmuxStore((state) => state.activeTerminalKey)
  const resourcesOpen = useTmuxStore((state) => state.resourcesOpen)
  const toggleResources = useTmuxStore((state) => state.toggleResources)
  // 只订阅激活设备的那份采样：其他设备的采样更新不重渲染状态栏。
  const sample = useTmuxStore((state) => {
    const tab = state.terminals.find((item) => item.key === state.activeTerminalKey)
    return tab ? (state.metricsByDevice[tab.device]?.sample ?? null) : null
  })
  const activePi = useTmuxStore((state) =>
    state.activeTerminalKey ? resolveTabPiSession(state.windowsByTab[state.activeTerminalKey]?.windows) : null,
  )

  const activeTab = terminals.find((tab) => tab.key === activeTerminalKey)
  const live = activeTab?.state === 'live'

  return (
    <span className="tmux-status">
      <span className="tmux-status-text">
        终端{' '}
        {activeTab
          ? `${activeTab.device}/${activeTab.tmuxSession ?? 'ssh-main'} · `
          : ''}
        {STATE_LABEL[activeTab?.state ?? 'closed'] ?? '未连接'}
        {live ? (
          <>
            <span className="tmux-status-metric">
              CPU {percentText(sample?.cpu_percent ?? null)}
            </span>
            <span className="tmux-status-metric">
              内存 {percentText(sample ? memoryPercent(sample) : null)}
            </span>
            <span className="tmux-status-metric">延迟 {latencyText(sample?.latency_ms ?? null)}</span>
            {activePi ? (
              <span className="tmux-status-metric" title={`Pi session: ${activePi.session_id}`}>
                pi {activePi.session_id.slice(0, 8)}
                {activePi.status === 'running' ? ' (运行中)' : ''}
              </span>
            ) : null}
          </>
        ) : null}
        {terminals.length > 1 ? <span className="tmux-status-metric">标签 {terminals.length}</span> : null}
      </span>
      <button
        type="button"
        className="tmux-status-toggle"
        aria-expanded={resourcesOpen}
        title={resourcesOpen ? '收起资源面板' : '展开资源面板'}
        onClick={toggleResources}
      >
        资源
      </button>
    </span>
  )
}
