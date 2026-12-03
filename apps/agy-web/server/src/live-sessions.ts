import { homedir, hostname } from 'node:os'
import { basename as pathBasename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { basename, build, parse } from '@ursi/location'
import { createSqliteQuery } from '@ursi/sqlite-query'
import { AGY_HOME, AgyError } from './config.ts'
import {
  ensureLocalDir,
  getResourceEngine,
  isRemoteEnabled,
  isSelfDevice,
  listRegisteredDevices,
  resolveRemoteAgyHome,
} from './remote.ts'
import type {
  AgySessionEntity,
  SessionPhase,
  SessionRuntimeFact,
  SessionTokens,
} from './types.ts'

const HOST = hostname()
export const HEARTBEAT_STALE_MS = 60_000
export const PRESENCE_SCAN_MS = 2_000
const REPO_APP_ROOT = fileURLToPath(new URL('../..', import.meta.url))
export const HEARTBEAT_PLUGIN_ID = 'agy-session-heartbeat'
const PLUGIN_FILES = ['plugin.json', 'hooks.json', 'heartbeat.mjs'] as const

const num = (v: unknown, fb = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fb)
const str = (v: unknown, fb: string | null = null): string | null => (typeof v === 'string' && v ? v : fb)
const isAlivePid = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' }
}

export interface HeartbeatFileRecord {
  sessionId: string
  host: string
  pid: number
  sessionFile: string | null
  parentSessionFile: string | null
  tmuxPane: string | null
  cwd: string
  name: string | null
  firstMessage: string | null
  latestMessage: string | null
  mode: string
  model: string | null
  status: 'running' | 'idle'
  startedAt: number
  updatedAt: number
  completedTurns: number
  tokens: SessionTokens
  phase: SessionPhase
}

export interface PresenceLockInfo {
  conversationId: string
  pid: number
  cwd: string
  tmuxPane: string | null
  tmuxSession?: string | null
}

export interface SqliteConversationSummary {
  conversationId: string
  title: string
  preview: string
  stepCount: number
  lastModifiedTimeMs: number
  lastUserInputTimeMs: number
  workspaceUris: string[]
  status: string
  projectId: string
  agentName: string
  parentConversationId: string
  notFullyIdle: boolean
}

export interface ResolvedCwdUri {
  kind: 'local' | 'ssh'
  device: string | null
  cwd: string
  locationUri: string
  projectName: string
}

export interface LocalRegisteredSession {
  id: string
  kind: 'chat' | 'task'
  cwd: string
  title: string | null
  firstMessage: string | null
  model: string | null
  mode: string | null
  effort: string | null
  startedAt: number
  updatedAt: number
  pid: number
  status: 'running' | 'idle' | 'done' | 'error' | 'cancelled'
  tmuxPane?: string | null
  hasObservedPresence?: boolean
  linkedConversationId?: string | null
  activePtyCount?: number
  answer?: string | null
  error?: string | null
  outputLength?: number
}

export interface RemoteStreamStats {
  device: string
  connected: boolean
  snapshotCount: number
  errorCount: number
  consecutiveFailures: number
  backoffMs: number
  lastSnapshotAt: number | null
  lastError: string | null
}

async function dirHasPluginFiles(rootUri: string, segments: string[]): Promise<boolean> {
  try {
    const entries = await getResourceEngine().list(rootUri, segments)
    const names = new Set(entries.filter((e) => e.type === 'file').map((e) => e.name))
    return PLUGIN_FILES.every((f) => names.has(f))
  } catch {
    return false
  }
}

export async function detectHeartbeatPlugin(
  configRoot = join(homedir(), '.gemini', 'config'),
  workspaceRoot = process.cwd(),
): Promise<{ installed: boolean; installedPath: string | null; sourcePath: string; sourceAvailable: boolean }> {
  const sourcePath = join(REPO_APP_ROOT, 'plugin', HEARTBEAT_PLUGIN_ID)
  const sourceAvailable = await dirHasPluginFiles(`file://${sourcePath}`, [])
  const candidates = [
    { root: configRoot, segs: ['plugins', HEARTBEAT_PLUGIN_ID], full: join(configRoot, 'plugins', HEARTBEAT_PLUGIN_ID) },
    { root: workspaceRoot, segs: ['.agents', 'plugins', HEARTBEAT_PLUGIN_ID], full: join(workspaceRoot, '.agents', 'plugins', HEARTBEAT_PLUGIN_ID) },
  ]
  for (const c of candidates) {
    if (await dirHasPluginFiles(`file://${c.root}`, c.segs)) {
      return { installed: true, installedPath: c.full, sourcePath, sourceAvailable }
    }
  }
  return { installed: false, installedPath: null, sourcePath, sourceAvailable }
}

export async function installHeartbeatPlugin(
  configRoot = join(homedir(), '.gemini', 'config'),
): Promise<{ ok: true; pluginId: string; replaced: boolean; installedPath: string }> {
  const info = await detectHeartbeatPlugin(configRoot)
  if (!info.sourceAvailable) {
    throw new AgyError(`内置心跳插件源文件缺失：${info.sourcePath}`, 500, 'plugin_source_missing')
  }
  const engine = getResourceEngine()
  const targetDir = join(configRoot, 'plugins', HEARTBEAT_PLUGIN_ID)
  const replaced = await engine.stat(`file://${configRoot}`, ['plugins', HEARTBEAT_PLUGIN_ID]).then(() => true, () => false)
  await ensureLocalDir(targetDir)
  for (const fileName of [...PLUGIN_FILES, 'README.md']) {
    let content: string
    try { content = (await engine.read(`file://${info.sourcePath}`, [fileName])).content } catch { continue }
    try {
      await engine.write(`file://${targetDir}`, [fileName], content, { overwrite: true })
    } catch (cause) {
      throw new AgyError(`安装插件文件 ${fileName} 失败：${cause instanceof Error ? cause.message : String(cause)}`, 500, 'plugin_install_failed')
    }
  }
  return { ok: true, pluginId: HEARTBEAT_PLUGIN_ID, replaced, installedPath: targetDir }
}

