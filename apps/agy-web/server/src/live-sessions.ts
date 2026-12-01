import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { basename as pathBasename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { basename, build, parse } from '@ursi/location'
import { AGY_HOME, AgyError } from './config.ts'
import {
  getResourceEngine,
  isRemoteEnabled,
  listRegisteredDevices,
  resolveRemoteAgyHome,
} from './remote.ts'
import type {
  AgySessionEntity,
  CollectionFrame,
  SessionPhase,
  SessionRuntimeFact,
  SessionTokens,
} from './types.ts'

const HOST = hostname()
const MAX_TRANSCRIPT_BYTES = 512 * 1024
export const HEARTBEAT_STALE_MS = 60_000
const REPO_APP_ROOT = fileURLToPath(new URL('../..', import.meta.url))
export const HEARTBEAT_PLUGIN_ID = 'agy-session-heartbeat'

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

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** 检测全局 `~/.gemini/config/plugins/agy-session-heartbeat` 或当前工作区是否已安装心跳插件。 */
export function detectHeartbeatPlugin(
  configRoot = join(homedir(), '.gemini', 'config'),
  workspaceRoot = process.cwd(),
): { installed: boolean; installedPath: string | null; sourcePath: string; sourceAvailable: boolean } {
  const sourcePath = join(REPO_APP_ROOT, 'plugin', HEARTBEAT_PLUGIN_ID)
  const sourceAvailable =
    existsSync(join(sourcePath, 'plugin.json')) &&
    existsSync(join(sourcePath, 'hooks.json')) &&
    existsSync(join(sourcePath, 'heartbeat.mjs'))

  const candidates = [
    join(configRoot, 'plugins', HEARTBEAT_PLUGIN_ID),
    join(workspaceRoot, '.agents', 'plugins', HEARTBEAT_PLUGIN_ID),
  ]
  for (const dir of candidates) {
    if (
      existsSync(join(dir, 'plugin.json')) &&
      existsSync(join(dir, 'hooks.json')) &&
      existsSync(join(dir, 'heartbeat.mjs'))
    ) {
      return { installed: true, installedPath: dir, sourcePath, sourceAvailable }
    }
  }
  return { installed: false, installedPath: null, sourcePath, sourceAvailable }
}

/** 安装（或重装）内置的 `agy-session-heartbeat` 插件到 `~/.gemini/config/plugins/`。 */
export function installHeartbeatPlugin(
  configRoot = join(homedir(), '.gemini', 'config'),
): { ok: true; pluginId: string; replaced: boolean; installedPath: string } {
  const info = detectHeartbeatPlugin(configRoot)
  if (!info.sourceAvailable) {
    throw new AgyError(
      `内置心跳插件源文件缺失：${info.sourcePath}`,
      500,
      'plugin_source_missing',
    )
  }
  const targetDir = join(configRoot, 'plugins', HEARTBEAT_PLUGIN_ID)
  const replaced = existsSync(targetDir)
  mkdirSync(targetDir, { recursive: true })

  for (const fileName of ['plugin.json', 'hooks.json', 'heartbeat.mjs', 'README.md']) {
    const src = join(info.sourcePath, fileName)
    if (!existsSync(src)) continue
    const dst = join(targetDir, fileName)
    const tmp = join(tmpdir(), `${fileName}.${process.pid}.${Date.now()}.tmp`)
    try {
      copyFileSync(src, tmp)
      renameSync(tmp, dst)
    } catch (cause) {
      rmSync(tmp, { force: true })
      throw new AgyError(
        `安装插件文件 ${fileName} 失败：${cause instanceof Error ? cause.message : String(cause)}`,
        500,
        'plugin_install_failed',
      )
    }
  }
  return { ok: true, pluginId: HEARTBEAT_PLUGIN_ID, replaced, installedPath: targetDir }
}

export function parseHeartbeatRecord(
  raw: Record<string, unknown>,
  now = Date.now(),
): HeartbeatFileRecord | null {
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : ''
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null
  if (!sessionId || updatedAt === null) return null

  const host = typeof raw.host === 'string' && raw.host ? raw.host : HOST
  const pid = typeof raw.pid === 'number' && Number.isFinite(raw.pid) ? raw.pid : 0
  const status: 'running' | 'idle' = raw.status === 'running' ? 'running' : 'idle'
  const rawTokens = (raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {}) as Record<string, unknown>
  const tIn = typeof rawTokens.input === 'number' && Number.isFinite(rawTokens.input) ? rawTokens.input : 0
  const tOut = typeof rawTokens.output === 'number' && Number.isFinite(rawTokens.output) ? rawTokens.output : 0
  const tCr = typeof rawTokens.cacheRead === 'number' && Number.isFinite(rawTokens.cacheRead) ? rawTokens.cacheRead : 0
  const tCw = typeof rawTokens.cacheWrite === 'number' && Number.isFinite(rawTokens.cacheWrite) ? rawTokens.cacheWrite : 0
  const tTot =
    typeof rawTokens.total === 'number' && Number.isFinite(rawTokens.total)
      ? rawTokens.total
      : tIn + tOut + tCr + tCw
  const tCtx =
    typeof rawTokens.contextTokens === 'number' && Number.isFinite(rawTokens.contextTokens)
      ? rawTokens.contextTokens
      : null

  let phase: SessionPhase =
    status === 'running'
      ? { category: 'wait', substate: 'wait_llm', since: updatedAt }
      : { category: 'wait', substate: 'wait_user', since: updatedAt, interactionKind: 'idle' }

  if (raw.phase && typeof raw.phase === 'object') {
    const pObj = raw.phase as Record<string, unknown>
    const since = typeof pObj.since === 'number' && Number.isFinite(pObj.since) ? pObj.since : updatedAt
    if (pObj.category === 'output') {
      const sub =
        pObj.substate === 'thinking' || pObj.substate === 'tool_calling' ? pObj.substate : 'talking'
      const m = (pObj.metrics && typeof pObj.metrics === 'object' ? pObj.metrics : {}) as Record<string, unknown>
      phase = {
        category: 'output',
        substate: sub,
        since,
        ...(typeof pObj.toolName === 'string' && pObj.toolName ? { toolName: pObj.toolName } : {}),
        metrics: {
          inputTokens: typeof m.inputTokens === 'number' && Number.isFinite(m.inputTokens) ? m.inputTokens : 0,
          outputTps: typeof m.outputTps === 'number' && Number.isFinite(m.outputTps) ? m.outputTps : null,
          streamingOutputTokens:
            typeof m.streamingOutputTokens === 'number' && Number.isFinite(m.streamingOutputTokens)
              ? m.streamingOutputTokens
              : 0,
        },
      }
    } else if (pObj.category === 'wait') {
      const sub =
        pObj.substate === 'wait_tool' || pObj.substate === 'wait_llm' ? pObj.substate : 'wait_user'
      const kind = pObj.interactionKind
      const interactionKind =
        kind === 'confirm' ||
        kind === 'select' ||
        kind === 'input' ||
        kind === 'editor' ||
        kind === 'custom' ||
        kind === 'idle'
          ? kind
          : undefined
      phase = {
        category: 'wait',
        substate: sub,
        since,
        ...(typeof pObj.toolName === 'string' && pObj.toolName ? { toolName: pObj.toolName } : {}),
        ...(typeof pObj.toolDetail === 'string' ? { toolDetail: pObj.toolDetail } : {}),
        ...(interactionKind ? { interactionKind } : {}),
      }
    }
  }

  return {
    sessionId,
    host,
    pid,
    sessionFile: typeof raw.sessionFile === 'string' ? raw.sessionFile : null,
    parentSessionFile: typeof raw.parentSessionFile === 'string' ? raw.parentSessionFile : null,
    tmuxPane: typeof raw.tmuxPane === 'string' ? raw.tmuxPane : null,
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    name: typeof raw.name === 'string' ? raw.name : null,
    firstMessage: typeof raw.firstMessage === 'string' ? raw.firstMessage : null,
    latestMessage: typeof raw.latestMessage === 'string' ? raw.latestMessage : null,
    mode: typeof raw.mode === 'string' ? raw.mode : 'auto',
    model: typeof raw.model === 'string' ? raw.model : null,
    status,
    startedAt: typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) ? raw.startedAt : updatedAt,
    updatedAt,
    completedTurns:
      typeof raw.completedTurns === 'number' && Number.isFinite(raw.completedTurns)
        ? Math.max(0, Math.floor(raw.completedTurns))
        : 0,
    tokens: {
      input: tIn,
      output: tOut,
      cacheRead: tCr,
      cacheWrite: tCw,
      total: tTot,
      contextTokens: tCtx,
    },
    phase,
  }
}

