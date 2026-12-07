/**
 * Pi Coding Agent sidebar-title 扩展：
 * 在生命周期事件触发时通过 `tmux set-option` 写入 `@status`（running/idle）与 `@title`。
 */
import { execFileSync } from 'node:child_process'

export interface PiHookApi {
  on: (event: string, handler: (payload: Record<string, unknown>) => void) => void
}

export interface SidebarTitleOptions {
  tmuxTarget?: string
  setTmuxOption?: (target: string, key: string, value: string) => void
}

function defaultSetTmuxOption(target: string, key: string, value: string): void {
  execFileSync('tmux', ['set-option', '-t', target, key, value], { stdio: 'ignore', timeout: 2_000 })
}

export function normalizePiTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.replace(/\s+/g, ' ').trim()
  if (!text) return null
  return text.length > 120 ? `${text.slice(0, 120).trimEnd()}…` : text
}

export function registerSidebarTitleExtension(pi: PiHookApi, options: SidebarTitleOptions = {}): void {
  const write = (key: string, value: string) => {
    const target = options.tmuxTarget || process.env.TMUX_PANE || ''
    if (!target) return
    const setOption = options.setTmuxOption || defaultSetTmuxOption
    try {
      setOption(target, key, value)
    } catch {
      // 旁路状态写入失败不影响 Pi 主循环
    }
  }

  pi.on('session_start', () => write('@status', 'idle'))
  pi.on('agent_start', () => write('@status', 'running'))
  pi.on('agent_end', () => write('@status', 'idle'))
  pi.on('input', (ev) => {
    const title = normalizePiTitle(ev?.text)
    if (title) write('@title', title)
  })
}

export default function registerPiSidebarTitle(pi: PiHookApi): void {
  registerSidebarTitleExtension(pi)
}
