import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, parse } from '@ursi/location'
import { createPtyRelay } from '@ursi/pty-relay'
import { homes } from '../config/registry.ts'
import { defaultHomeIfValid, HomeError } from '../shared/pi-home.ts'
import {
  detachRuntime,
  getEntity,
  markWebOriginated,
  syncRuntime,
} from '../sessions/registry.ts'
import { detectPlugin } from './live-sessions.ts'
import { getResourceEngine, resolvePiCwdUri, resolveRemotePiHome, shellQuote } from './remote.ts'

/**
 * Pi TUI 的终端桥接。WS 握手、帧编解码与 PTY 生命周期归 `@ursi/pty-relay`，
 * 这里只回答 pi 自己的问题：启动命令怎么拼、会话身份怎么登记、退出后清什么。
 *
 * 1. 每个会话绑定确定性的 tmux 会话名 `pi-<id前12位>`，目录取自会话实体（远程是 ssh:// URI）。
 * 2. PTY 一律经 `@ursi/resource-engine.openPty` 打开：本机 file:// 与远程 ssh:// 同一条路径。
 *    命令包在 `sh -lc` 里，使 ~/.local/bin、/opt/homebrew/bin 进 PATH。
 * 3. 若该会话已在某个 tmux pane 中运行（通过心跳 `tmuxPane` 反查），直接 attach 那个 tmux 会话；
 *    否则 `tmux new-session -A -s pi-<shortId> -c <cwd> -- env PI_CODING_AGENT_DIR=<home> pi ...`。
 * 4. 启动失败以 error 帧回给页面并撤登记，服务进程不退出。
 */

const PI_BIN = process.env.PI_BIN?.trim() || 'pi'
const REPO_EXTENSION_PATH = fileURLToPath(
  new URL('../../extension/pi-session-heartbeat.ts', import.meta.url),
)

const cachedTmuxAvailable = new Map<string, boolean>()

function tmuxCacheKey(locationUri: string): string {
  try {
    const loc = parse(locationUri)
    return loc.scheme === 'ssh' && loc.device ? `ssh:${loc.device}` : 'local'
  } catch {
    return 'local'
  }
}

export async function isTmuxAvailable(locationUri = build('file', '/').uri): Promise<boolean> {
  const key = tmuxCacheKey(locationUri)
  const cached = cachedTmuxAvailable.get(key)
  if (cached !== undefined) return cached
  try {
    const res = await getResourceEngine().exec(locationUri, 'tmux', ['-V'], 3_000)
    const ok = res.exitCode === 0
    cachedTmuxAvailable.set(key, ok)
    return ok
  } catch {
    cachedTmuxAvailable.set(key, false)
    return false
  }
}

export function tmuxSessionNameOf(sessionId: string): string {
  const clean = sessionId.replace(/[^a-zA-Z0-9_-]/g, '')
  return `pi-${clean.slice(0, 12) || 'session'}`
}

export function tuiInstanceIdOf(sessionId: string): string {
  return `tui:${sessionId}`
}

/** 清理本会话在 pi home 下的心跳残留文件（本机与远程统一走 ResourceEngine）。 */
export async function removeHeartbeatFile(
  homePath: string | null,
  sessionId: string,
  locationUri?: string | null,
): Promise<void> {
  if (!homePath) return
  try {
    let homeUri: string
    if (homePath.startsWith('file://') || homePath.startsWith('ssh://')) {
      homeUri = homePath
    } else if (locationUri?.startsWith('ssh://')) {
      const loc = parse(locationUri)
      homeUri = loc.device ? build('ssh', loc.device, homePath).uri : build('file', homePath).uri
    } else {
      homeUri = build('file', homePath).uri
    }
    await getResourceEngine().delete(homeUri, ['state', 'running-sessions', `${sessionId}.json`])
  } catch {
    // ignore
  }
}

async function fileExistsViaEngine(absPath: string): Promise<boolean> {
  try {
    const info = await getResourceEngine().stat(build('file', dirname(absPath)).uri, [basename(absPath)])
    return info.type === 'file'
  } catch {
    return false
  }
}

export interface PiTerminalLaunchSpec {
  sessionId: string
  isNew: boolean
  home?: string | null
  cwd: string
  cols: number
  rows: number
  model?: string | null
  thinkingLevel?: string | null
  initialPrompt?: string | null
}