const VALID_INTERACTIONS = new Set(['confirm', 'select', 'input', 'editor', 'custom', 'idle'])

export function parseHeartbeatRecord(raw: Record<string, unknown>, _now = Date.now()): HeartbeatFileRecord | null {
  const sessionId = str(raw.sessionId)
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null
  if (!sessionId || updatedAt === null) return null

  const status: 'running' | 'idle' = raw.status === 'running' ? 'running' : 'idle'
  const rt = (raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {}) as Record<string, unknown>
  const tIn = num(rt.input)
  const tOut = num(rt.output)
  const tCr = num(rt.cacheRead)
  const tCw = num(rt.cacheWrite)

  let phase: SessionPhase = status === 'running'
    ? { category: 'wait', substate: 'wait_llm', since: updatedAt }
    : { category: 'wait', substate: 'wait_user', since: updatedAt, interactionKind: 'idle' }

  if (raw.phase && typeof raw.phase === 'object') {
    const p = raw.phase as Record<string, unknown>
    const since = num(p.since, updatedAt)
    const toolName = str(p.toolName)
    if (p.category === 'output') {
      const m = (p.metrics && typeof p.metrics === 'object' ? p.metrics : {}) as Record<string, unknown>
      phase = {
        category: 'output',
        substate: p.substate === 'thinking' || p.substate === 'tool_calling' ? p.substate : 'talking',
        since,
        ...(toolName ? { toolName } : {}),
        metrics: {
          inputTokens: num(m.inputTokens),
          outputTps: typeof m.outputTps === 'number' && Number.isFinite(m.outputTps) ? m.outputTps : null,
          streamingOutputTokens: num(m.streamingOutputTokens),
        },
      }
    } else if (p.category === 'wait') {
      const ik = typeof p.interactionKind === 'string' && VALID_INTERACTIONS.has(p.interactionKind)
        ? (p.interactionKind as 'idle' | 'confirm' | 'select' | 'input' | 'editor' | 'custom')
        : undefined
      phase = {
        category: 'wait',
        substate: p.substate === 'wait_tool' || p.substate === 'wait_llm' ? p.substate : 'wait_user',
        since,
        ...(toolName ? { toolName } : {}),
        ...(typeof p.toolDetail === 'string' ? { toolDetail: p.toolDetail } : {}),
        ...(ik ? { interactionKind: ik } : {}),
      }
    }
  }

  return {
    sessionId,
    host: str(raw.host) ?? HOST,
    pid: num(raw.pid),
    sessionFile: str(raw.sessionFile),
    parentSessionFile: str(raw.parentSessionFile),
    tmuxPane: str(raw.tmuxPane),
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    name: str(raw.name),
    firstMessage: str(raw.firstMessage),
    latestMessage: str(raw.latestMessage),
    mode: str(raw.mode) ?? 'auto',
    model: str(raw.model),
    status,
    startedAt: num(raw.startedAt, updatedAt),
    updatedAt,
    completedTurns: Math.max(0, Math.floor(num(raw.completedTurns))),
    tokens: {
      input: tIn,
      output: tOut,
      cacheRead: tCr,
      cacheWrite: tCw,
      total: num(rt.total, tIn + tOut + tCr + tCw),
      contextTokens: typeof rt.contextTokens === 'number' && Number.isFinite(rt.contextTokens) ? rt.contextTokens : null,
    },
    phase,
  }
}

export async function readHeartbeatFiles(agyHome = AGY_HOME): Promise<Map<string, HeartbeatFileRecord>> {
  const engine = getResourceEngine()
  const homeUri = `file://${agyHome}`
  const map = new Map<string, HeartbeatFileRecord>()
  let entries: Array<{ name: string; type: string }>
  try { entries = await engine.list(homeUri, ['state', 'running-sessions']) } catch { return map }

  const now = Date.now()
  for (const entry of entries) {
    if (entry.type !== 'file' || !entry.name.endsWith('.json')) continue
    try {
      const { content } = await engine.read(homeUri, ['state', 'running-sessions', entry.name])
      const beat = parseHeartbeatRecord(JSON.parse(content) as Record<string, unknown>, now)
      if (!beat) continue
      const sameHost = beat.host === HOST
      const alive = sameHost ? isAlivePid(beat.pid) : now - beat.updatedAt <= HEARTBEAT_STALE_MS
      if (!alive) {
        if (sameHost) await engine.delete(homeUri, ['state', 'running-sessions', entry.name]).catch(() => undefined)
        continue
      }
      map.set(beat.sessionId, beat)
    } catch { continue }
  }
  return map
}

/**
 * 本机与远程设备共用的锁探测脚本。Linux 走 /proc，macOS 用 lsof，并通过 tmux list-panes 补全 pane 与 session。
 * 输出每行 `id\tpid\tcwd\tpane\ttmuxSession`。
 */
