import { build, parse } from '@ursi/location'

/** 与 `@ursi/resource-engine` 兼容的最小命令执行器接口。 */
export interface TmuxExecEngine {
  exec(
    cwdUri: string,
    command: string,
    args: string[],
    timeoutMs?: number,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>
}

export interface TmuxLaunchSpec {
  /** 会话名前缀（如 `agy`、`pi`）。 */
  prefix: string
  /** 业务会话完整标识。 */
  sessionId: string
  /** 目标工作目录位置 URI（`file://...` 或 `ssh://<device>/...`）。 */
  locationUri: string
  /** 目标工作目录路径（本机或远程上的绝对路径）。 */
  cwd: string
  /** 在 tmux 窗格内启动的命令与参数数组。 */
  argv: string[]
  /** 需要注入到窗格启动命令前的环境变量。 */
  commandEnv?: Record<string, string>
  /** 已知的 tmux pane ID（如 `%3`），存在时优先直接附着对应会话。 */
  tmuxPane?: string | null
  /** 显式指定已存在的 tmux 会话名（用于未按前缀命名的会话）。 */
  tmuxSession?: string | null
}

export interface TmuxLaunchResult {
  locationUri: string
  command: string[]
  tmuxSession: string
  cwd: string
}

export interface TmuxSessionRecord {
  sessionId: string
  tmuxSession: string
  tmuxPane: string
  panePid: number
  cwd: string
  locationUri: string
  device: string | null
  /** 当前窗格前台命令（`#{pane_current_command}`）。 */
  cmd: string
  /** 通过 tmux `@status` 暴露的运行状态（未设置时为 null）。 */
  status: 'running' | 'idle' | null
  /** 通过 tmux `@title` 暴露的会话标题（未设置时为 null）。 */
  title: string | null
}

const TMUX_LS_FORMAT =
  '#{session_name}\t#{pane_current_path}\t#{pane_current_command}\t#{@status}\t#{@title}\t#{pane_id}\t#{pane_pid}\t#{@ursi_session_id}\t#{@ursi_cwd}'

const cachedTmuxAvailable = new Map<string, boolean>()

/** 对单个 shell 参数进行单引号转义。 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

/** 构造确定性的受管 tmux 会话名：`<prefix>-<shortId>`。 */
export function tmuxSessionNameOf(prefix: string, sessionId: string): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '') || 'ursi'
  const cleanId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '')
  return `${cleanPrefix}-${cleanId.slice(0, 12) || 'main'}`
}

/** 构造 PTY 环境变量：在缺失 UTF-8 locale 时兜底补齐 `en_US.UTF-8`。 */
export function buildPtyEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  }
  const locale = baseEnv.LC_ALL || baseEnv.LC_CTYPE || baseEnv.LANG || ''
  if (!/utf-?8/i.test(locale)) {
    env.LANG = 'en_US.UTF-8'
    env.LC_CTYPE = 'en_US.UTF-8'
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (typeof v === 'string') env[k] = v
    }
  }
  return env
}

function tmuxAvailabilityKey(locationUri: string): string {
  try {
    const loc = parse(locationUri)
    return loc.scheme === 'ssh' && loc.device ? `ssh:${loc.device}` : 'local'
  } catch {
    return 'local'
  }
}

/** 检测本机或远程目标位置是否可用 `tmux`（按设备缓存结果）。 */
export async function isTmuxAvailable(
  engine: TmuxExecEngine,
  locationUri = build('file', '/').uri,
): Promise<boolean> {
  const key = tmuxAvailabilityKey(locationUri)
  const cached = cachedTmuxAvailable.get(key)
  if (cached !== undefined) return cached
  try {
    const res = await engine.exec(locationUri, 'tmux', ['-V'], 3_000)
    const ok = res.exitCode === 0
    cachedTmuxAvailable.set(key, ok)
    return ok
  } catch {
    cachedTmuxAvailable.set(key, false)
    return false
  }
}

/** 构造基于 tmux 的统一终端启动命令（要求目标环境具备 tmux）。 */
export function buildTmuxLaunch(spec: TmuxLaunchSpec): TmuxLaunchResult {
  const tmuxSession = spec.tmuxSession?.trim() || tmuxSessionNameOf(spec.prefix, spec.sessionId)
  const quotedTmux = shellQuote(tmuxSession)
  const quotedCwd = shellQuote(spec.cwd)
  const quotedSessionId = shellQuote(spec.sessionId)
  const quotedLocationUri = shellQuote(spec.locationUri)

  const envEntries = Object.entries(spec.commandEnv ?? {}).filter(([, v]) => typeof v === 'string' && v.length > 0)
  const envPrefix = envEntries.length > 0
    ? `env ${envEntries.map(([k, v]) => shellQuote(`${k}=${v}`)).join(' ')} `
    : ''
  const hasArgv = spec.argv.length > 0
  const innerCmd = hasArgv
    ? `${envPrefix}${spec.argv.map(shellQuote).join(' ')}`
    : envPrefix
      ? `${envPrefix}sh -lc 'exec "\${SHELL:-/bin/sh}"'`
      : ''
  const cmdSuffix = innerCmd ? ` -- ${innerCmd}` : ''

  const applyOptions = (target: string) =>
    '{ ' +
    [
      `tmux -u set-option -t ${target} mouse on`,
      `tmux -u set-option -t ${target} set-clipboard on`,
      `tmux -u set-option -t ${target} allow-passthrough on`,
      `tmux -u set-option -t ${target} @ursi_session_id ${quotedSessionId}`,
      `tmux -u set-option -t ${target} @ursi_cwd ${quotedLocationUri}`,
    ].join('; ') +
    '; } 2>/dev/null'

  const paneTarget = spec.tmuxPane?.trim()
  const attachBranch = paneTarget
    ? `S=$(tmux list-panes -a -F '#{pane_id}|#{session_name}' 2>/dev/null | awk -F'|' -v p=${shellQuote(paneTarget)} '$1==p{print $2; exit}'); if [ -n "$S" ]; then ${applyOptions('"$S"')}; exec tmux -u attach-session -t "$S"; fi; `
    : ''

  const createAndAttach =
    `(tmux -u has-session -t ${quotedTmux} 2>/dev/null || tmux -u new-session -d -s ${quotedTmux} -c ${quotedCwd}${cmdSuffix}) && ` +
    `{ ${applyOptions(quotedTmux)}; exec tmux -u attach-session -t ${quotedTmux}; }`

  const script =
    `if ! command -v tmux >/dev/null 2>&1; then echo "tmux is required" >&2; exit 127; fi; ` +
    `${attachBranch}${createAndAttach}`

  return {
    locationUri: spec.locationUri,
    command: ['sh', '-lc', script],
    tmuxSession,
    cwd: spec.cwd,
  }
}

