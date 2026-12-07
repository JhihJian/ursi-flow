import { homedir, hostname } from 'node:os'
import { basename as pathBasename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { basename, build, parse } from '@ursi/location'
import {
  scanTmuxSessions,
  scanTmuxSessionsStrict,
  tmuxSessionNameOf as formatTmuxSessionName,
  type TmuxSessionRecord,
} from '@ursi/tmux-session'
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
} from './types.ts'

const HOST = hostname()
export const TMUX_SCAN_MS = 2_000
const REPO_APP_ROOT = fileURLToPath(new URL('../..', import.meta.url))
export const HEARTBEAT_PLUGIN_ID = 'agy-session-heartbeat'
const PLUGIN_FILES = ['plugin.json', 'hooks.json', 'heartbeat.mjs'] as const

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
    throw new AgyError(`内置状态插件源文件缺失：${info.sourcePath}`, 500, 'plugin_source_missing')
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

export const scanTmuxSessionsLocal = () => scanTmuxSessions(getResourceEngine(), 'agy', 'file:///')
export const scanTmuxSessionsRemote = (device: string) =>
  scanTmuxSessions(getResourceEngine(), 'agy', build('ssh', device, '/').uri)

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

export const tmuxSessionNameOf = (id: string): string => formatTmuxSessionName('agy', id)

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

// ---------------------------------------------------------------------------
// 极简作用域状态（tmux ls 作为唯一活跃源 + task 本地运行态）
// ---------------------------------------------------------------------------

interface ScopeRuntime {
  device: string | null
  tmuxSessions: Map<string, TmuxSessionRecord>
  scanTimer: NodeJS.Timeout | null
  retryTimer: NodeJS.Timeout | null
  scanning: boolean
  connecting: boolean
  stats: RemoteStreamStats | null
}

const scopes = new Map<string, ScopeRuntime>()
const localSessions = new Map<string, LocalRegisteredSession>()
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
function ensureScope(device: string | null): ScopeRuntime {
  const key = scopeKeyOf(device)
  let scope = scopes.get(key)
  if (!scope) {
    scope = {
      device,
      tmuxSessions: new Map(),
      scanTimer: null,
      retryTimer: null,
      scanning: false,
      connecting: false,
      stats: device
        ? { device, connected: false, snapshotCount: 0, errorCount: 0, consecutiveFailures: 0, backoffMs: 0, lastSnapshotAt: null, lastError: null }
        : null,
    }
    scopes.set(key, scope)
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
  })
  upsertSingleSessionEntity(entry.id, scopeDeviceOfLocal(entry))
}

export function removeLocalSession(id: string): void {
  const device = scopeDeviceOfLocal(localSessions.get(id))
  localSessions.delete(id)
  upsertSingleSessionEntity(id, device)
}

function buildSingleSessionEntity(
  id: string,
  device: string | null,
  tmux: TmuxSessionRecord | undefined,
  local: LocalRegisteredSession | undefined,
  now = Date.now(),
): { entity: AgySessionEntity; isAlive: boolean } {
  const rawUriOrPath = tmux?.locationUri || tmux?.cwd || local?.cwd || ''
  const resolved = resolveScopeCwd(rawUriOrPath, device)
  const isLocal = resolved.kind !== 'ssh'
  const isAlive = Boolean(tmux) || (local !== undefined && (local.status === 'running' || local.status === 'idle'))
  const cwd = isLocal ? resolved.cwd : resolved.locationUri

  const startedAt = local?.startedAt ?? now
  const updatedAt = local?.updatedAt ?? now
  const firstMessage = local?.firstMessage ?? null
  const title = tmux?.title || local?.title || firstMessage || (tmux?.cmd ? `${tmux.cmd} #${id.slice(0, 8)}` : `Antigravity #${id.slice(0, 8)}`)
  const rawModel = local?.model ?? null
  const model = rawModel
    ? { provider: rawModel.includes('/') ? rawModel.split('/')[0] : 'google', modelId: rawModel.includes('/') ? rawModel.split('/').slice(1).join('/') : rawModel }
    : null

  const kind: AgySessionEntity['kind'] = local?.kind === 'task' ? 'task' : local?.kind === 'chat' ? 'chat' : 'cli'
  const busy = tmux?.status === 'running' || local?.status === 'running'
  const phase: SessionPhase = busy
    ? { category: 'wait', substate: 'wait_llm', since: startedAt }
    : { category: 'wait', substate: 'wait_user', since: updatedAt, interactionKind: 'idle' }

  const runtimes: SessionRuntimeFact[] = []
  if (local && (local.status === 'running' || local.status === 'idle')) {
    runtimes.push({ instanceId: `local:${id}`, origin: 'local', host: HOST, pid: local.pid || process.pid, status: local.status === 'running' ? 'running' : 'idle', updatedAt })
  }
  if (tmux?.panePid) {
    const h = device ?? resolved.device ?? HOST
    runtimes.push({ instanceId: `process:${h}:${tmux.panePid}:${id}`, origin: 'process', host: h, pid: tmux.panePid, status: busy ? 'running' : 'idle', updatedAt })
  }

  const occupied = Boolean(tmux && local?.kind !== 'chat')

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
      latestMessage: firstMessage,
      parentConversationId: null,
      state: local?.status === 'error' ? 'failed' : busy ? 'running' : isAlive ? 'ready' : 'idle',
      model,
      telemetry: {
        startedAt,
        completedTurns: 0,
        tmuxPane: tmux?.tmuxPane || local?.tmuxPane || null,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, contextTokens: null },
        phase,
      },
      disk: {
        firstMessage: firstMessage ?? undefined,
        createdAt: startedAt,
        updatedAt,
        projectName: resolved.projectName,
        stepCount: 0,
        brainDir: null,
      },
      runtimes,
      capabilities: { occupied, hasTmux: true, tmuxSession: tmux?.tmuxSession ?? tmuxSessionNameOf(id), canAttachTui: !occupied && local?.status !== 'running' },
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

