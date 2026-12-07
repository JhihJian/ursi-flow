import { homedir } from 'node:os'
import { createPtyRelay } from '@ursi/pty-relay'
import { AGY_BIN } from './config.ts'
import {
  endDetachedLocalSession,
  getAgySession,
  registerLocalSession,
  releaseLocalSessionPty,
  removeHeartbeatFile,
  removeLocalSession,
  resolveCwdUri,
  retainLocalSessionPty,
  setSessionExitHook,
  tmuxSessionNameOf,
} from './live-sessions.ts'
import { getResourceEngine, shellQuote } from './remote.ts'

let cachedTmuxAvailable: boolean | null = null

async function runTmux(args: string[], cwdUri = `file://${homedir()}`): Promise<boolean> {
  try {
    return (await getResourceEngine().exec(cwdUri, 'tmux', args, 5_000)).exitCode === 0
  } catch {
    return false
  }
}

export async function isTmuxAvailable(): Promise<boolean> {
  return (cachedTmuxAvailable ??= await runTmux(['-V']))
}

export interface AgyTerminalLaunchSpec {
  sessionId: string
  isNew: boolean
  cwd: string
  cols: number
  rows: number
  model?: string | null
  mode?: string | null
  effort?: string | null
  initialPrompt?: string | null
}

export interface AgyTerminalLaunch {
  kind: 'local' | 'ssh'
  device: string | null
  locationUri: string
  command: string[]
  tmuxSession: string | null
  cwd: string
}

/** 构造 PTY 环境变量：在 macOS launchd / 非交互 SSH 缺失 UTF-8 locale 时兜底补上 en_US.UTF-8。 */
export function buildPtyEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  }
  const locale = baseEnv.LC_ALL || baseEnv.LC_CTYPE || baseEnv.LANG || ''
  if (!/utf-?8/i.test(locale)) {
    env.LANG = 'en_US.UTF-8'
    env.LC_CTYPE = 'en_US.UTF-8'
  }
  return env
}

/** 构造专职化的 agy CLI TUI 启动命令（本机与远程 ssh:// 同构）。 */
export function buildAgyTerminalCommand(spec: AgyTerminalLaunchSpec): AgyTerminalLaunch {
  const existing = getAgySession(spec.sessionId)
  const resolved = resolveCwdUri(spec.cwd || existing?.cwd || existing?.locationUri)
  const agyCmd: string[] = [AGY_BIN]
  if (!spec.isNew && existing?.disk && existing.disk.stepCount > 0) agyCmd.push('--conversation', spec.sessionId)
  if (spec.model?.trim()) agyCmd.push('--model', spec.model.trim())
  if (spec.mode?.trim()) agyCmd.push('--mode', spec.mode.trim())
  if (spec.effort?.trim()) agyCmd.push('--effort', spec.effort.trim())
  if (spec.initialPrompt?.trim()) agyCmd.push('-i', spec.initialPrompt.trim())

  const quotedAgy = agyCmd.map(shellQuote).join(' ')
  const quotedCwd = shellQuote(resolved.cwd)
  const tmuxSession = tmuxSessionNameOf(spec.sessionId)
  const paneTarget = existing?.telemetry.tmuxPane?.trim()
  const quotedTmux = shellQuote(tmuxSession)
  const tmuxOpts = (target: string) =>
    `tmux -u set-option -t ${target} mouse on; tmux -u set-option -t ${target} set-clipboard on; tmux -u set-option -t ${target} allow-passthrough on 2>/dev/null`
  const fallbackNew = `tmux -u has-session -t ${quotedTmux} 2>/dev/null || tmux -u new-session -d -s ${quotedTmux} -c ${quotedCwd} -- ${quotedAgy}; ${tmuxOpts(quotedTmux)}; exec tmux -u attach-session -t ${quotedTmux}`
  const attachBranch = paneTarget
    ? `S=$(tmux list-panes -a -F '#{pane_id}|#{session_name}' 2>/dev/null | awk -F'|' -v p=${shellQuote(paneTarget)} '$1==p{print $2; exit}'); if [ -n "$S" ]; then ${tmuxOpts('"$S"')}; exec tmux -u attach-session -t "$S"; fi; `
    : ''
  const script = `if command -v tmux >/dev/null 2>&1; then ${attachBranch}${fallbackNew}; else cd ${quotedCwd} && exec ${quotedAgy}; fi`

  return {
    kind: resolved.kind,
    device: resolved.device,
    locationUri: resolved.locationUri,
    command: ['sh', '-lc', script],
    tmuxSession,
    cwd: resolved.cwd,
  }
}