function resolveHomePath(requestedHome?: string | null, entityHome?: string | null): string {
  if (entityHome) return entityHome
  if (requestedHome?.trim()) {
    const raw = requestedHome.trim()
    const match = homes.list().find((h) => h.id === raw || h.path === raw)
    if (match) return match.path
    return raw
  }
  const def = defaultHomeIfValid() ?? homes.list().find((h) => h.valid)?.path
  if (!def) {
    throw new HomeError('未找到可用的 pi home，请先在配置页登记或初始化一个 pi home', 400, 'home_missing')
  }
  return def
}

export interface PiTerminalLaunch {
  kind: 'local' | 'ssh'
  device: string | null
  /** 传给 resource-engine 的位置 URI，远程为 ssh://，本机为 file:// */
  locationUri: string
  /** PTY 里执行的命令（已包在登录 shell 内） */
  command: string[]
  tmuxSession: string | null
  cwd: string
  /** pi 在哪台机器上跑就用哪台机器的 home：远程是设备上的路径，不是本机的 */
  homePath: string
}

/**
 * 构造专职化的 pi CLI TUI 启动命令（本机与远程 ssh:// 同构，都包在登录 shell 里）。
 * 远程目录时 pi home 取设备上的 `~/.pi/agent`，本机登记的 home 对远程没有意义。
 */
export async function buildPiTerminalCommand(spec: PiTerminalLaunchSpec): Promise<PiTerminalLaunch> {
  const existing = getEntity(spec.sessionId)
  const entityHome = existing?.origin.kind === 'home' ? existing.origin.homePath : null
  const resolved = resolvePiCwdUri(spec.cwd || existing?.cwd || '')
  const cwd = resolved.cwd
  if (resolved.kind === 'local') {
    try {
      await getResourceEngine().realize(resolved.locationUri)
    } catch {
      throw new HomeError(`工作目录不存在：${cwd}`, 409, 'cwd_missing', { cwd })
    }
  }
  const homePath =
    resolved.kind === 'ssh' ? await resolveRemotePiHome(resolved.device!) : resolveHomePath(spec.home, entityHome)

  const piCmd: string[] = [PI_BIN]
  if (
    resolved.kind === 'local' &&
    !spec.isNew &&
    existing?.filePath &&
    (await fileExistsViaEngine(existing.filePath))
  ) {
    piCmd.push('--session', existing.filePath)
  } else {
    piCmd.push('--session-id', spec.sessionId)
    piCmd.push('--session-dir', join(homePath, 'sessions'))
  }
  if (spec.model?.trim()) {
    piCmd.push('--model', spec.model.trim())
  }
  if (spec.thinkingLevel?.trim()) {
    piCmd.push('--thinking', spec.thinkingLevel.trim())
  }
  // 若该 pi home 未安装心跳扩展，则通过 -e 临时注入仓库内置心跳扩展以保证遥测可用（只对本机 home 有效）
  if (resolved.kind === 'local' && !detectPlugin(homePath) && (await fileExistsViaEngine(REPO_EXTENSION_PATH))) {
    piCmd.push('-e', REPO_EXTENSION_PATH)
  }
  if (spec.initialPrompt?.trim()) {
    piCmd.push('--', spec.initialPrompt.trim())
  }

  const quotedPi = ['env', `PI_CODING_AGENT_DIR=${homePath}`, ...piCmd].map(shellQuote).join(' ')
  const quotedCwd = shellQuote(cwd)
  const tmuxSession = tmuxSessionNameOf(spec.sessionId)
  const paneTarget = existing?.telemetry.tmuxPane?.trim()

  // 本机与远程同构：tmux 已有该会话（外部终端启动）就 attach 到它的实际会话名，否则新建受管会话
  const script = paneTarget
    ? `if command -v tmux >/dev/null 2>&1; then S=$(tmux list-panes -a -F '#{pane_id}|#{session_name}' 2>/dev/null | awk -F'|' -v p=${shellQuote(paneTarget)} '$1==p{print $2; exit}'); if [ -n "$S" ]; then exec tmux attach-session -t "$S"; fi; exec tmux new-session -A -s ${shellQuote(tmuxSession)} -c ${quotedCwd} -- ${quotedPi}; else cd ${quotedCwd} && exec ${quotedPi}; fi`
    : `if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ${shellQuote(tmuxSession)} -c ${quotedCwd} -- ${quotedPi}; else cd ${quotedCwd} && exec ${quotedPi}; fi`

  return {
    kind: resolved.kind,
    device: resolved.device,
    locationUri: resolved.locationUri,
    command: ['sh', '-lc', script],
    tmuxSession,
    cwd,
    homePath,
  }
}