function handleActiveRemoval(id: string): void {
  const prev = activeEntities.get(id)
  if (!prev) return
  activeEntities.delete(id)
  try {
    sessionExitHook?.({
      sessionId: id,
      tmuxPane: prev.telemetry.tmuxPane ?? null,
      wasManagedWeb: prev.originated === 'web',
      locationUri: prev.locationUri,
    })
  } catch { /* ignore */ }
}

function upsertSingleSessionEntity(id: string, device: string | null): void {
  const scope = ensureScope(device)
  const local = localSessions.get(id)
  if (local && scopeDeviceOfLocal(local) !== device) return
  const tmux = scope.tmuxSessions.get(id)

  if (!tmux && !local) {
    allEntities.delete(id)
    if (activeEntities.has(id)) {
      handleActiveRemoval(id)
      notifyListeners([], [id])
    }
    return
  }

  const { entity, isAlive } = buildSingleSessionEntity(id, device, tmux, local)
  allEntities.set(id, entity)
  if (isAlive) {
    activeEntities.set(id, entity)
    notifyListeners([entity], [])
  } else if (activeEntities.has(id)) {
    handleActiveRemoval(id)
    notifyListeners([], [id])
  }
}

function upsertScope(device: string | null): void {
  const scope = ensureScope(device)
  const ids = new Set<string>([
    ...scope.tmuxSessions.keys(),
    ...[...localSessions.entries()].filter(([, l]) => scopeDeviceOfLocal(l) === device).map(([id]) => id),
    ...[...activeEntities.entries()]
      .filter(([, e]) => (device === null ? !e.locationUri.startsWith('ssh://') : e.locationUri.startsWith(`ssh://${device}/`)))
      .map(([id]) => id),
  ])
  for (const id of ids) upsertSingleSessionEntity(id, device)
}

export function applyTmuxSessions(device: string | null, sessions: Map<string, TmuxSessionRecord>): void {
  ensureScope(device).tmuxSessions = sessions
  upsertScope(device)
}

export async function syncAgySessions(): Promise<void> {
  const tmuxSessions = await scanTmuxSessionsLocal()
  applyTmuxSessions(null, tmuxSessions)
}

export function stopRemoteDevice(device: string): void {
  const scope = scopes.get(device)
  if (scope?.stats && selfDevices.has(device)) scope.stats.lastError = '本机别名，已并入本机作用域'
  if (scope?.scanTimer) clearInterval(scope.scanTimer)
  if (scope?.retryTimer) clearTimeout(scope.retryTimer)
  if (scope) {
    scope.scanTimer = null
    scope.retryTimer = null
    scope.tmuxSessions.clear()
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

async function scanScopeTmuxOnce(device: string | null, homeUri: string): Promise<void> {
  const scope = ensureScope(device)
  if (scope.scanning) return
  scope.scanning = true
  try {
    const tmuxSessions = await scanTmuxSessionsStrict(getResourceEngine(), 'agy', homeUri)
    if (scope.stats) {
      scope.stats.connected = true
      scope.stats.snapshotCount += 1
      scope.stats.consecutiveFailures = 0
      scope.stats.backoffMs = 0
      scope.stats.lastSnapshotAt = Date.now()
      scope.stats.lastError = null
    }
    applyTmuxSessions(device, tmuxSessions)
  } catch (err) {
    if (scope.stats) {
      scope.stats.errorCount += 1
      scope.stats.consecutiveFailures += 1
      scope.stats.lastError = err instanceof Error ? err.message : String(err)
    }
    console.warn(`[agy-web] ${device ? `远端设备 ${device}` : '本机'} tmux 探测失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    scope.scanning = false
  }
}

function attachScopeScan(device: string | null, homeUri: string): void {
  const scope = ensureScope(device)
  void scanScopeTmuxOnce(device, homeUri)
  if (scope.scanTimer) clearInterval(scope.scanTimer)
  scope.scanTimer = setInterval(
    () => void scanScopeTmuxOnce(device, homeUri),
    TMUX_SCAN_MS,
  )
  scope.scanTimer.unref?.()
}

export async function syncRemoteAgyDevice(device: string): Promise<void> {
  if (!isRemoteEnabled()) return
  const scope = ensureScope(device)
  const stat = scope.stats!
  if (scope.scanTimer || scope.retryTimer || scope.connecting) return
  scope.connecting = true
  try {
    if (!selfDevices.has(device) && (await isSelfDevice(device))) selfDevices.add(device)
    if (selfDevices.has(device)) { stopRemoteDevice(device); return }

    attachScopeScan(device, build('ssh', device, '/').uri)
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
  attachScopeScan(null, 'file:///')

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
      scope.retryTimer = null
      scope.scanTimer = null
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
