import { homedir } from 'node:os'
import { createPtyRelay } from '@ursi/pty-relay'
import {
  buildPtyEnv,
  buildTmuxLaunch,
  isTmuxAvailable as checkTmuxAvailable,
  killTmuxSession,
  tmuxSessionNameOf as formatTmuxSessionName,
} from '@ursi/tmux-session'
import { AGY_BIN } from './config.ts'
import {
  getAgySession,
  registerLocalSession,
  removeLocalSession,
  resolveCwdUri,
  setSessionExitHook,
} from './live-sessions.ts'
import { getResourceEngine } from './remote.ts'

export { buildPtyEnv }

export async function isTmuxAvailable(): Promise<boolean> {
  return checkTmuxAvailable(getResourceEngine(), `file://${homedir()}`)
}

export const tmuxSessionNameOf = (id: string): string => formatTmuxSessionName('agy', id)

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

/** 构造专职化的 agy CLI TUI 启动命令（基于 `@ursi/tmux-session`，本机与远程 ssh:// 同构）。 */
export function buildAgyTerminalCommand(spec: AgyTerminalLaunchSpec): AgyTerminalLaunch {
  const existing = getAgySession(spec.sessionId)
  const resolved = resolveCwdUri(spec.cwd || existing?.cwd || existing?.locationUri)
  const agyCmd: string[] = [AGY_BIN]
  if (!spec.isNew && existing?.disk && existing.disk.stepCount > 0) agyCmd.push('--conversation', spec.sessionId)
  if (spec.model?.trim()) agyCmd.push('--model', spec.model.trim())
  if (spec.mode?.trim()) agyCmd.push('--mode', spec.mode.trim())
  if (spec.effort?.trim()) agyCmd.push('--effort', spec.effort.trim())
  if (spec.initialPrompt?.trim()) agyCmd.push('-i', spec.initialPrompt.trim())

  const launch = buildTmuxLaunch({
    prefix: 'agy',
    sessionId: spec.sessionId,
    locationUri: resolved.locationUri,
    cwd: resolved.cwd,
    argv: agyCmd,
    tmuxPane: existing?.telemetry.tmuxPane,
  })

  return {
    kind: resolved.kind,
    device: resolved.device,
    locationUri: launch.locationUri,
    command: launch.command,
    tmuxSession: launch.tmuxSession,
    cwd: launch.cwd,
  }
}

/** 关闭指定会话对应的受管 tmux 会话（`agy-<shortId>`），支持本机与远程 `ssh://`。 */
export async function killManagedTmuxSession(
  sessionId: string,
  _tmuxPane?: string | null,
  locationUri?: string | null,
): Promise<boolean> {
  return killTmuxSession(getResourceEngine(), 'agy', sessionId, locationUri || `file://${homedir()}`)
}

setSessionExitHook(({ sessionId, wasManagedWeb, locationUri }) => {
  if (wasManagedWeb) void killManagedTmuxSession(sessionId, null, locationUri)
})

// ---------------------------------------------------------------------------
// PTY 桥接：终端本体交给 @ursi/pty-relay，tmux 会话交给 @ursi/tmux-session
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
    },
    onExit({ sessionId, data }) {
      void killManagedTmuxSession(sessionId, null, data.locationUri)
      removeLocalSession(sessionId)
    },
    onDetachedExit({ sessionId }) {
      removeLocalSession(sessionId)
    },
    onError({ sessionId }) {
      removeLocalSession(sessionId)
    },
  },
})