const PRESENCE_SCAN_SCRIPT = `PRESENCE="$1"
TMUX_PANES=""
if command -v tmux >/dev/null 2>&1; then
  TMUX_PANES=$(tmux list-panes -a -F '#{pane_id}|#{pane_pid}|#{session_name}' 2>/dev/null) || TMUX_PANES=
fi
if [ -d /proc/self/fd ]; then
  for fdlink in /proc/[0-9]*/fd/*; do
    target=$(readlink "$fdlink" 2>/dev/null) || continue
    case "$target" in "$PRESENCE"/*.lock) ;; *) continue ;; esac
    pid=\${fdlink#/proc/}; pid=\${pid%%/*}
    id=\${target##*/}; id=\${id%.lock}
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null) || cwd=
    pane=$(tr '\\0' '\\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^TMUX_PANE=//p' | head -1) || pane=
    sess=
    if [ -n "$TMUX_PANES" ]; then
      if [ -n "$pane" ]; then
        sess=$(printf '%s\\n' "$TMUX_PANES" | awk -F'|' -v p="$pane" '$1==p{print $3; exit}')
      else
        ppid=$(awk '/^PPid:/{print $2; exit}' "/proc/$pid/status" 2>/dev/null) || ppid=
        match=$(printf '%s\\n' "$TMUX_PANES" | awk -F'|' -v a="$pid" -v b="$ppid" '$2==a||$2==b{print $1 "|" $3; exit}')
        if [ -n "$match" ]; then
          pane=\${match%%|*}
          sess=\${match#*|}
        fi
      fi
    fi
    printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$id" "$pid" "$cwd" "$pane" "$sess"
  done
else
  lsof +D "$PRESENCE" 2>/dev/null | awk 'NR>1 && $NF ~ /\\.lock$/ && $4 ~ /[0-9]+[uw]$/ && !seen[$NF]++ { n=split($NF,p,"/"); id=p[n]; sub(/\\.lock$/,"",id); print id "\\t" $2 }' | while IFS="$(printf '\\t')" read -r id pid; do
    cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1) || cwd=
    pane=
    sess=
    if [ -n "$TMUX_PANES" ]; then
      ppid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ') || ppid=
      match=$(printf '%s\\n' "$TMUX_PANES" | awk -F'|' -v a="$pid" -v b="$ppid" '$2==a||$2==b{print $1 "|" $3; exit}')
      if [ -n "$match" ]; then
        pane=\${match%%|*}
        sess=\${match#*|}
      fi
    fi
    printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$id" "$pid" "$cwd" "$pane" "$sess"
  done
fi`

export function parsePresenceScanOutput(stdout: string): Map<string, PresenceLockInfo> {
  const found = new Map<string, PresenceLockInfo>()
  for (const line of stdout.split('\n')) {
    const [id, pidRaw, cwd = '', pane = '', tmuxSession = ''] = line.split('\t')
    const pid = Number(pidRaw)
    if (!id || !Number.isInteger(pid) || pid <= 0) continue
    found.set(id, {
      conversationId: id,
      pid,
      cwd,
      tmuxPane: pane || null,
      tmuxSession: tmuxSession || null,
    })
  }
  return found
}

async function scanPresenceLocksStrict(homeUri: string, basePath: string): Promise<Map<string, PresenceLockInfo>> {
  const res = await getResourceEngine().exec(
    homeUri,
    'sh',
    ['-c', PRESENCE_SCAN_SCRIPT, 'presence-scan', join(basePath, 'presence')],
    15_000,
  )
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || `presence scan exited with code ${res.exitCode}`)
  }
  return parsePresenceScanOutput(res.stdout)
}

async function scanPresenceLocks(homeUri: string, basePath: string): Promise<Map<string, PresenceLockInfo>> {
  try {
    return await scanPresenceLocksStrict(homeUri, basePath)
  } catch {
    return new Map()
  }
}

export const scanPresenceLocksLocal = (agyHome = AGY_HOME) => scanPresenceLocks('file:///', agyHome)
export const scanPresenceLocksRemote = (device: string, remoteAgyHome: string) =>
  scanPresenceLocks(build('ssh', device, '/').uri, remoteAgyHome)

