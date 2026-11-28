import { useEffect } from 'react'
import { useTmuxStore } from '../tmux-context'
import type { TerminalTab } from '../store/tmux-store'

/** 轮询间隔：远端在终端里开/关 window 也能较快反映到条上。 */
const WINDOWS_POLL_MS = 10_000

/**
 * 激活终端的 window 条：把远端 tmux 会话内的 window（tmux 状态栏里的「标签」）
 * 平铺为可点击的标签。点击即切换会话当前 window（attach 中的终端立刻换画面），
 * `+` 新建，`×` 关闭（其中窗格进程一并结束）。
 * 仅远端有 tmux 的激活标签渲染；回退普通 shell 或已结束的标签不渲染。
 */
export function WindowBar({ tab }: { tab: TerminalTab }) {
  const windowsState = useTmuxStore((state) => state.windowsByTab[tab.key])
  const refreshTmuxWindows = useTmuxStore((state) => state.refreshTmuxWindows)
  const selectTmuxWindow = useTmuxStore((state) => state.selectTmuxWindow)
  const createTmuxWindow = useTmuxStore((state) => state.createTmuxWindow)
  const killTmuxWindow = useTmuxStore((state) => state.killTmuxWindow)

  const device = tab.device
  // 默认入口 main 对应远端会话 ssh-main；其余标签 key 即会话名。
  const session = tab.tmuxSession ?? 'ssh-main'
  const live = tab.state === 'live'

  useEffect(() => {
    if (!live) return
    let cancelled = false
    const tick = (): void => {
      if (!cancelled) void refreshTmuxWindows(tab.key, device, session)
    }
    tick()
    const timer = setInterval(tick, WINDOWS_POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [live, tab.key, device, session, refreshTmuxWindows])

  const windows = windowsState?.windows ?? []
  // 列表为空的三种可能：还没拉到、远端无 tmux（windows null 落成 []）、会话没了。
  // 前两种不该占一条空栏，统一不渲染；有 error 时短暂提示。
  if (!live || (windows.length === 0 && !windowsState?.error)) return null

  return (
    <div className="tmux-window-bar" role="tablist" aria-label="tmux window 列表">
      {windows.map((window) => (
        <span
          key={window.index}
          className={window.active ? 'tmux-window-item active' : 'tmux-window-item'}
          title={`${window.name}（${window.panes} 窗格）`}
          onClick={() => void selectTmuxWindow(tab.key, device, session, window.index)}
        >
          <span className="tmux-window-index">{window.index}</span>
          <span className="tmux-window-name">{window.name}</span>
          <button
            type="button"
            className="tmux-window-close"
            aria-label={`关闭 window ${window.index}`}
            title="关闭 window（其中进程一并结束）"
            onClick={(event) => {
              event.stopPropagation()
              void killTmuxWindow(tab.key, device, session, window.index)
            }}
          >
            ×
          </button>
        </span>
      ))}
      <button
        type="button"
        className="tmux-window-new"
        aria-label="新建 window"
        title="新建 window"
        onClick={() => void createTmuxWindow(tab.key, device, session)}
      >
        +
      </button>
      {windowsState?.error ? (
        <span className="tmux-window-error" title={windowsState.error}>
          window 列表获取失败
        </span>
      ) : null}
    </div>
  )
}