/** 终止指定受管 tmux 会话。 */
export async function killTmuxSession(
  engine: TmuxExecEngine,
  prefix: string,
  sessionId: string,
  locationUri = build('file', '/').uri,
  tmuxSessionOverride?: string | null,
): Promise<boolean> {
  const targetSession = tmuxSessionOverride?.trim() || tmuxSessionNameOf(prefix, sessionId)
  try {
    const res = await engine.exec(
      locationUri,
      'tmux',
      ['kill-session', '-t', targetSession],
      5_000,
    )
    return res.exitCode === 0
  } catch {
    return false
  }
}

function deviceFromUri(uri: string): string | null {
  try {
    const loc = parse(uri)
    return loc.scheme === 'ssh' && loc.device ? loc.device : null
  } catch {
    return null
  }
}

/** 解析 `tmux ls -F ...` 输出；`prefix` 为 `*` 时返回全部会话。 */
export function parseTmuxLsOutput(
  stdout: string,
  prefix: string,
  device: string | null = null,
): Map<string, TmuxSessionRecord> {
  const matchAll = prefix === '*' || prefix === ''
  const cleanPrefix = matchAll ? '' : `${prefix.replace(/[^a-zA-Z0-9_-]/g, '') || 'ursi'}-`
  const found = new Map<string, TmuxSessionRecord>()

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trimEnd()
    if (!line) continue
    const [
      tmuxSession = '',
      paneCwd = '',
      paneCmd = '',
      rawStatus = '',
      rawTitle = '',
      tmuxPane = '',
      pidRaw = '',
      metaId = '',
      metaCwd = '',
    ] = line.split('\t')
    if (!tmuxSession) continue
    if (!matchAll && !tmuxSession.startsWith(cleanPrefix)) continue

    const fallbackId = cleanPrefix && tmuxSession.startsWith(cleanPrefix)
      ? tmuxSession.slice(cleanPrefix.length)
      : tmuxSession
    const sessionId = metaId.trim() || fallbackId
    if (!sessionId) continue

    const panePid = Number(pidRaw)
    const cwd = paneCwd.trim() || '/'
    const locationUri = metaCwd.trim() || (device ? build('ssh', device, cwd).uri : build('file', cwd).uri)
    const status = rawStatus === 'running' ? 'running' : rawStatus === 'idle' ? 'idle' : null

    found.set(sessionId, {
      sessionId,
      tmuxSession,
      tmuxPane: tmuxPane.trim(),
      panePid: Number.isInteger(panePid) && panePid > 0 ? panePid : 0,
      cwd,
      locationUri,
      device,
      cmd: paneCmd.trim(),
      status,
      title: rawTitle.trim() || null,
    })
  }

  return found
}

/** 通过 `tmux ls -F ...` 严格扫描目标位置上的受管会话（`prefix` 为 `*` 时扫描全部会话）。 */
export async function scanTmuxSessionsStrict(
  engine: TmuxExecEngine,
  prefix: string,
  homeUri = build('file', '/').uri,
): Promise<Map<string, TmuxSessionRecord>> {
  const matchAll = prefix === '*' || prefix === ''
  const cleanPrefix = matchAll ? '' : `${prefix.replace(/[^a-zA-Z0-9_-]/g, '') || 'ursi'}-`
  const cmd = matchAll
    ? `tmux ls -F ${shellQuote(TMUX_LS_FORMAT)} 2>/dev/null || true`
    : `tmux ls -F ${shellQuote(TMUX_LS_FORMAT)} 2>/dev/null | grep ${shellQuote(`^${cleanPrefix}`)} || true`
  const res = await engine.exec(homeUri, 'sh', ['-c', cmd], 10_000)
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || `tmux ls exited with code ${res.exitCode}`)
  }
  return parseTmuxLsOutput(res.stdout, prefix, deviceFromUri(homeUri))
}

/** 扫描目标位置上的受管 tmux 会话；失败时降级返回空 Map。 */
export async function scanTmuxSessions(
  engine: TmuxExecEngine,
  prefix: string,
  homeUri = build('file', '/').uri,
): Promise<Map<string, TmuxSessionRecord>> {
  try {
    return await scanTmuxSessionsStrict(engine, prefix, homeUri)
  } catch {
    return new Map()
  }
}