export function resolveLocalCwd(rawCwd?: string | null, fallbackCwd = process.cwd()): {
  cwd: string
  locationUri: string
  projectName: string
} {
  const input = (rawCwd ?? '').trim()
  if (input.startsWith('ssh://')) {
    throw new AgyError('Antigravity CLI 仅支持在本机目录运行，不接受远程 ssh:// 位置', 400, 'remote_not_supported')
  }
  let loc
  if (!input) {
    loc = build('file', resolve(fallbackCwd))
  } else {
    try {
      loc = parse(input, { home: homedir() })
      if (loc.scheme !== 'file') throw new AgyError('Antigravity CLI 仅支持 file:// 本机位置', 400, 'remote_not_supported')
    } catch (err) {
      if (err instanceof AgyError) throw err
      loc = build('file', resolve(input.replace(/^file:\/\//, '')))
    }
  }
  return { cwd: loc.path, locationUri: loc.uri, projectName: basename(loc) || pathBasename(loc.path) || (input ? loc.path : 'workspace') }
}

export function resolveCwdUri(rawCwd?: string | null, fallbackCwd = process.cwd()): ResolvedCwdUri {
  const input = (rawCwd ?? '').trim()
  if (input.startsWith('ssh://')) {
    let loc
    try { loc = parse(input, { home: homedir() }) } catch (err) {
      throw new AgyError(`无效的远程位置 URI：${err instanceof Error ? err.message : String(err)}`, 400, 'invalid_cwd')
    }
    if (loc.scheme !== 'ssh' || !loc.device) throw new AgyError(`ssh:// 位置缺少设备名：${input}`, 400, 'invalid_cwd')
    return { kind: 'ssh', device: loc.device, cwd: loc.path, locationUri: loc.uri, projectName: basename(loc) || pathBasename(loc.path) || loc.device }
  }
  return { kind: 'local', device: null, ...resolveLocalCwd(input, fallbackCwd) }
}

function resolveScopeCwd(rawUriOrPath: string, device: string | null, fallbackCwd = process.cwd()): ResolvedCwdUri {
  const trimmed = rawUriOrPath.trim()
  if (device === null) return resolveCwdUri(trimmed || fallbackCwd, fallbackCwd)
  if (!trimmed) return { kind: 'ssh', device, cwd: '/', locationUri: build('ssh', device, '/').uri, projectName: device }
  if (trimmed.startsWith('ssh://')) return resolveCwdUri(trimmed)
  const p = trimmed.startsWith('file://') ? trimmed.slice('file://'.length) : trimmed
  const loc = build('ssh', device, p.startsWith('/') ? p : `/${p}`)
  return { kind: 'ssh', device, cwd: loc.path, locationUri: loc.uri, projectName: basename(loc) || pathBasename(loc.path) || device }
}

export const tmuxSessionNameOf = (id: string): string => `agy-${id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'main'}`

export function extractCleanUserPrompt(rawContent: unknown): string | null {
  if (typeof rawContent !== 'string' || !rawContent.trim()) return null
  const match = rawContent.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  const body = (match ? match[1] : rawContent)
    .replace(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!body) return null
  return body.length > 140 ? `${body.slice(0, 140).trimEnd()}…` : body
}

const parseIsoMs = (raw: unknown): number | null => {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

/** 只读查询 conversation_summaries.db（本机与远端统一经 `@ursi/sqlite-query` + `@ursi/resource-engine`）。 */
export async function fetchSqliteSummaries(homeUri: string, limit = 40): Promise<Map<string, SqliteConversationSummary>> {
  const engine = getResourceEngine()
  const sqliteQuery = createSqliteQuery((cwdUri, command, args, timeoutMs) => engine.exec(cwdUri, command, args, timeoutMs))
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)))
  const rows = await sqliteQuery(
    homeUri,
    ['conversation_summaries.db'],
    `SELECT conversation_id, title, preview, step_count, last_modified_time, last_user_input_time, workspace_uris, status, project_id, agent_name, parent_conversation_id, not_fully_idle
       FROM conversation_summaries WHERE killed = 0 ORDER BY last_modified_time DESC LIMIT ${safeLimit}`,
  ).catch(() => null)

  const map = new Map<string, SqliteConversationSummary>()
  if (!rows) return map
  for (const row of rows) {
    const id = typeof row.conversation_id === 'string' ? row.conversation_id : ''
    if (!id) continue
    let workspaceUris: string[] = []
    if (typeof row.workspace_uris === 'string' && row.workspace_uris.trim()) {
      try {
        const parsed = JSON.parse(row.workspace_uris)
        if (Array.isArray(parsed)) workspaceUris = parsed.filter((u): u is string => typeof u === 'string' && u.length > 0)
      } catch { /* ignore */ }
    }
    const s = (v: unknown) => (typeof v === 'string' ? v : '')
    map.set(id, {
      conversationId: id,
      title: s(row.title),
      preview: s(row.preview),
      stepCount: Number(row.step_count ?? 0) || 0,
      lastModifiedTimeMs: parseIsoMs(row.last_modified_time) ?? Date.now(),
      lastUserInputTimeMs: parseIsoMs(row.last_user_input_time) ?? Date.now(),
      workspaceUris,
      status: s(row.status),
      projectId: s(row.project_id),
      agentName: s(row.agent_name),
      parentConversationId: s(row.parent_conversation_id),
      notFullyIdle: Boolean(row.not_fully_idle),
    })
  }
  return map
}

export const readSqliteSummaries = (agyHome = AGY_HOME, limit = 40) =>
  fetchSqliteSummaries(`file://${agyHome}`, limit)

// ---------------------------------------------------------------------------
// 统一作用域状态机（本机 `__local__` 与远端 `<device>` 共用）
// ---------------------------------------------------------------------------

interface ScopeRuntime {
  device: string | null
  basePath: string
  summaries: Map<string, SqliteConversationSummary>
  heartbeats: Map<string, HeartbeatFileRecord>
  locks: Map<string, PresenceLockInfo>
  streamHandle: { close: () => void } | null
  scanTimer: NodeJS.Timeout | null
  retryTimer: NodeJS.Timeout | null
  scanning: boolean
  connecting: boolean
  stats: RemoteStreamStats | null
}

const scopes = new Map<string, ScopeRuntime>()
const localSessions = new Map<string, LocalRegisteredSession>()
const lastKnownTmuxPanes = new Map<string, string>()
const activeEntities = new Map<string, AgySessionEntity>()
const allEntities = new Map<string, AgySessionEntity>()
const selfDevices = new Set<string>()

type ChangeListener = (change: { revision: number; upserted: AgySessionEntity[]; removed: string[] }) => void
export type SessionExitHook = (info: { sessionId: string; tmuxPane: string | null; wasManagedWeb: boolean; locationUri?: string }) => void

const EPOCH = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
let revision = 1
const listeners = new Set<ChangeListener>()
let sessionExitHook: SessionExitHook | null = null

const scopeKeyOf = (device: string | null) => device ?? '__local__'
function ensureScope(device: string | null, basePath = AGY_HOME): ScopeRuntime {
  const key = scopeKeyOf(device)
  let scope = scopes.get(key)
  if (!scope) {
    scope = {
      device,
      basePath,
      summaries: new Map(),
      heartbeats: new Map(),
      locks: new Map(),
      streamHandle: null,
      scanTimer: null,
      retryTimer: null,
      scanning: false,
      connecting: false,
      stats: device
        ? { device, connected: false, snapshotCount: 0, errorCount: 0, consecutiveFailures: 0, backoffMs: 0, lastSnapshotAt: null, lastError: null }
        : null,
    }
    scopes.set(key, scope)
  } else if (basePath) {
    scope.basePath = basePath
  }
  return scope
}

const scopeDeviceOfLocal = (local: Pick<LocalRegisteredSession, 'cwd'> | undefined): string | null =>
  local?.cwd.startsWith('ssh://') ? local.cwd.slice('ssh://'.length).split('/')[0] || null : null

export function setSessionExitHook(hook: SessionExitHook | null): void { sessionExitHook = hook }
export function onCollectionChange(listener: ChangeListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export function getCollectionCursor(): { epoch: string; revision: number } { return { epoch: EPOCH, revision } }
export function getLocalSession(id: string): LocalRegisteredSession | null { return localSessions.get(id) ?? null }
export function getAgySession(id: string): AgySessionEntity | null { return allEntities.get(id) ?? activeEntities.get(id) ?? null }
export function getRemoteSyncStats(): RemoteStreamStats[] {
  return [...scopes.values()].flatMap((s) => (s.stats ? [{ ...s.stats }] : []))
}

export function listAgySessions(options: { includeHistory?: boolean } = {}): AgySessionEntity[] {
  const source = options.includeHistory ? allEntities : activeEntities
  return [...source.values()].sort((a, b) =>
    (b.runtimes.length > 0 ? 1 : 0) - (a.runtimes.length > 0 ? 1 : 0) || b.telemetry.startedAt - a.telemetry.startedAt,
  )
}

export function registerLocalSession(entry: LocalRegisteredSession): void {
  const prev = localSessions.get(entry.id)
  localSessions.set(entry.id, {
    ...entry,
    tmuxPane: entry.tmuxPane ?? prev?.tmuxPane,
    hasObservedPresence: entry.hasObservedPresence ?? prev?.hasObservedPresence,
    linkedConversationId: entry.linkedConversationId ?? prev?.linkedConversationId,
    activePtyCount: entry.activePtyCount ?? prev?.activePtyCount,
  })
  const device = scopeDeviceOfLocal(entry)
  upsertSingleSessionEntity(entry.id, device, ensureScope(device).basePath)
}

export function retainLocalSessionPty(id: string): void {
  const local = localSessions.get(id)
  if (!local) return
  local.activePtyCount = (local.activePtyCount ?? 0) + 1
  local.updatedAt = Date.now()
}

export function releaseLocalSessionPty(id: string): void {
  const local = localSessions.get(id)
  if (!local) return
  local.activePtyCount = Math.max(0, (local.activePtyCount ?? 0) - 1)
}

export function removeLocalSession(id: string): void {
  const device = scopeDeviceOfLocal(localSessions.get(id))
  localSessions.delete(id)
  upsertSingleSessionEntity(id, device, ensureScope(device).basePath)
}

export function endDetachedLocalSession(id: string): boolean {
  const local = localSessions.get(id)
  if (!local || local.kind !== 'chat' || local.hasObservedPresence) return false
  removeLocalSession(id)
  return true
}

export async function removeHeartbeatFile(id: string, locationOrHome = AGY_HOME): Promise<boolean> {
  const safeId = String(id || '').replace(/[^A-Za-z0-9._-]/g, '_') || 'session'
  try {
    let homeUri = `file://${locationOrHome}`
    if (locationOrHome.startsWith('ssh://')) {
      const device = locationOrHome.slice('ssh://'.length).split('/')[0] ?? ''
      if (!device) return false
      const remoteHome = await resolveRemoteAgyHome(device)
      homeUri = build('ssh', device, remoteHome).uri
    } else if (locationOrHome.startsWith('file://')) {
      homeUri = `file://${AGY_HOME}`
    }
    await getResourceEngine().delete(homeUri, ['state', 'running-sessions', `${safeId}.json`])
    return true
  } catch {
    return false
  }
}

const isPhaseBusy = (phase?: SessionPhase): boolean =>
  Boolean(phase && (phase.category === 'output' || phase.substate === 'wait_tool' || phase.substate === 'wait_llm'))

function buildSingleSessionEntity(
  id: string,
  device: string | null,
  basePath: string,
  summary: SqliteConversationSummary | undefined,
  beat: HeartbeatFileRecord | undefined,
  lock: PresenceLockInfo | undefined,
  local: LocalRegisteredSession | undefined,
  now = Date.now(),
): { entity: AgySessionEntity; isAlive: boolean } {
  const rawUriOrPath = lock?.cwd || local?.cwd || beat?.cwd || summary?.workspaceUris?.[0] || ''
  const resolved = resolveScopeCwd(rawUriOrPath, device)
  const isLocal = resolved.kind !== 'ssh'
  const isAlive = Boolean(lock) || (local !== undefined && (local.status === 'running' || local.status === 'idle'))
  const cwd = isLocal ? resolved.cwd : resolved.locationUri

  const startedAt = beat?.startedAt ?? local?.startedAt ?? summary?.lastUserInputTimeMs ?? summary?.lastModifiedTimeMs ?? now
  const updatedAt = Math.max(beat?.updatedAt ?? 0, local?.updatedAt ?? 0, summary?.lastModifiedTimeMs ?? 0) || startedAt
  const firstMessage = beat?.firstMessage ?? local?.firstMessage ?? (summary?.preview || null)
  const latestMessage = beat?.latestMessage ?? firstMessage
  const title = summary?.title?.trim() || beat?.name || local?.title || firstMessage || `Antigravity #${id.slice(0, 8)}`
  const rawModel = beat?.model ?? local?.model ?? (summary?.agentName || null)
  const model = rawModel
    ? { provider: rawModel.includes('/') ? rawModel.split('/')[0] : 'google', modelId: rawModel.includes('/') ? rawModel.split('/').slice(1).join('/') : rawModel }
    : null

  const parentId = summary?.parentConversationId || null
  const kind: AgySessionEntity['kind'] = local?.kind === 'task' ? 'task' : parentId ? 'subagent' : local?.kind === 'chat' ? 'chat' : 'cli'
  const summaryRunning = /RUNNING|IN_PROGRESS|ACTIVE/i.test(summary?.status ?? '')
  const busy = isPhaseBusy(beat?.phase) || local?.status === 'running' || summaryRunning
  const phase: SessionPhase = beat?.phase ?? (
    local?.status === 'running' || summaryRunning
      ? { category: 'wait', substate: 'wait_llm', since: startedAt }
      : { category: 'wait', substate: 'wait_user', since: updatedAt, interactionKind: 'idle' }
  )

  const runtimes: SessionRuntimeFact[] = []
  if (local && (local.status === 'running' || local.status === 'idle')) {
    runtimes.push({ instanceId: `local:${id}`, origin: 'local', host: HOST, pid: local.pid || process.pid, status: local.status === 'running' ? 'running' : 'idle', updatedAt })
  }
  const processPid = lock?.pid ?? beat?.pid
  if (processPid) {
    const h = device ?? resolved.device ?? HOST
    runtimes.push({ instanceId: `process:${h}:${processPid}:${id}`, origin: 'process', host: h, pid: processPid, status: busy ? 'running' : 'idle', updatedAt })
  }

  const remoteDevice = device ?? resolved.device
  const brainDir = isLocal
    ? summary && summary.stepCount > 0 ? join(basePath, 'brain', id) : null
    : remoteDevice ? build('ssh', remoteDevice, `${basePath}/brain/${id}`).uri : null
  const occupied = Boolean(lock && local?.kind !== 'chat')

  return {
    isAlive,
    entity: {
      id,
      agentType: 'agy',
      kind,
      originated: local ? 'web' : null,
      cwd,
      locationUri: resolved.locationUri,
      projectName: resolved.projectName,
      title,
      firstMessage,
      latestMessage,
      parentConversationId: parentId,
      state: local?.status === 'error' ? 'failed' : busy ? 'running' : isAlive ? 'ready' : 'idle',
      model,
      telemetry: {
        startedAt,
        completedTurns: beat?.completedTurns ?? Math.max(0, Math.floor((summary?.stepCount ?? 0) / 3)),
        tmuxPane: lock?.tmuxPane ?? beat?.tmuxPane ?? local?.tmuxPane ?? null,
        tokens: beat?.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, contextTokens: null },
        phase,
      },
      disk: {
        firstMessage: firstMessage ?? undefined,
        createdAt: startedAt,
        updatedAt,
        projectName: resolved.projectName,
        stepCount: summary?.stepCount ?? 0,
        brainDir,
      },
      runtimes,
      capabilities: { occupied, hasTmux: true, tmuxSession: tmuxSessionNameOf(id), canAttachTui: !occupied && local?.status !== 'running' },
      execution: local?.kind === 'task' ? {
        timeoutMs: 600_000,
        outcome: local.status === 'running' ? 'running' : local.status === 'done' ? 'ok' : local.status === 'cancelled' ? 'cancelled' : 'error',
        outputLength: local.outputLength ?? 0,
        lastText: local.answer ?? '',
      } : null,
    },
  }
}

function notifyListeners(upserted: AgySessionEntity[], removed: string[]): void {
  if (upserted.length === 0 && removed.length === 0) return
  revision += 1
  for (const listener of listeners) listener({ revision, upserted, removed })
}

function handleActiveRemoval(id: string, agyHome: string): void {
  const prev = activeEntities.get(id)
  if (!prev) return
  activeEntities.delete(id)
  const prevPane = prev.telemetry.tmuxPane ?? lastKnownTmuxPanes.get(id) ?? null
  const wasManagedWeb = prev.originated === 'web'
  lastKnownTmuxPanes.delete(id)
  void removeHeartbeatFile(id, prev.locationUri.startsWith('ssh://') ? prev.locationUri : agyHome)
  try {
    sessionExitHook?.({ sessionId: id, tmuxPane: prevPane, wasManagedWeb, locationUri: prev.locationUri })
  } catch { /* ignore */ }
}

function findLinkedLocalSession(
  device: string | null,
  conversationId: string,
): LocalRegisteredSession | undefined {
  for (const local of localSessions.values()) {
    if (local.kind !== 'chat') continue
    if (scopeDeviceOfLocal(local) !== device) continue
    if (local.linkedConversationId === conversationId) return local
  }
  return undefined
}

function upsertSingleSessionEntity(id: string, device: string | null, basePath: string): void {
  const scope = ensureScope(device, basePath)
  const linkedOwner = findLinkedLocalSession(device, id)
  if (linkedOwner && linkedOwner.id !== id) {
    // 该锁/心跳已合并到 Web 发起的会话实体上，不作为独立的外部会话重复展示
    allEntities.delete(id)
    if (activeEntities.has(id)) {
      activeEntities.delete(id)
      notifyListeners([], [id])
    }
    upsertSingleSessionEntity(linkedOwner.id, device, basePath)
    return
  }

  const local = localSessions.get(id)
  if (local && scopeDeviceOfLocal(local) !== device) return
  const effectiveId = local?.linkedConversationId || id
  const summary = scope.summaries.get(effectiveId) ?? scope.summaries.get(id)
  const beat = scope.heartbeats.get(effectiveId) ?? scope.heartbeats.get(id)
  const lock = scope.locks.get(effectiveId) ?? scope.locks.get(id)

  if (!summary && !beat && !lock && !local) {
    allEntities.delete(id)
    if (activeEntities.has(id)) {
      handleActiveRemoval(id, device === null ? basePath : AGY_HOME)
      notifyListeners([], [id])
    }
    return
  }

  const { entity, isAlive } = buildSingleSessionEntity(id, device, basePath, summary, beat, lock, local)
  allEntities.set(id, entity)
  if (isAlive) {
    activeEntities.set(id, entity)
    notifyListeners([entity], [])
  } else if (activeEntities.has(id)) {
    handleActiveRemoval(id, device === null ? basePath : AGY_HOME)
    notifyListeners([], [id])
  }
}

function upsertScope(device: string | null, basePath: string): void {
  const scope = ensureScope(device, basePath)
  const ids = new Set<string>([
    ...scope.summaries.keys(),
    ...scope.heartbeats.keys(),
    ...scope.locks.keys(),
    ...[...localSessions.entries()].filter(([, l]) => scopeDeviceOfLocal(l) === device).map(([id]) => id),
    ...[...activeEntities.entries()]
      .filter(([, e]) => (device === null ? !e.locationUri.startsWith('ssh://') : e.locationUri.startsWith(`ssh://${device}/`)))
      .map(([id]) => id),
  ])
  for (const id of ids) upsertSingleSessionEntity(id, device, basePath)
}

const STARTUP_GRACE_MS = 30_000

/**
 * 本服务打开的 TUI 登记（`localSessions` 里 kind=chat）与锁的对账：
 * 1. 按会话 ID、已关联 conversationId、或 tmuxSession/tmuxPane 匹配真实锁，消除「新建会话一变二」。
 * 2. 曾见过锁但锁已消失（进程退出），或超过启动宽限期仍未见锁，自动清理僵尸登记。
 */
function reconcileLocalSessions(
  device: string | null,
  locks: Map<string, PresenceLockInfo>,
  now = Date.now(),
): void {
  for (const [id, local] of [...localSessions.entries()]) {
    if (local.kind !== 'chat') continue
    if (scopeDeviceOfLocal(local) !== device) continue

    const expectedTmux = tmuxSessionNameOf(id)
    let match =
      locks.get(id) ??
      (local.linkedConversationId ? locks.get(local.linkedConversationId) : undefined)
    if (!match) {
      for (const candidate of locks.values()) {
        if (
          (candidate.tmuxSession && candidate.tmuxSession === expectedTmux) ||
          (local.tmuxPane && candidate.tmuxPane === local.tmuxPane)
        ) {
          match = candidate
          break
        }
      }
    }

    if (match) {
      local.hasObservedPresence = true
      if (match.conversationId !== id) {
        local.linkedConversationId = match.conversationId
      }
      if (match.tmuxPane) {
        local.tmuxPane = match.tmuxPane
        lastKnownTmuxPanes.set(id, match.tmuxPane)
      }
      continue
    }

    // 活跃 PTY 连接仍存在时（如停留在欢迎页尚未发消息，或探测瞬时抖动），不得回收登记并误杀 tmux
    if ((local.activePtyCount ?? 0) > 0) continue

    if (local.hasObservedPresence || now - local.startedAt > STARTUP_GRACE_MS) {
      localSessions.delete(id)
    }
  }
}

export function applyPresenceLocks(device: string | null, basePath: string, locks: Map<string, PresenceLockInfo>): void {
  ensureScope(device, basePath).locks = locks
  reconcileLocalSessions(device, locks)
  upsertScope(device, basePath)
}

export function applyHeartbeatFileDelta(
  device: string | null,
  basePath: string,
  delta: { upserts: Array<{ name: string; content: string }>; removes: string[] },
): void {
  const heartbeats = ensureScope(device, basePath).heartbeats
  const now = Date.now()
  for (const name of delta.removes) {
    const id = name.endsWith('.json') ? name.slice(0, -5) : name
    if (!id) continue
    heartbeats.delete(id)
    upsertSingleSessionEntity(id, device, basePath)
  }
  for (const item of delta.upserts) {
    let beat: HeartbeatFileRecord | null = null
    try { beat = parseHeartbeatRecord(JSON.parse(item.content) as Record<string, unknown>, now) } catch { continue }
    if (!beat) continue
    if (now - beat.updatedAt > HEARTBEAT_STALE_MS) heartbeats.delete(beat.sessionId)
    else {
      if (beat.tmuxPane) lastKnownTmuxPanes.set(beat.sessionId, beat.tmuxPane)
      heartbeats.set(beat.sessionId, beat)
    }
    upsertSingleSessionEntity(beat.sessionId, device, basePath)
  }
}

export function applySummaryRows(device: string | null, basePath: string, summaries: Map<string, SqliteConversationSummary>): void {
  ensureScope(device, basePath).summaries = summaries
  upsertScope(device, basePath)
}

const SUMMARY_REFRESH_SCANS = Math.max(1, Math.round(30_000 / PRESENCE_SCAN_MS))
let summaryScanCount = 0

export async function syncAgySessions(agyHome = AGY_HOME, options: { refreshSummaries?: boolean } = {}): Promise<void> {
  const [locks, beats] = await Promise.all([scanPresenceLocksLocal(agyHome), readHeartbeatFiles(agyHome)])
  ensureScope(null, agyHome).heartbeats = beats
  applyPresenceLocks(null, agyHome, locks)
  summaryScanCount += 1
  if (options.refreshSummaries || summaryScanCount % SUMMARY_REFRESH_SCANS === 1) {
    applySummaryRows(null, agyHome, await readSqliteSummaries(agyHome, 50))
  }
}

export function stopRemoteDevice(device: string): void {
  const scope = scopes.get(device)
  if (scope?.stats && selfDevices.has(device)) scope.stats.lastError = '本机别名，已并入本机作用域'
  if (scope?.scanTimer) clearInterval(scope.scanTimer)
  if (scope?.retryTimer) clearTimeout(scope.retryTimer)
  scope?.streamHandle?.close()
  if (scope) {
    scope.scanTimer = null
    scope.retryTimer = null
    scope.streamHandle = null
    scope.locks.clear()
    scope.heartbeats.clear()
    scope.summaries.clear()
  }
  if (!selfDevices.has(device)) scopes.delete(device)
  const removed: string[] = []
  for (const [id, ent] of [...activeEntities.entries()]) {
    if (ent.locationUri.startsWith(`ssh://${device}/`)) {
      activeEntities.delete(id)
      allEntities.delete(id)
      removed.push(id)
    }
  }
  notifyListeners([], removed)
}

async function scanScopeLocksOnce(device: string | null, homeUri: string, basePath: string): Promise<void> {
  const scope = ensureScope(device, basePath)
  if (scope.scanning) return
  scope.scanning = true
  try {
    const locks = await scanPresenceLocksStrict(homeUri, basePath)
    if (scope.stats) {
      scope.stats.connected = true
      scope.stats.snapshotCount += 1
      scope.stats.consecutiveFailures = 0
      scope.stats.backoffMs = 0
      scope.stats.lastSnapshotAt = Date.now()
      scope.stats.lastError = null
    }
    applyPresenceLocks(device, basePath, locks)
    if (device === null && (summaryScanCount += 1) % SUMMARY_REFRESH_SCANS === 1) {
      applySummaryRows(null, basePath, await readSqliteSummaries(basePath, 50))
    }
  } catch (err) {
    if (scope.stats) {
      scope.stats.errorCount += 1
      scope.stats.consecutiveFailures += 1
      scope.stats.lastError = err instanceof Error ? err.message : String(err)
    }
    console.warn(`[agy-web] ${device ? `远端设备 ${device}` : '本机'}锁探测失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    scope.scanning = false
  }
}

function attachScopeWatchAndScan(device: string | null, homeUri: string, basePath: string): void {
  const scope = ensureScope(device, basePath)
  if (!scope.streamHandle) {
    void getResourceEngine()
      .watchDirFiles(homeUri, ['state', 'running-sessions'], '.json', (delta) =>
        applyHeartbeatFileDelta(device, basePath, delta),
      )
      .then((hb) => { if (hb) scope.streamHandle = hb })
      .catch(() => null)
  }
  void scanScopeLocksOnce(device, device === null ? 'file:///' : homeUri, basePath)
  if (scope.scanTimer) clearInterval(scope.scanTimer)
  scope.scanTimer = setInterval(
    () => void scanScopeLocksOnce(device, device === null ? 'file:///' : homeUri, basePath),
    PRESENCE_SCAN_MS,
  )
  scope.scanTimer.unref?.()
}

export async function syncRemoteAgyDevice(device: string): Promise<void> {
  if (!isRemoteEnabled()) return
  const scope = ensureScope(device)
  const stat = scope.stats!
  if (scope.streamHandle || scope.scanTimer || scope.retryTimer || scope.connecting) return
  scope.connecting = true
  try {
    if (!selfDevices.has(device) && (await isSelfDevice(device))) selfDevices.add(device)
    if (selfDevices.has(device)) { stopRemoteDevice(device); return }

    const remoteHomePath = await resolveRemoteAgyHome(device)
    const remoteHomeUri = build('ssh', device, remoteHomePath).uri
    applySummaryRows(device, remoteHomePath, await fetchSqliteSummaries(remoteHomeUri, 30))
    attachScopeWatchAndScan(device, remoteHomeUri, remoteHomePath)
    stat.connected = true
    stat.consecutiveFailures = 0
    stat.backoffMs = 0
    stat.lastError = null
  } catch (err) {
    stat.connected = false
    stat.errorCount += 1
    stat.consecutiveFailures += 1
    stat.backoffMs = Math.min(60_000, 4_000 * 2 ** (stat.consecutiveFailures - 1))
    stat.lastError = err instanceof Error ? err.message : String(err)
    console.warn(`[agy-web] 远端设备 ${device} 连接失败（第 ${stat.consecutiveFailures} 次），退避 ${stat.backoffMs}ms：${stat.lastError}`)
    scope.retryTimer = setTimeout(() => {
      scope.retryTimer = null
      void syncRemoteAgyDevice(device)
    }, stat.backoffMs)
    scope.retryTimer.unref?.()
  } finally {
    scope.connecting = false
  }
}

export async function syncAllRemoteAgyDevices(): Promise<void> {
  if (!isRemoteEnabled()) return
  const live = new Set(await listRegisteredDevices())
  for (const [key, scope] of scopes.entries()) {
    if (scope.device && !live.has(scope.device)) stopRemoteDevice(key)
  }
  await Promise.all([...live].map((dev) => syncRemoteAgyDevice(dev)))
}

export function startLiveSessionSync(intervalMs = 60_000): () => void {
  void syncAgySessions().catch(() => null)
  attachScopeWatchAndScan(null, `file://${AGY_HOME}`, AGY_HOME)

  let discoveryTimer: NodeJS.Timeout | null = null
  if (isRemoteEnabled()) {
    void syncAllRemoteAgyDevices()
    discoveryTimer = setInterval(() => void syncAllRemoteAgyDevices(), Math.max(30_000, intervalMs))
    discoveryTimer.unref?.()
  }

  return () => {
    if (discoveryTimer) clearInterval(discoveryTimer)
    for (const scope of scopes.values()) {
      if (scope.retryTimer) clearTimeout(scope.retryTimer)
      if (scope.scanTimer) clearInterval(scope.scanTimer)
      scope.streamHandle?.close()
      scope.retryTimer = null
      scope.scanTimer = null
      scope.streamHandle = null
    }
  }
}

async function listBrainArtifactsByUri(
  homeUri: string,
  basePath: string,
  device: string | null,
  conversationId: string,
): Promise<Array<{ name: string; path: string; size: number; mtimeMs: number }>> {
  try {
    const entries = await getResourceEngine().list(homeUri, ['brain', conversationId])
    return entries
      .filter((e) => e.type === 'file' && !e.name.startsWith('.'))
      .map((e) => ({
        name: e.name,
        path: device ? build('ssh', device, `${basePath}/brain/${conversationId}/${e.name}`).uri : join(basePath, 'brain', conversationId, e.name),
        size: e.size,
        mtimeMs: e.mtime,
      }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
  } catch {
    return []
  }
}

export async function listSessionArtifacts(session: Pick<AgySessionEntity, 'id' | 'locationUri'>) {
  if (session.locationUri.startsWith('ssh://')) {
    const device = session.locationUri.slice('ssh://'.length).split('/')[0] ?? ''
    if (!device) return []
    const remoteHomePath = await resolveRemoteAgyHome(device)
    return listBrainArtifactsByUri(build('ssh', device, remoteHomePath).uri, remoteHomePath, device, session.id)
  }
  return listBrainArtifactsByUri(`file://${AGY_HOME}`, AGY_HOME, null, session.id)
}