/** 读取 `<agyHome>/state/running-sessions/<sessionId>.json` 下的所有有效心跳文件。 */
export function readHeartbeatFiles(agyHome = AGY_HOME): Map<string, HeartbeatFileRecord> {
  const dir = join(agyHome, 'state', 'running-sessions')
  const map = new Map<string, HeartbeatFileRecord>()
  if (!existsSync(dir)) return map

  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return map
  }

  const now = Date.now()
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const filePath = join(dir, name)
    let raw: Record<string, unknown>
    try {
      raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    } catch {
      continue
    }
    const beat = parseHeartbeatRecord(raw, now)
    if (!beat) continue
    const sameHost = beat.host === HOST
    const alive = sameHost ? isProcessAlive(beat.pid) : now - beat.updatedAt <= HEARTBEAT_STALE_MS
    if (!alive) {
      if (sameHost) {
        try {
          rmSync(filePath, { force: true })
        } catch {
          // ignore
        }
      }
      continue
    }
    map.set(beat.sessionId, beat)
  }
  return map
}

export interface PresenceLockInfo {
  conversationId: string
  pid: number
  tmuxPane: string | null
  cwd: string | null
  lockMtimeMs: number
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

export interface TranscriptAnalysis {
  firstMessage: string | null
  latestMessage: string | null
  completedTurns: number
  modelId: string | null
  startedAt: number | null
  updatedAt: number | null
  tokens: SessionTokens
  phase: SessionPhase
}

/** 规范化本机工作目录或位置 URI，拒绝 ssh:// 远程 URI。 */
export function resolveLocalCwd(rawCwd?: string | null, fallbackCwd = process.cwd()): {
  cwd: string
  locationUri: string
  projectName: string
} {
  const input = (rawCwd ?? '').trim()
  if (!input) {
    const loc = build('file', resolve(fallbackCwd))
    return {
      cwd: loc.path,
      locationUri: loc.uri,
      projectName: basename(loc) || pathBasename(loc.path) || 'workspace',
    }
  }
  if (input.startsWith('ssh://')) {
    throw new AgyError('Antigravity CLI 仅支持在本机目录运行，不接受远程 ssh:// 位置', 400, 'remote_not_supported')
  }
  try {
    const loc = parse(input, { home: homedir() })
    if (loc.scheme !== 'file') {
      throw new AgyError('Antigravity CLI 仅支持 file:// 本机位置', 400, 'remote_not_supported')
    }
    return {
      cwd: loc.path,
      locationUri: loc.uri,
      projectName: basename(loc) || pathBasename(loc.path) || loc.path,
    }
  } catch (err) {
    if (err instanceof AgyError) throw err
    const abs = resolve(input.replace(/^file:\/\//, ''))
    const loc = build('file', abs)
    return {
      cwd: loc.path,
      locationUri: loc.uri,
      projectName: basename(loc) || pathBasename(loc.path) || loc.path,
    }
  }
}

export interface ResolvedCwdUri {
  kind: 'local' | 'ssh'
  device: string | null
  cwd: string
  locationUri: string
  projectName: string
}

/** 规范化工作目录或位置 URI，同时支持本机 `file://` 与远程 `ssh://<device>/abs/path`。 */
export function resolveCwdUri(
  rawCwd?: string | null,
  fallbackCwd = process.cwd(),
): ResolvedCwdUri {
  const input = (rawCwd ?? '').trim()
  if (!input) {
    const local = resolveLocalCwd('', fallbackCwd)
    return { kind: 'local', device: null, ...local }
  }
  if (input.startsWith('ssh://')) {
    let loc
    try {
      loc = parse(input, { home: homedir() })
    } catch (err) {
      throw new AgyError(
        `无效的远程位置 URI：${err instanceof Error ? err.message : String(err)}`,
        400,
        'invalid_cwd',
      )
    }
    if (loc.scheme !== 'ssh' || !loc.device) {
      throw new AgyError(`ssh:// 位置缺少设备名：${input}`, 400, 'invalid_cwd')
    }
    return {
      kind: 'ssh',
      device: loc.device,
      cwd: loc.path,
      locationUri: loc.uri,
      projectName: basename(loc) || pathBasename(loc.path) || loc.device,
    }
  }
  const local = resolveLocalCwd(input, fallbackCwd)
  return { kind: 'local', device: null, ...local }
}

/** 根据 conversationId 生成确定性的 tmux 会话名。 */
export function tmuxSessionNameOf(conversationId: string): string {
  const clean = conversationId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12)
  return `agy-${clean || 'main'}`
}

/** 剥离 Antigravity transcript 中 USER_INPUT 的 <USER_REQUEST> 包装标签。 */
export function extractCleanUserPrompt(rawContent: unknown): string | null {
  if (typeof rawContent !== 'string' || !rawContent.trim()) return null
  const match = rawContent.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  const body = (match ? match[1] : rawContent)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!body) return null
  return body.length > 140 ? `${body.slice(0, 140).trimEnd()}…` : body
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

/** 只读查询 conversation_summaries.db。 */
export function readSqliteSummaries(
  agyHome = AGY_HOME,
  limit = 40,
): Map<string, SqliteConversationSummary> {
  const dbPath = join(agyHome, 'conversation_summaries.db')
  const map = new Map<string, SqliteConversationSummary>()
  if (!existsSync(dbPath)) return map

  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const stmt = db.prepare(`
      SELECT
        conversation_id,
        title,
        preview,
        step_count,
        last_modified_time,
        last_user_input_time,
        workspace_uris,
        status,
        project_id,
        agent_name,
        parent_conversation_id,
        not_fully_idle
      FROM conversation_summaries
      WHERE killed = 0
      ORDER BY last_modified_time DESC
      LIMIT ?
    `)
    const rows = stmt.all(limit) as Array<Record<string, unknown>>
    for (const row of rows) {
      const id = typeof row.conversation_id === 'string' ? row.conversation_id : ''
      if (!id) continue
      let workspaceUris: string[] = []
      if (typeof row.workspace_uris === 'string' && row.workspace_uris.trim()) {
        try {
          const parsed = JSON.parse(row.workspace_uris)
          if (Array.isArray(parsed)) {
            workspaceUris = parsed.filter((u): u is string => typeof u === 'string' && u.length > 0)
          }
        } catch {
          // ignore
        }
      }
      map.set(id, {
        conversationId: id,
        title: typeof row.title === 'string' ? row.title : '',
        preview: typeof row.preview === 'string' ? row.preview : '',
        stepCount: typeof row.step_count === 'number' ? row.step_count : 0,
        lastModifiedTimeMs: parseIsoMs(row.last_modified_time) ?? Date.now(),
        lastUserInputTimeMs: parseIsoMs(row.last_user_input_time) ?? Date.now(),
        workspaceUris,
        status: typeof row.status === 'string' ? row.status : '',
        projectId: typeof row.project_id === 'string' ? row.project_id : '',
        agentName: typeof row.agent_name === 'string' ? row.agent_name : '',
        parentConversationId:
          typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id : '',
        notFullyIdle: Boolean(row.not_fully_idle),
      })
    }
  } catch {
    // 数据库锁竞争或损坏时降级为空表，不影响进程锁探测
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }
  return map
}

// ---------------------------------------------------------------------------
// 内存活跃会话与预建会话注册表 + SSE 集合流分发
// ---------------------------------------------------------------------------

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
  answer?: string | null
  error?: string | null
  outputLength?: number
}

