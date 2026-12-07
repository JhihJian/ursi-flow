import { homedir } from 'node:os'
import { basename as pathBasename, resolve } from 'node:path'
import { basename, build, parse } from '@ursi/location'
import {
  killTmuxSession,
  scanTmuxSessionsStrict,
  type TmuxSessionRecord,
} from '@ursi/tmux-session'
import { PaneError } from './config.ts'
import { defaultPaneConfigRegistry, type PaneConfigRegistry } from './config-registry.ts'
import { getResourceEngine, isSelfDevice, listRegisteredDevices } from './remote.ts'

export const SCAN_INTERVAL_MS = 2_000

export interface PaneSessionEntity {
  id: string
  configId: string
  prefix: string
  locationUri: string
  cwd: string
  projectName: string
  cmd: string
  status: 'running' | 'idle'
  title: string
  tmuxSession: string
  tmuxPane: string
  panePid: number
}

export interface PaneChangeEvent {
  revision: number
  upserted: PaneSessionEntity[]
  removed: string[]
}

export interface RemoteDeviceStat {
  device: string
  connected: boolean
  lastSnapshotAt: number | null
  lastError: string | null
}

type ChangeListener = (change: PaneChangeEvent) => void

export function resolvePaneLocation(rawCwd?: string | null, fallbackCwd = process.cwd()): {
  kind: 'local' | 'ssh'
  device: string | null
  cwd: string
  locationUri: string
  projectName: string
} {
  const input = (rawCwd ?? '').trim()
  if (input.startsWith('ssh://')) {
    let loc
    try {
      loc = parse(input, { home: homedir() })
    } catch (err) {
      throw new PaneError(`无效的远程位置 URI：${err instanceof Error ? err.message : String(err)}`, 400, 'invalid_cwd')
    }
    if (loc.scheme !== 'ssh' || !loc.device) {
      throw new PaneError(`ssh:// 位置缺少设备名：${input}`, 400, 'invalid_cwd')
    }
    return {
      kind: 'ssh',
      device: loc.device,
      cwd: loc.path,
      locationUri: loc.uri,
      projectName: basename(loc) || pathBasename(loc.path) || loc.device,
    }
  }

  let loc
  if (!input) {
    loc = build('file', resolve(fallbackCwd))
  } else {
    try {
      loc = parse(input, { home: homedir() })
      if (loc.scheme !== 'file') throw new PaneError('仅支持 file:// 或 ssh:// 位置', 400, 'invalid_cwd')
    } catch (err) {
      if (err instanceof PaneError) throw err
      loc = build('file', resolve(input.replace(/^file:\/\//, '')))
    }
  }
  return {
    kind: 'local',
    device: null,
    cwd: loc.path,
    locationUri: loc.uri,
    projectName: basename(loc) || pathBasename(loc.path) || 'workspace',
  }
}

interface ScopeRuntime {
  device: string | null
  keys: Set<string>
  scanTimer: NodeJS.Timeout | null
  retryTimer: NodeJS.Timeout | null
  scanPromise: Promise<void> | null
  connecting: boolean
  consecutiveFailures: number
  stats: RemoteDeviceStat | null
}

const EPOCH = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
let revision = 1
const scopes = new Map<string, ScopeRuntime>()
const activeEntities = new Map<string, PaneSessionEntity>()
const listeners = new Set<ChangeListener>()
const selfDevices = new Set<string>()

const scopeKeyOf = (device: string | null) => device ?? '__local__'
export const entityKeyOf = (configId: string, id: string) => `${configId}:${id}`

function ensureScope(device: string | null): ScopeRuntime {
  const key = scopeKeyOf(device)
  let scope = scopes.get(key)
  if (!scope) {
    scope = {
      device,
      keys: new Set(),
      scanTimer: null,
      retryTimer: null,
      scanPromise: null,
      connecting: false,
      consecutiveFailures: 0,
      stats: device ? { device, connected: false, lastSnapshotAt: null, lastError: null } : null,
    }
    scopes.set(key, scope)
  }
  return scope
}

function notify(upserted: PaneSessionEntity[], removed: string[]): void {
  if (upserted.length === 0 && removed.length === 0) return
  revision += 1
  for (const listener of listeners) listener({ revision, upserted, removed })
}

function sameEntity(a: PaneSessionEntity | undefined, b: PaneSessionEntity): boolean {
  if (!a) return false
  return (
    a.configId === b.configId &&
    a.locationUri === b.locationUri &&
    a.cmd === b.cmd &&
    a.status === b.status &&
    a.title === b.title &&
    a.tmuxPane === b.tmuxPane &&
    a.panePid === b.panePid
  )
}

export function onPaneCollectionChange(listener: ChangeListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getPaneCursor(): { epoch: string; revision: number } {
  return { epoch: EPOCH, revision }
}

export function listPaneSessions(): PaneSessionEntity[] {
  return [...activeEntities.values()].sort((a, b) => a.locationUri.localeCompare(b.locationUri) || a.id.localeCompare(b.id))
}

export function getPaneSession(id: string): PaneSessionEntity | null {
  for (const entity of activeEntities.values()) {
    if (entity.id === id) return entity
  }
  return null
}

export function getRemoteStats(): RemoteDeviceStat[] {
  return [...scopes.values()].flatMap((s) => (s.stats ? [{ ...s.stats }] : []))
}

export function applyScopeTmuxRecords(
  device: string | null,
  recordsByConfig: Array<{ configId: string; prefix: string; label: string; records: Map<string, TmuxSessionRecord> }>,
): void {
  const scope = ensureScope(device)
  const nextKeys = new Set<string>()
  const upserted: PaneSessionEntity[] = []
  const removed: string[] = []

  for (const group of recordsByConfig) {
    for (const rec of group.records.values()) {
      const key = entityKeyOf(group.configId, rec.sessionId)
      nextKeys.add(key)
      const loc = resolvePaneLocation(rec.locationUri || rec.cwd)
      const entity: PaneSessionEntity = {
        id: rec.sessionId,
        configId: group.configId,
        prefix: group.prefix,
        locationUri: loc.locationUri,
        cwd: loc.kind === 'local' ? loc.cwd : loc.locationUri,
        projectName: loc.projectName,
        cmd: rec.cmd || group.prefix,
        status: rec.status ?? 'idle',
        title: rec.title || `${group.label} #${rec.sessionId.slice(0, 8)}`,
        tmuxSession: rec.tmuxSession,
        tmuxPane: rec.tmuxPane,
        panePid: rec.panePid,
      }
      if (!sameEntity(activeEntities.get(key), entity)) {
        activeEntities.set(key, entity)
        upserted.push(entity)
      }
    }
  }

  for (const oldKey of scope.keys) {
    if (nextKeys.has(oldKey)) continue
    const prev = activeEntities.get(oldKey)
    if (prev) {
      activeEntities.delete(oldKey)
      removed.push(prev.id)
    }
  }
  scope.keys = nextKeys
  notify(upserted, removed)
}

export function classifyTmuxRecords(
  records: Map<string, TmuxSessionRecord>,
  registry: PaneConfigRegistry = defaultPaneConfigRegistry,
) {
  const configs = registry.list()
  const fallback = registry.get('shell') ?? configs[0]
  const grouped = new Map<string, { configId: string; prefix: string; label: string; records: Map<string, TmuxSessionRecord> }>()

  for (const cfg of configs) {
    grouped.set(cfg.id, { configId: cfg.id, prefix: cfg.prefix, label: cfg.label, records: new Map() })
  }

  for (const rec of records.values()) {
    const matched = configs.find((c) => rec.tmuxSession.startsWith(`${c.prefix}-`)) ?? fallback
    if (!matched) continue
    grouped.get(matched.id)!.records.set(rec.sessionId, rec)
  }

  return [...grouped.values()]
}

export async function scanScopeOnce(
  device: string | null,
  homeUri: string,
  registry: PaneConfigRegistry = defaultPaneConfigRegistry,
): Promise<void> {
  const scope = ensureScope(device)
  if (scope.scanPromise) return scope.scanPromise
  scope.scanPromise = (async () => {
    try {
      const engine = getResourceEngine()
      const allRecords = await scanTmuxSessionsStrict(engine, '*', homeUri)
      const groups = classifyTmuxRecords(allRecords, registry)
      if (scope.stats) {
        scope.stats.connected = true
        scope.stats.lastSnapshotAt = Date.now()
        scope.stats.lastError = null
        scope.consecutiveFailures = 0
      }
      applyScopeTmuxRecords(device, groups)
    } catch (err) {
      if (scope.stats) {
        scope.stats.connected = false
        scope.stats.lastError = err instanceof Error ? err.message : String(err)
        scope.consecutiveFailures += 1
      }
    } finally {
      scope.scanPromise = null
    }
  })()
  return scope.scanPromise
}

export async function killPaneSession(
  id: string,
  configIdHint?: string | null,
  locationUriHint?: string | null,
  registry: PaneConfigRegistry = defaultPaneConfigRegistry,
): Promise<boolean> {
  const existing = getPaneSession(id)
  const configId = configIdHint || existing?.configId || 'shell'
  const cfg = registry.get(configId)
  if (!cfg) throw new PaneError(`未知的 Pane Config：${configId}`, 404, 'unknown_pane_config')
  const targetUri = locationUriHint || existing?.locationUri || `file://${homedir()}`
  const killed = await killTmuxSession(getResourceEngine(), cfg.prefix, id, targetUri, existing?.tmuxSession)
  if (existing) {
    const key = entityKeyOf(existing.configId, existing.id)
    activeEntities.delete(key)
    for (const s of scopes.values()) s.keys.delete(key)
    notify([], [existing.id])
  }
  return killed
}

export function stopRemoteDevice(device: string): void {
  const scope = scopes.get(device)
  if (scope?.scanTimer) clearInterval(scope.scanTimer)
  if (scope?.retryTimer) clearTimeout(scope.retryTimer)
  const removed: string[] = []
  if (scope) {
    for (const key of scope.keys) {
      const prev = activeEntities.get(key)
      if (prev) {
        activeEntities.delete(key)
        removed.push(prev.id)
      }
    }
    scope.keys.clear()
    scope.scanTimer = null
    scope.retryTimer = null
  }
  if (!selfDevices.has(device)) scopes.delete(device)
  notify([], removed)
}

function attachScopeScan(device: string | null, homeUri: string): void {
  const scope = ensureScope(device)
  void scanScopeOnce(device, homeUri)
  if (scope.scanTimer) clearInterval(scope.scanTimer)
  scope.scanTimer = setInterval(() => void scanScopeOnce(device, homeUri), SCAN_INTERVAL_MS)
  scope.scanTimer.unref?.()
}

export async function syncRemoteDevice(device: string): Promise<void> {
  const scope = ensureScope(device)
  if (scope.scanTimer || scope.retryTimer || scope.connecting) return
  scope.connecting = true
  try {
    if (!selfDevices.has(device) && (await isSelfDevice(device))) selfDevices.add(device)
    if (selfDevices.has(device)) {
      stopRemoteDevice(device)
      return
    }
    attachScopeScan(device, build('ssh', device, '/').uri)
  } catch (err) {
    const backoffMs = Math.min(60_000, 4_000 * 2 ** Math.max(0, scope.consecutiveFailures))
    if (scope.stats) {
      scope.stats.connected = false
      scope.stats.lastError = err instanceof Error ? err.message : String(err)
      scope.consecutiveFailures += 1
    }
    scope.retryTimer = setTimeout(() => {
      scope.retryTimer = null
      void syncRemoteDevice(device)
    }, backoffMs)
    scope.retryTimer.unref?.()
  } finally {
    scope.connecting = false
  }
}

export async function syncAllRemoteDevices(): Promise<void> {
  const live = new Set(await listRegisteredDevices())
  for (const [key, scope] of scopes.entries()) {
    if (scope.device && !live.has(scope.device)) stopRemoteDevice(key)
  }
  await Promise.all([...live].map((dev) => syncRemoteDevice(dev)))
}

export function startPaneHubSync(intervalMs = 60_000): () => void {
  attachScopeScan(null, 'file:///')
  void syncAllRemoteDevices()
  const discoveryTimer = setInterval(() => void syncAllRemoteDevices(), Math.max(30_000, intervalMs))
  discoveryTimer.unref?.()
  return () => {
    clearInterval(discoveryTimer)
    for (const scope of scopes.values()) {
      if (scope.retryTimer) clearTimeout(scope.retryTimer)
      if (scope.scanTimer) clearInterval(scope.scanTimer)
      scope.retryTimer = null
      scope.scanTimer = null
    }
  }
}