/** 关闭指定会话对应的受管 tmux 会话（`agy-<shortId>`），支持本机与远程 `ssh://`。 */
export async function killManagedTmuxSession(
  sessionId: string,
  _tmuxPane?: string | null,
  locationUri?: string | null,
): Promise<boolean> {
  return runTmux(['kill-session', '-t', tmuxSessionNameOf(sessionId)], locationUri || `file://${homedir()}`)
}

setSessionExitHook(({ sessionId, wasManagedWeb, locationUri }) => {
  if (wasManagedWeb) void killManagedTmuxSession(sessionId, null, locationUri)
})

// ---------------------------------------------------------------------------
// PTY 桥接：终端本体交给 @ursi/pty-relay，这里只回答 agy 自己的问题
// ---------------------------------------------------------------------------

export const TERMINAL_PATH_PATTERN = /^\/api\/sessions\/([^/]+)\/terminal$/

/** 中继交还给回调的业务上下文：启动期算出的位置与受管 tmux 会话名。 */
interface AgyRelayData {
  locationUri: string
  tmuxSession: string | null
}

export const terminalRelay = createPtyRelay<AgyRelayData>(TERMINAL_PATH_PATTERN, {
  engine: () => getResourceEngine(),
  hooks: {
    launch({ sessionId, size, url }) {
      const q = (key: string): string | null => url.searchParams.get(key)
      const launch = buildAgyTerminalCommand({
        sessionId,
        isNew: q('new') === '1',
        cwd: q('cwd') ?? '',
        cols: size.cols,
        rows: size.rows,
        model: q('model'),
        mode: q('mode'),
        effort: q('effort'),
        initialPrompt: q('prompt'),
      })
      return {
        locationUri: launch.locationUri,
        command: launch.command,
        env: buildPtyEnv(),
        meta: {
          type: 'meta',
          sessionId,
          tmuxSession: launch.tmuxSession,
          cwd: launch.locationUri,
        },
        data: { locationUri: launch.locationUri, tmuxSession: launch.tmuxSession },
      }
    },
    onOpen({ sessionId, url, data }, handle) {
      void handle
      const existing = getAgySession(sessionId)
      registerLocalSession({
        id: sessionId,
        kind: 'chat',
        cwd: data.locationUri,
        title: existing?.title ?? null,
        firstMessage: url.searchParams.get('prompt') ?? existing?.firstMessage ?? null,
        model: url.searchParams.get('model'),
        mode: url.searchParams.get('mode'),
        effort: url.searchParams.get('effort'),
        startedAt: existing?.telemetry.startedAt ?? Date.now(),
        updatedAt: Date.now(),
        pid: process.pid,
        status: 'idle',
      })
      retainLocalSessionPty(sessionId)
    },
    onExit({ sessionId, data }) {
      releaseLocalSessionPty(sessionId)
      void killManagedTmuxSession(sessionId, null, data.locationUri)
      void removeHeartbeatFile(sessionId, data.locationUri)
      removeLocalSession(sessionId)
    },
    onDetachedExit({ sessionId }) {
      // 页面早走了，TUI 才退出：只结束本地登记，不再改页面状态。
      releaseLocalSessionPty(sessionId)
      endDetachedLocalSession(sessionId)
    },
    onError({ sessionId }) {
      releaseLocalSessionPty(sessionId)
      removeLocalSession(sessionId)
    },
    onDetach({ sessionId }) {
      releaseLocalSessionPty(sessionId)
    },
  },
})