const localSessions = new Map<string, LocalRegisteredSession>()
const activeEntities = new Map<string, AgySessionEntity>()
const allEntities = new Map<string, AgySessionEntity>()
const lastKnownTmuxPanes = new Map<string, string>()

type SessionExitHook = (info: {
  sessionId: string
  tmuxPane: string | null
  wasManagedWeb: boolean
}) => void
let sessionExitHook: SessionExitHook | null = null

export function setSessionExitHook(hook: SessionExitHook | null): void {
  sessionExitHook = hook
}

const EPOCH = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
let revision = 1

type ChangeListener = (change: {
  revision: number
  upserted: AgySessionEntity[]
  removed: string[]
}) => void

const listeners = new Set<ChangeListener>()

export function registerLocalSession(entry: LocalRegisteredSession): void {
  localSessions.set(entry.id, entry)
  syncAgySessions()
}

export function removeLocalSession(id: string): void {
  localSessions.delete(id)
  syncAgySessions()
}

/** 清理指定会话的心跳文件（若存在）。 */
export function removeHeartbeatFile(id: string, agyHome = AGY_HOME): boolean {
  const safeId = String(id || '').replace(/[^A-Za-z0-9._-]/g, '_') || 'session'
  const filePath = join(agyHome, 'state', 'running-sessions', `${safeId}.json`)
  if (!existsSync(filePath)) return false
  try {
    rmSync(filePath, { force: true })
    return true
  } catch {
    return false
  }
}