/** 关掉会话对应的受管 tmux 会话：本机与远程统一经资源引擎执行。 */
export async function killManagedTmuxSessionWhere(
  sessionId: string,
  locationUri: string | null | undefined,
): Promise<boolean> {
  const tmuxSession = tmuxSessionNameOf(sessionId)
  const targetUri =
    locationUri && locationUri.trim() ? resolvePiCwdUri(locationUri).locationUri : build('file', '/').uri
  try {
    const res = await getResourceEngine().exec(targetUri, 'tmux', ['kill-session', '-t', tmuxSession], 4_000)
    return res.exitCode === 0
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// PTY 桥接：终端本体交给 @ursi/pty-relay，这里只回答 pi 自己的问题
// ---------------------------------------------------------------------------

export const TERMINAL_PATH_PATTERN = /^\/api\/sessions\/([^/]+)\/terminal$/

/** 中继交还给回调的业务上下文：启动期算出的 home、位置与会话文件。 */
interface PiRelayData {
  homePath: string
  locationUri: string
  tmuxSession: string | null
}

export const terminalRelay = createPtyRelay<PiRelayData>(TERMINAL_PATH_PATTERN, {
  engine: () => getResourceEngine(),
  hooks: {
    async launch({ sessionId, size, url }) {
      // 解析远程 home 要走一次 ssh，期间对端可能已断开：中继自己会复查。
      const launch = await buildPiTerminalCommand({
        sessionId,
        isNew: url.searchParams.get('new') === '1',
        home: url.searchParams.get('home'),
        cwd: url.searchParams.get('cwd') ?? '',
        cols: size.cols,
        rows: size.rows,
        model: url.searchParams.get('model'),
        thinkingLevel: url.searchParams.get('thinkingLevel'),
        initialPrompt: url.searchParams.get('prompt'),
      })
      return {
        locationUri: launch.locationUri,
        command: launch.command,
        env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' },
        meta: {
          type: 'meta',
          sessionId,
          tmuxSession: launch.tmuxSession,
          cwd: launch.locationUri,
          homePath: launch.homePath,
        },
        data: {
          homePath: launch.homePath,
          locationUri: launch.locationUri,
          tmuxSession: launch.tmuxSession,
        },
      }
    },
    onOpen({ sessionId, url, data }, handle) {
      void handle
      const existing = getEntity(sessionId)
      const isNew = url.searchParams.get('new') === '1'
      if (!existing || existing.originated === 'web' || isNew) markWebOriginated(sessionId)
      const model = url.searchParams.get('model')
      const thinkingLevel = url.searchParams.get('thinkingLevel')
      syncRuntime({
        sessionId,
        instanceId: tuiInstanceIdOf(sessionId),
        homePath: data.homePath,
        kind: 'chat',
        filePath: existing?.filePath ?? null,
        cwd: data.locationUri,
        title: existing?.title ?? null,
        firstMessage: url.searchParams.get('prompt') ?? existing?.firstMessage ?? null,
        toState: 'ready',
        ...(model ? { model: { provider: '', modelId: model, thinkingLevel: thinkingLevel ?? '' } } : {}),
      })
    },
    onExit({ sessionId, data }) {
      // 用户在 TUI 内退出 pi：收掉受管 tmux 会话、心跳残留与运行时登记
      void killManagedTmuxSessionWhere(sessionId, data.locationUri)
      void removeHeartbeatFile(data.homePath, sessionId, data.locationUri)
      detachRuntime(sessionId, tuiInstanceIdOf(sessionId))
    },
    onDetachedExit({ sessionId, data }) {
      // 页面早走了，TUI 才退出：同样清干净，但不再改登记（页面已不在看）。
      void killManagedTmuxSessionWhere(sessionId, data.locationUri)
      void removeHeartbeatFile(data.homePath, sessionId, data.locationUri)
      detachRuntime(sessionId, tuiInstanceIdOf(sessionId))
    },
    onError({ sessionId }) {
      detachRuntime(sessionId, tuiInstanceIdOf(sessionId))
    },
  },
})