export function getLocalSession(id: string): LocalRegisteredSession | null {
  return localSessions.get(id) ?? null
}

export function onCollectionChange(listener: ChangeListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getCollectionCursor(): { epoch: string; revision: number } {
  return { epoch: EPOCH, revision }
}

export function listAgySessions(options: { includeHistory?: boolean } = {}): AgySessionEntity[] {
  const source = options.includeHistory ? allEntities : activeEntities
  return [...source.values()].sort((a, b) => {
    const aActive = a.runtimes.length > 0 ? 1 : 0
    const bActive = b.runtimes.length > 0 ? 1 : 0
    if (aActive !== bActive) return bActive - aActive
    return b.telemetry.startedAt - a.telemetry.startedAt
  })
}

export function getAgySession(id: string): AgySessionEntity | null {
  return allEntities.get(id) ?? activeEntities.get(id) ?? null
}

function serializeEntitySignature(entity: AgySessionEntity): string {
  return JSON.stringify({
    id: entity.id,
    kind: entity.kind,
    cwd: entity.cwd,
    title: entity.title,
    firstMessage: entity.firstMessage,
    latestMessage: entity.latestMessage,
    state: entity.state,
    model: entity.model,
    completedTurns: entity.telemetry.completedTurns,
    tokens: entity.telemetry.tokens,
    phaseCategory: entity.telemetry.phase.category,
    phaseSubstate: entity.telemetry.phase.substate,
    phaseTool: entity.telemetry.phase.toolName,
    tmuxPane: entity.telemetry.tmuxPane,
    runtimes: entity.runtimes.map((r) => `${r.origin}:${r.pid}:${r.status}`),
    execution: entity.execution,
  })
}

const lastSignatures = new Map<string, string>()
const localActiveEntities = new Map<string, AgySessionEntity>()
const localAllEntities = new Map<string, AgySessionEntity>()
const remoteActiveByDevice = new Map<string, Map<string, AgySessionEntity>>()
const remoteAllByDevice = new Map<string, Map<string, AgySessionEntity>>()
const streamHandles = new Map<string, { close: () => void }>()
const streamConnecting = new Set<string>()
const remoteRetryTimers = new Map<string, NodeJS.Timeout>()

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

const remoteStats = new Map<string, RemoteStreamStats>()

export function getRemoteSyncStats(): RemoteStreamStats[] {
  return Array.from(remoteStats.values(), (s) => ({ ...s }))
}

function normalizeRemoteWorkspaceUri(device: string, rawUriOrPath: string): ResolvedCwdUri {
  const trimmed = rawUriOrPath.trim()
  if (!trimmed) {
    return {
      kind: "ssh",
      device,
      cwd: "/",
      locationUri: build("ssh", device, "/").uri,
      projectName: device,
    }
  }
  if (trimmed.startsWith("ssh://")) return resolveCwdUri(trimmed)
  const pathPart = trimmed.startsWith("file://") ? trimmed.slice("file://".length) : trimmed
  const absPath = pathPart.startsWith("/") ? pathPart : `/${pathPart}`
  const loc = build("ssh", device, absPath)
  return {
    kind: "ssh",
    device,
    cwd: loc.path,
    locationUri: loc.uri,
    projectName: basename(loc) || pathBasename(loc.path) || device,
  }
}

function buildSingleSessionEntity(
  id: string,
  device: string | null,
  basePath: string,
  summary: SqliteConversationSummary | undefined,
  beat: HeartbeatFileRecord | undefined,
  local: LocalRegisteredSession | undefined,
  now = Date.now(),
): { entity: AgySessionEntity; isAlive: boolean } {
  const isLocal = device === null
  const isAlive =
    Boolean(beat) ||
    (local !== undefined && (local.status === "running" || local.status === "idle"))

  const rawUriOrPath = summary?.workspaceUris?.[0] ?? beat?.cwd ?? local?.cwd ?? ""
  const resolved = isLocal
    ? resolveCwdUri(rawUriOrPath || process.cwd())
    : normalizeRemoteWorkspaceUri(device, rawUriOrPath)

  const startedAt =
    beat?.startedAt ??
    local?.startedAt ??
    summary?.lastUserInputTimeMs ??
    summary?.lastModifiedTimeMs ??
    now
  const updatedAt =
    Math.max(beat?.updatedAt ?? 0, local?.updatedAt ?? 0, summary?.lastModifiedTimeMs ?? 0) ||
    startedAt

  const firstMessage = beat?.firstMessage ?? local?.firstMessage ?? (summary?.preview || null)
  const latestMessage = beat?.latestMessage ?? firstMessage
  const title =
    (summary?.title && summary.title.trim()) ||
    beat?.name ||
    local?.title ||
    firstMessage ||
    `Antigravity #${id.slice(0, 8)}`
  const rawModel = beat?.model ?? local?.model ?? (summary?.agentName || null)
  const model = rawModel
    ? {
        provider: rawModel.includes("/") ? rawModel.split("/")[0] : "google",
        modelId: rawModel.includes("/") ? rawModel.split("/").slice(1).join("/") : rawModel,
      }
    : null

  const parentId = summary?.parentConversationId ? summary.parentConversationId : null
  const kind: AgySessionEntity["kind"] =
    local?.kind === "task" ? "task" : parentId ? "subagent" : local?.kind === "chat" ? "chat" : "cli"

  const defaultPhase: SessionPhase =
    local?.status === "running"
      ? { category: "wait", substate: "wait_llm", since: startedAt }
      : { category: "wait", substate: "wait_user", since: updatedAt, interactionKind: "idle" }
  const phase = beat?.phase ?? defaultPhase
  const tokens: SessionTokens =
    beat?.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, contextTokens: null }

  const runtimes: SessionRuntimeFact[] = []
  if (local && (local.status === "running" || local.status === "idle")) {
    runtimes.push({
      instanceId: `local:${id}`,
      origin: "local",
      host: HOST,
      pid: local.pid || process.pid,
      status: local.status === "running" ? "running" : "idle",
      updatedAt,
    })
  }
  if (beat?.pid) {
    runtimes.push({
      instanceId: `process:${beat.host || device || HOST}:${beat.pid}:${id}`,
      origin: "process",
      host: beat.host || device || HOST,
      pid: beat.pid,
      status:
        beat.status === "running" ||
        phase.category === "output" ||
        phase.substate === "wait_tool" ||
        phase.substate === "wait_llm"
          ? "running"
          : "idle",
      updatedAt,
    })
  }

  const brainDir = isLocal
    ? existsSync(join(basePath, "brain", id))
      ? join(basePath, "brain", id)
      : null
    : build("ssh", device, `${basePath}/brain/${id}`).uri
  const occupiedByExternal = Boolean(beat && local?.kind !== "chat")

  const entity: AgySessionEntity = {
    id,
    agentType: "agy",
    kind,
    originated: local ? "web" : null,
    cwd: resolved.cwd,
    locationUri: resolved.locationUri,
    projectName: resolved.projectName,
    title,
    firstMessage,
    latestMessage,
    parentConversationId: parentId,
    state:
      local?.status === "error"
        ? "failed"
        : beat?.status === "running" ||
            phase.category === "output" ||
            phase.substate === "wait_tool" ||
            phase.substate === "wait_llm" ||
            local?.status === "running"
          ? "running"
          : isAlive
            ? "ready"
            : "idle",
    model,
    telemetry: {
      startedAt,
      completedTurns: beat?.completedTurns ?? Math.max(0, Math.floor((summary?.stepCount ?? 0) / 3)),
      tmuxPane: beat?.tmuxPane ?? null,
      tokens,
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
    capabilities: {
      occupied: occupiedByExternal,
      hasTmux: true,
      tmuxSession: tmuxSessionNameOf(id),
      canAttachTui: !occupiedByExternal && local?.status !== "running",
    },
    execution:
      local?.kind === "task"
        ? {
            timeoutMs: 600_000,
            outcome:
              local.status === "running"
                ? "running"
                : local.status === "done"
                  ? "ok"
                  : local.status === "cancelled"
                    ? "cancelled"
                    : "error",
            outputLength: local.outputLength ?? 0,
            lastText: local.answer ?? "",
          }
        : null,
  }
  return { entity, isAlive }
}

const scopeSummaries = new Map<string, Map<string, SqliteConversationSummary>>()
const scopeHeartbeats = new Map<string, Map<string, HeartbeatFileRecord>>()

function notifyListeners(upserted: AgySessionEntity[], removed: string[]): void {
  if (upserted.length === 0 && removed.length === 0) return
  revision += 1
  for (const listener of listeners) {
    listener({ revision, upserted, removed })
  }
}

function handleActiveRemoval(id: string, agyHome: string): void {
  const prevEntity = activeEntities.get(id)
  if (!prevEntity) return
  activeEntities.delete(id)
  lastSignatures.delete(id)
  const prevPane = prevEntity.telemetry.tmuxPane ?? lastKnownTmuxPanes.get(id) ?? null
  const wasManagedWeb = prevEntity.originated === "web"
  const isRemote = prevEntity.locationUri.startsWith("ssh://")
  lastKnownTmuxPanes.delete(id)
  if (!isRemote) {
    removeHeartbeatFile(id, agyHome)
    if (sessionExitHook) {
      try {
        sessionExitHook({ sessionId: id, tmuxPane: prevPane, wasManagedWeb })
      } catch {
        // ignore
      }
    }
  }
}

/** O(1) 更新单个会话实体并直接广播增量，不重扫全表。 */
function upsertSingleSessionEntity(id: string, device: string | null, basePath: string): void {
  const scopeKey = device ?? "__local__"
  const summary = scopeSummaries.get(scopeKey)?.get(id)
  const beat = scopeHeartbeats.get(scopeKey)?.get(id)
  const local = device === null ? localSessions.get(id) : undefined

  if (!summary && !beat && !local) {
    allEntities.delete(id)
    if (activeEntities.has(id)) {
      handleActiveRemoval(id, device === null ? basePath : AGY_HOME)
      notifyListeners([], [id])
    }
    return
  }

  const { entity, isAlive } = buildSingleSessionEntity(id, device, basePath, summary, beat, local)
  allEntities.set(id, entity)
  if (isAlive) {
    activeEntities.set(id, entity)
    notifyListeners([entity], [])
  } else if (activeEntities.has(id)) {
    handleActiveRemoval(id, device === null ? basePath : AGY_HOME)
    notifyListeners([], [id])
  }
}

export function applyHeartbeatFileDelta(
  device: string | null,
  basePath: string,
  delta: { upserts: Array<{ name: string; content: string }>; removes: string[] },
): void {
  const scopeKey = device ?? "__local__"
  let heartbeats = scopeHeartbeats.get(scopeKey)
  if (!heartbeats) {
    heartbeats = new Map<string, HeartbeatFileRecord>()
    scopeHeartbeats.set(scopeKey, heartbeats)
  }
  const now = Date.now()

  for (const name of delta.removes) {
    const id = name.endsWith(".json") ? name.slice(0, -5) : name
    if (!id) continue
    heartbeats.delete(id)
    upsertSingleSessionEntity(id, device, basePath)
  }

  for (const item of delta.upserts) {
    let raw: Record<string, unknown>
    try {
      raw = JSON.parse(item.content) as Record<string, unknown>
    } catch {
      continue
    }
    const beat = parseHeartbeatRecord(raw, now)
    if (!beat) continue
    if (beat.tmuxPane) lastKnownTmuxPanes.set(beat.sessionId, beat.tmuxPane)
    const alive = beat.host === HOST ? isProcessAlive(beat.pid) : now - beat.updatedAt <= HEARTBEAT_STALE_MS
    if (!alive) {
      heartbeats.delete(beat.sessionId)
    } else {
      heartbeats.set(beat.sessionId, beat)
    }
    upsertSingleSessionEntity(beat.sessionId, device, basePath)
  }
}

export function applySummaryRows(
  device: string | null,
  basePath: string,
  summaries: Map<string, SqliteConversationSummary>,
): void {
  const scopeKey = device ?? "__local__"
  scopeSummaries.set(scopeKey, summaries)
  const heartbeats = scopeHeartbeats.get(scopeKey) ?? new Map<string, HeartbeatFileRecord>()
  const ids = new Set<string>([
    ...summaries.keys(),
    ...heartbeats.keys(),
    ...(device === null ? localSessions.keys() : []),
    ...Array.from(activeEntities.entries())
      .filter(([, ent]) =>
        device === null
          ? !ent.locationUri.startsWith('ssh://')
          : ent.locationUri.startsWith(`ssh://${device}/`),
      )
      .map(([id]) => id),
  ])
  for (const id of ids) {
    upsertSingleSessionEntity(id, device, basePath)
  }
}

export function syncAgySessions(agyHome = AGY_HOME): void {
  const heartbeats = readHeartbeatFiles(agyHome)
  const summaries = readSqliteSummaries(agyHome, 50)
  const now = Date.now()
  for (const [id, beat] of heartbeats.entries()) {
    if (beat.tmuxPane) lastKnownTmuxPanes.set(id, beat.tmuxPane)
  }
  for (const [id, local] of [...localSessions.entries()]) {
    if (local.kind !== "chat") continue
    const beat = heartbeats.get(id)
    if (beat) {
      local.hasObservedPresence = true
      if (beat.tmuxPane) local.tmuxPane = beat.tmuxPane
      continue
    }
    if (local.hasObservedPresence || (!isProcessAlive(local.pid) && now - local.updatedAt > 3_000)) {
      localSessions.delete(id)
    }
  }
  scopeHeartbeats.set("__local__", heartbeats)
  applySummaryRows(null, agyHome, summaries)
}

async function fetchRemoteSummaries(device: string, remoteHomeUri: string): Promise<Map<string, SqliteConversationSummary>> {
  const engine = getResourceEngine()
  const res = await engine
    .sqliteQuery(
      remoteHomeUri,
      ["conversation_summaries.db"],
      `SELECT conversation_id, title, preview, step_count, last_modified_time, last_user_input_time, workspace_uris, status, project_id, agent_name, parent_conversation_id, not_fully_idle
       FROM conversation_summaries WHERE killed = 0 ORDER BY last_modified_time DESC LIMIT 30`,
    )
    .catch(() => null)
  const summaries = new Map<string, SqliteConversationSummary>()
  if (!res) return summaries
  const idx = Object.fromEntries(res.columns.map((c, i) => [c, i]))
  const strCell = (v: unknown): string => (typeof v === "string" ? v : "")
  for (const row of res.rows) {
    const id = strCell(row[idx.conversation_id])
    if (!id) continue
    let workspaceUris: string[] = []
    const rawWs = row[idx.workspace_uris]
    if (typeof rawWs === "string" && rawWs.trim()) {
      try {
        const arr = JSON.parse(rawWs)
        if (Array.isArray(arr)) workspaceUris = arr.filter((x): x is string => typeof x === "string")
      } catch {
        // ignore
      }
    }
    summaries.set(id, {
      conversationId: id,
      title: strCell(row[idx.title]),
      preview: strCell(row[idx.preview]),
      stepCount: Number(row[idx.step_count] ?? 0) || 0,
      lastModifiedTimeMs: Number(row[idx.last_modified_time] ?? 0) || 0,
      lastUserInputTimeMs: Number(row[idx.last_user_input_time] ?? 0) || 0,
      workspaceUris,
      status: strCell(row[idx.status]),
      projectId: strCell(row[idx.project_id]),
      agentName: strCell(row[idx.agent_name]),
      parentConversationId: strCell(row[idx.parent_conversation_id]),
      notFullyIdle: Boolean(row[idx.not_fully_idle]),
    })
  }
  return summaries
}

function ensureRemoteStat(device: string): RemoteStreamStats {
  let stat = remoteStats.get(device)
  if (!stat) {
    stat = {
      device,
      connected: false,
      snapshotCount: 0,
      errorCount: 0,
      consecutiveFailures: 0,
      backoffMs: 0,
      lastSnapshotAt: null,
      lastError: null,
    }
    remoteStats.set(device, stat)
  }
  return stat
}

const summaryRefreshTimers = new Map<string, NodeJS.Timeout>()
const summaryRefreshInFlight = new Set<string>()
const summaryRefreshCooldownUntil = new Map<string, number>()

function isSummaryDbWriteEvent(ev: { kind: string; paths: string[] }): boolean {
  if (ev.kind !== 'create' && ev.kind !== 'modify') return false
  return ev.paths.some(
    (p) => p === 'conversation_summaries.db' || p === 'conversation_summaries.db-wal',
  )
}

function scheduleSummaryRefresh(scopeKey: string, fn: () => Promise<void> | void): void {
  if (Date.now() < (summaryRefreshCooldownUntil.get(scopeKey) ?? 0)) return
  if (summaryRefreshInFlight.has(scopeKey) || summaryRefreshTimers.has(scopeKey)) return
  const timer = setTimeout(() => {
    summaryRefreshTimers.delete(scopeKey)
    if (summaryRefreshInFlight.has(scopeKey)) return
    summaryRefreshInFlight.add(scopeKey)
    Promise.resolve(fn())
      .catch(() => undefined)
      .finally(() => {
        summaryRefreshInFlight.delete(scopeKey)
        // 避免只读打开 SQLite WAL 时触发的自激 watch 事件
        summaryRefreshCooldownUntil.set(scopeKey, Date.now() + 1_500)
      })
  }, 1_000)
  timer.unref?.()
  summaryRefreshTimers.set(scopeKey, timer)
}

export async function syncRemoteAgyDevice(device: string): Promise<void> {
  if (!isRemoteEnabled()) return
  if (streamHandles.has(device) || streamConnecting.has(device)) return
  streamConnecting.add(device)
  const stat = ensureRemoteStat(device)
  try {
    const engine = getResourceEngine()
    const remoteHomePath = await resolveRemoteAgyHome(device)
    const remoteHomeUri = build("ssh", device, remoteHomePath).uri
    const [summaries, hbHandle, dbHandle] = await Promise.all([
      fetchRemoteSummaries(device, remoteHomeUri),
      engine
        .watchDirFiles(remoteHomeUri, ["state", "running-sessions"], ".json", (delta) => {
          stat.connected = true
          stat.snapshotCount += 1
          stat.consecutiveFailures = 0
          stat.backoffMs = 0
          stat.lastSnapshotAt = Date.now()
          stat.lastError = null
          applyHeartbeatFileDelta(device, remoteHomePath, delta)
        })
        .catch(() => null),
      engine
        .watch(remoteHomeUri, [], false, (ev) => {
          if (isSummaryDbWriteEvent(ev)) {
            scheduleSummaryRefresh(device, async () => {
              const s = await fetchRemoteSummaries(device, remoteHomeUri)
              applySummaryRows(device, remoteHomePath, s)
            })
          }
        })
        .catch(() => null),
    ])
    applySummaryRows(device, remoteHomePath, summaries)
    if (hbHandle || dbHandle) {
      streamHandles.set(device, {
        close: () => {
          hbHandle?.close()
          dbHandle?.close()
        },
      })
    }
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
    console.warn(
      `[agy-web] 远端设备 ${device} 会话流连接失败（第 ${stat.consecutiveFailures} 次），退避 ${stat.backoffMs}ms：${stat.lastError}`,
    )
    const prev = remoteRetryTimers.get(device)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      remoteRetryTimers.delete(device)
      void syncRemoteAgyDevice(device)
    }, stat.backoffMs)
    timer.unref?.()
    remoteRetryTimers.set(device, timer)
  } finally {
    streamConnecting.delete(device)
  }
}

export async function syncAllRemoteAgyDevices(): Promise<void> {
  if (!isRemoteEnabled()) return
  const devices = await listRegisteredDevices()
  await Promise.all(devices.map((dev) => syncRemoteAgyDevice(dev)))
}

export function startLiveSessionSync(intervalMs = 60_000): () => void {
  syncAgySessions()
  if (existsSync(AGY_HOME)) {
    const localUri = `file://${AGY_HOME}`
    const engine = getResourceEngine()
    void Promise.all([
      engine
        .watchDirFiles(localUri, ["state", "running-sessions"], ".json", (delta) =>
          applyHeartbeatFileDelta(null, AGY_HOME, delta),
        )
        .catch(() => null),
      engine
        .watch(localUri, [], false, (ev) => {
          if (isSummaryDbWriteEvent(ev)) {
            scheduleSummaryRefresh('__local__', () => {
              applySummaryRows(null, AGY_HOME, readSqliteSummaries(AGY_HOME, 50))
            })
          }
        })
        .catch(() => null),
    ]).then(([hb, db]) => {
      streamHandles.set("__local__", {
        close: () => {
          hb?.close()
          db?.close()
        },
      })
    })
  }

  let discoveryTimer: NodeJS.Timeout | null = null
  if (isRemoteEnabled()) {
    void syncAllRemoteAgyDevices()
    discoveryTimer = setInterval(() => {
      void syncAllRemoteAgyDevices()
    }, Math.max(30_000, intervalMs))
    discoveryTimer.unref?.()
  }

  return () => {
    if (discoveryTimer) clearInterval(discoveryTimer)
    for (const t of summaryRefreshTimers.values()) clearTimeout(t)
    summaryRefreshTimers.clear()
    for (const t of remoteRetryTimers.values()) clearTimeout(t)
    remoteRetryTimers.clear()
    for (const h of streamHandles.values()) h.close()
    streamHandles.clear()
  }
}

export async function listBrainArtifactsRemote(
  device: string,
  conversationId: string,
): Promise<Array<{ name: string; path: string; size: number; mtimeMs: number }>> {
  const engine = getResourceEngine()
  const remoteHomePath = await resolveRemoteAgyHome(device)
  const remoteHomeUri = build('ssh', device, remoteHomePath).uri
  try {
    const entries = await engine.list(remoteHomeUri, ['brain', conversationId])
    return entries
      .filter((e) => e.type === 'file' && !e.name.startsWith('.'))
      .map((e) => ({
        name: e.name,
        path: build('ssh', device, `${remoteHomePath}/brain/${conversationId}/${e.name}`).uri,
        size: e.size,
        mtimeMs: e.mtime,
      }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
  } catch {
    return []
  }
}

/** 列出某个会话 brain/<id> 目录下的用户可见产物（排除 .system_generated）。 */
export function listBrainArtifacts(agyHome: string, conversationId: string): Array<{
  name: string
  path: string
  size: number
  mtimeMs: number
}> {
  const dir = join(agyHome, 'brain', conversationId)
  if (!existsSync(dir)) return []
  try {
    const names = readdirSync(dir)
    const items: Array<{ name: string; path: string; size: number; mtimeMs: number }> = []
    for (const name of names) {
      if (name.startsWith('.')) continue
      const fullPath = join(dir, name)
      try {
        const st = statSync(fullPath)
        if (st.isFile()) {
          items.push({ name, path: fullPath, size: st.size, mtimeMs: st.mtimeMs })
        }
      } catch {
        continue
      }
    }
    return items.sort((a, b) => b.mtimeMs - a.mtimeMs)
  } catch {
    return []
  }
}
