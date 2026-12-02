import { hostname } from 'node:os'
import { join } from 'node:path'
import { homeIdOf } from '../config/homes.ts'
import { homes } from '../config/registry.ts'
import { EPOCH } from '../config.ts'
import { ConflictError } from '../shared/rw.ts'
import { isWebOriginated, markWebOriginated as recordWebOrigin } from './origins.ts'

/**
 * 会话实体注册表：Pi Web 单一真源（纯活会话：本进程运行时 + 跨进程心跳）。
 *
 * 表一变就通知订阅者（`onChange`），集合流据此推增量。
 */

export type SessionState =
  | 'discovered'
  | 'loading'
  | 'ready'
  | 'running'
  | 'failed'

export type SessionKind = 'chat' | 'task' | 'cli' | 'subagent'

export type SessionOrigin =
  | { kind: 'home'; homeId: string; homePath: string }
  | { kind: 'external'; rootPath: string }

export interface RuntimeFact {
  instanceId: string
  origin: 'local' | 'process'
  host: string
  pid: number
  status: 'idle' | 'running'
  updatedAt: number
}

export type SessionPhase =
  | {
      category: 'output'
      substate: 'thinking' | 'talking' | 'tool_calling'
      since: number
      toolName?: string | null
      metrics: {
        inputTokens: number
        outputTps: number | null
        streamingOutputTokens: number
      }
    }
  | {
      category: 'wait'
      substate: 'wait_tool' | 'wait_user' | 'wait_llm'
      since: number
      toolName?: string | null
      toolDetail?: string | null
      interactionKind?: 'idle' | 'confirm' | 'select' | 'input' | 'editor' | 'custom'
    }

export interface SessionTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  contextTokens: number | null
}

export interface SessionTelemetry {
  startedAt: number
  completedTurns: number
  tokens: SessionTokens
  phase: SessionPhase
  tmuxPane: string | null
}

export interface TaskExecution {
  timeoutMs: number
  outcome: 'running' | 'ok' | 'error' | 'cancelled'
  outputLength: number
  lastText: string
}

export interface PiSessionCapabilities {
  /** 同机另一个 pi 进程正开着这条会话。 */
  occupied: boolean
}

export interface PiSession {
  id: string
  origin: SessionOrigin
  kind: SessionKind
  parentFile: string | null
  filePath: string | null
  cwd: string
  title: string | null
  firstMessage: string | null
  latestMessage: string | null
  telemetry: SessionTelemetry
  state: SessionState
  stateSince: number
  error: { message: string; phase: 'assemble' | 'turn' } | null
  runtimes: RuntimeFact[]
  model: { provider: string; modelId: string; thinkingLevel: string } | null
  execution: TaskExecution | null
  profileRevision: number
  /** `web`：从 pi-web 界面发起；`null`：未知（CLI 起头，或来源清单里没有这条）。 */
  originated: 'web' | null
  /** 实体最近实质变化的时刻，用于稳定排序。 */
  seenAt: number
}

export interface RuntimeSnapshot {
  sessionId: string
  kind: SessionKind
  homePath: string
  filePath: string | null
  cwd: string
  title?: string | null
  firstMessage?: string | null
  latestMessage?: string | null
  telemetry?: Partial<SessionTelemetry>
  parentFile?: string | null
  toState: 'ready' | 'running' | 'failed'
  model?: { provider: string; modelId: string; thinkingLevel: string } | null
  error?: { message: string; phase: 'assemble' | 'turn' } | null
  profileRevision?: number
  execution?: TaskExecution | null
  instanceId: string
}

const TRANSITIONS: Record<SessionState, SessionState[]> = {
  discovered: ['loading'],
  loading: ['ready', 'failed'],
  ready: ['running', 'failed'],
  running: ['ready', 'failed'],
  failed: ['loading', 'running'],
}

const LOCAL_HOST = hostname()

const entities = new Map<string, PiSession>()
let revision = 0

export interface RegistryChange {
  upserted: string[]
  removed: string[]
  meta: boolean
  revision: number
}

export type RegistryListener = (change: RegistryChange) => void

const dirty = new Set<string>()
let metaDirty = false
const listeners = new Set<RegistryListener>()

function bump(id?: string): void {
  revision += 1
  if (id === undefined) metaDirty = true
  else dirty.add(id)
}

export function onChange(listener: RegistryListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function flushChanges(): void {
  if (dirty.size === 0 && !metaDirty) return
  const change: RegistryChange = { upserted: [], removed: [], meta: metaDirty, revision }
  for (const id of dirty) (entities.has(id) ? change.upserted : change.removed).push(id)
  dirty.clear()
  metaDirty = false
  for (const listener of [...listeners]) {
    try {
      listener(change)
    } catch {
      /* 一个订阅者出错不该挡住其余订阅者 */
    }
  }
}

export function collectionCursor(): { epoch: string; revision: number } {
  return { epoch: EPOCH, revision }
}

export function scopeKeyOf(origin: SessionOrigin): string {
  return origin.kind === 'home' ? `home:${origin.homeId}` : `root:${origin.rootPath}`
}

export function homeOrigin(homePath: string): SessionOrigin {
  return { kind: 'home', homeId: homeIdOf(homePath), homePath }
}

export function externalOrigin(rootPath: string): SessionOrigin {
  return { kind: 'external', rootPath }
}

function sameOrigin(a: SessionOrigin, b: SessionOrigin): boolean {
  return scopeKeyOf(a) === scopeKeyOf(b)
}

function modelOf(ref: string | null | undefined): PiSession['model'] {
  if (!ref) return null
  const slash = ref.indexOf('/')
  if (slash <= 0 || slash === ref.length - 1) return null
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1), thinkingLevel: '' }
}

export function originOfSessionFile(filePath: string): SessionOrigin {
  const owner = homes.list().find((entry) => entry.valid && filePath.startsWith(`${join(entry.path, 'sessions')}/`))
  return owner ? homeOrigin(owner.path) : externalOrigin('')
}

function setState(entity: PiSession, to: SessionState): void {
  if (entity.state === to) return
  entity.state = to
  entity.stateSince = Date.now()
  bump(entity.id)
}

export function transition(
  sessionId: string,
  to: SessionState,
  opts?: { error?: { message: string; phase: 'assemble' | 'turn' } | null; instanceId?: string },
): PiSession | null {
  const entity = entities.get(sessionId)
  if (!entity) return null
  if (entity.state !== to && !TRANSITIONS[entity.state].includes(to)) {
    const actor = opts?.instanceId ? `（实例 ${opts.instanceId}）` : ''
    throw new ConflictError(`会话 ${sessionId} 不能从 ${entity.state} 迁移到 ${to}${actor}`)
  }
  setState(entity, to)
  if (opts && 'error' in opts) entity.error = opts.error ?? null
  flushChanges()
  return entity
}

export function defaultTelemetry(startedAt = Date.now(), isRunning = false): SessionTelemetry {
  return {
    startedAt,
    completedTurns: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, contextTokens: null },
    phase: isRunning
      ? { category: 'wait', substate: 'wait_llm', since: startedAt }
      : { category: 'wait', substate: 'wait_user', since: startedAt, interactionKind: 'idle' },
    tmuxPane: null,
  }
}

function mergeTelemetry(
  current: SessionTelemetry,
  patch: Partial<SessionTelemetry> | undefined,
  fallbackRunning: boolean,
): SessionTelemetry {
  if (!patch) {
    if (
      fallbackRunning &&
      current.phase.category === 'wait' &&
      current.phase.substate === 'wait_user' &&
      current.phase.interactionKind === 'idle'
    ) {
      return {
        ...current,
        phase: { category: 'wait', substate: 'wait_llm', since: Date.now() },
      }
    }
    if (!fallbackRunning && current.phase.category !== 'wait') {
      return {
        ...current,
        phase: { category: 'wait', substate: 'wait_user', since: Date.now(), interactionKind: 'idle' },
      }
    }
    return current
  }
  return {
    startedAt: patch.startedAt ?? current.startedAt,
    completedTurns: patch.completedTurns ?? current.completedTurns,
    tokens: patch.tokens ?? current.tokens,
    phase: patch.phase ?? current.phase,
    tmuxPane: patch.tmuxPane !== undefined ? patch.tmuxPane : current.tmuxPane,
  }
}

export function syncRuntime(snapshot: RuntimeSnapshot): PiSession {
  const origin = homeOrigin(snapshot.homePath)
  let entity = entities.get(snapshot.sessionId)
  const now = Date.now()
  if (!entity) {
    const baseTelemetry = defaultTelemetry(now, snapshot.toState === 'running')
    entity = {
      id: snapshot.sessionId,
      origin,
      kind: snapshot.kind,
      parentFile: snapshot.parentFile ?? null,
      filePath: snapshot.filePath,
      cwd: snapshot.cwd,
      title: snapshot.title ?? null,
      firstMessage: snapshot.firstMessage ?? null,
      latestMessage: snapshot.latestMessage ?? snapshot.firstMessage ?? null,
      telemetry: mergeTelemetry(baseTelemetry, snapshot.telemetry, snapshot.toState === 'running'),
      state: snapshot.toState,
      stateSince: now,
      error: snapshot.error ?? null,
      runtimes: [],
      model: snapshot.model ?? null,
      execution: snapshot.execution ?? null,
      profileRevision: snapshot.profileRevision ?? 0,
      originated: isWebOriginated(snapshot.sessionId) ? 'web' : null,
      seenAt: now,
    }
    entities.set(entity.id, entity)
    bump(entity.id)
  } else {
    const before = {
      state: entity.state,
      filePath: entity.filePath,
      cwd: entity.cwd,
      title: entity.title,
      firstMessage: entity.firstMessage,
      latestMessage: entity.latestMessage,
      telemetry: JSON.stringify(entity.telemetry),
      parentFile: entity.parentFile,
      model: JSON.stringify(entity.model),
      error: JSON.stringify(entity.error),
      execution: JSON.stringify(entity.execution),
      profileRevision: entity.profileRevision,
    }
    entity.origin = origin
    entity.kind = snapshot.kind
    entity.cwd = snapshot.cwd
    if (snapshot.filePath) entity.filePath = snapshot.filePath
    if (snapshot.parentFile !== undefined && (entity.parentFile === null || snapshot.parentFile !== null)) {
      entity.parentFile = snapshot.parentFile
    }
    if (snapshot.title !== undefined) entity.title = snapshot.title
    if (snapshot.firstMessage !== undefined && (!entity.firstMessage || snapshot.firstMessage)) {
      entity.firstMessage = snapshot.firstMessage
    }
    if (snapshot.latestMessage !== undefined) {
      entity.latestMessage = snapshot.latestMessage ?? entity.firstMessage
    } else if (!entity.latestMessage && entity.firstMessage) {
      entity.latestMessage = entity.firstMessage
    }
    entity.telemetry = mergeTelemetry(entity.telemetry, snapshot.telemetry, snapshot.toState === 'running')
    setState(entity, snapshot.toState)
    if (snapshot.model !== undefined) entity.model = snapshot.model
    entity.error = snapshot.error !== undefined ? snapshot.error : snapshot.toState === 'failed' ? entity.error : null
    if (snapshot.profileRevision !== undefined) entity.profileRevision = snapshot.profileRevision
    if (snapshot.execution !== undefined) entity.execution = snapshot.execution
    if (
      before.state !== entity.state ||
      before.filePath !== entity.filePath ||
      before.cwd !== entity.cwd ||
      before.title !== entity.title ||
      before.firstMessage !== entity.firstMessage ||
      before.latestMessage !== entity.latestMessage ||
      before.telemetry !== JSON.stringify(entity.telemetry) ||
      before.parentFile !== entity.parentFile ||
      before.model !== JSON.stringify(entity.model) ||
      before.error !== JSON.stringify(entity.error) ||
      before.execution !== JSON.stringify(entity.execution) ||
      before.profileRevision !== entity.profileRevision
    ) {
      entity.seenAt = now
      bump(entity.id)
    }
  }
  const fact: RuntimeFact = {
    instanceId: snapshot.instanceId,
    origin: 'local',
    host: LOCAL_HOST,
    pid: process.pid,
    status: snapshot.toState === 'running' ? 'running' : 'idle',
    updatedAt: now,
  }
  const others = entity.runtimes.filter((item) => item.instanceId !== snapshot.instanceId)
  entity.runtimes = [fact, ...others]
  flushChanges()
  return entity
}

/** 运行时释放：若已没有任何运行态则摘掉实体；仍挂着其它进程心跳时回落 `discovered`。 */
export function detachRuntime(sessionId: string, instanceId: string): void {
  const entity = entities.get(sessionId)
  if (!entity) return
  entity.runtimes = entity.runtimes.filter((item) => item.instanceId !== instanceId)
  if (entity.runtimes.some((item) => item.origin === 'local')) return
  if (entity.runtimes.length === 0) {
    entities.delete(sessionId)
    bump(sessionId)
    flushChanges()
    return
  }
  setState(entity, 'discovered')
  bump(sessionId)
  flushChanges()
}

export interface ProcessSessionHint {
  homePath?: string | null
  sessionFile: string | null
  cwd: string
  name?: string | null
  firstMessage?: string | null
  latestMessage?: string | null
  model?: string | null
  startedAt?: number | null
  updatedAt?: number | null
  parentSessionFile?: string | null
  tmuxPane?: string | null
  completedTurns?: number
  tokens?: SessionTokens
  phase?: SessionPhase
}

function originForHeartbeat(hint: ProcessSessionHint | undefined): SessionOrigin {
  const filePath = hint?.sessionFile ?? null
  if (hint?.homePath) return homeOrigin(hint.homePath)
  if (filePath) return originOfSessionFile(filePath)
  return externalOrigin('')
}

function telemetryFromHint(
  hint: ProcessSessionHint | undefined,
  current: SessionTelemetry | null,
  isRunning: boolean,
): SessionTelemetry {
  const startedAt = hint?.startedAt ?? current?.startedAt ?? hint?.updatedAt ?? Date.now()
  const base = current ?? defaultTelemetry(startedAt, isRunning)
  const fallbackPhase: SessionPhase = isRunning
    ? base.phase.category === 'wait' && base.phase.substate === 'wait_user' && base.phase.interactionKind === 'idle'
      ? { category: 'wait', substate: 'wait_llm', since: hint?.updatedAt ?? Date.now() }
      : base.phase
    : base.phase.category === 'wait' && base.phase.substate === 'wait_user' && base.phase.interactionKind === 'idle'
      ? base.phase
      : { category: 'wait', substate: 'wait_user', since: hint?.updatedAt ?? Date.now(), interactionKind: 'idle' }
  return {
    startedAt,
    completedTurns: hint?.completedTurns ?? base.completedTurns,
    tokens: hint?.tokens ?? base.tokens,
    phase: hint?.phase ?? fallbackPhase,
    tmuxPane: hint?.tmuxPane !== undefined ? hint.tmuxPane : base.tmuxPane,
  }
}

export function syncProcessRuntimes(
  facts: Array<{ sessionId: string; fact: RuntimeFact; hint?: ProcessSessionHint }>,
): void {
  const bySession = new Map<string, RuntimeFact[]>()
  const hints = new Map<string, ProcessSessionHint | undefined>()
  for (const { sessionId, fact, hint } of facts) {
    const list = bySession.get(sessionId) ?? []
    list.push(fact)
    bySession.set(sessionId, list)
    if (hint && !hints.has(sessionId)) hints.set(sessionId, hint)
  }
  for (const entity of [...entities.values()]) {
    const local = entity.runtimes.filter((item) => item.origin === 'local')
    const processFacts = bySession.get(entity.id) ?? []
    const next = [...local, ...processFacts]
    if (local.length === 0 && next.length === 0) {
      entities.delete(entity.id)
      bump(entity.id)
      continue
    }
    let changed = !sameFacts(next, entity.runtimes)
    entity.runtimes = next
    const hint = hints.get(entity.id)
    if (local.length === 0 && hint) {
      const isRunning = processFacts.some((f) => f.status === 'running')
      const nextTitle = hint.name ?? entity.title
      const nextFirstMessage = hint.firstMessage ?? entity.firstMessage
      const nextLatestMessage = hint.latestMessage ?? entity.latestMessage ?? nextFirstMessage
      const nextModel = hint.model !== undefined ? modelOf(hint.model) : entity.model
      const nextCwd = hint.cwd || entity.cwd
      const nextFile = hint.sessionFile ?? entity.filePath
      const nextTelemetry = telemetryFromHint(hint, entity.telemetry, isRunning)
      if (
        nextTitle !== entity.title ||
        nextFirstMessage !== entity.firstMessage ||
        nextLatestMessage !== entity.latestMessage ||
        JSON.stringify(nextModel) !== JSON.stringify(entity.model) ||
        nextCwd !== entity.cwd ||
        nextFile !== entity.filePath ||
        JSON.stringify(nextTelemetry) !== JSON.stringify(entity.telemetry)
      ) {
        entity.title = nextTitle
        entity.firstMessage = nextFirstMessage
        entity.latestMessage = nextLatestMessage
        entity.model = nextModel
        entity.cwd = nextCwd
        entity.filePath = nextFile
        entity.telemetry = nextTelemetry
        if (hint.updatedAt) entity.seenAt = hint.updatedAt
        changed = true
      }
      if (hint.parentSessionFile !== undefined && !entity.parentFile) {
        entity.parentFile = hint.parentSessionFile
        changed = true
      }
    }
    if (changed) bump(entity.id)
  }
  for (const [sessionId, list] of bySession) {
    if (entities.has(sessionId)) continue
    const hint = hints.get(sessionId)
    const filePath = hint?.sessionFile ?? null
    const isRunning = list.some((f) => f.status === 'running')
    const entity: PiSession = {
      id: sessionId,
      origin: originForHeartbeat(hint),
      kind: 'cli',
      parentFile: hint?.parentSessionFile ?? null,
      filePath,
      cwd: hint?.cwd ?? '',
      title: hint?.name ?? null,
      firstMessage: hint?.firstMessage ?? null,
      latestMessage: hint?.latestMessage ?? hint?.firstMessage ?? null,
      telemetry: telemetryFromHint(hint, null, isRunning),
      state: 'discovered',
      stateSince: Date.now(),
      error: null,
      runtimes: list,
      model: modelOf(hint?.model),
      execution: null,
      profileRevision: 0,
      originated: isWebOriginated(sessionId) ? 'web' : null,
      seenAt: hint?.updatedAt ?? hint?.startedAt ?? Date.now(),
    }
    entities.set(sessionId, entity)
    bump(sessionId)
  }
  flushChanges()
}

function sameFacts(a: RuntimeFact[], b: RuntimeFact[]): boolean {
  const strip = (list: RuntimeFact[]) =>
    list.map(({ updatedAt: _at, ...rest }) => rest).sort((x, y) => x.instanceId.localeCompare(y.instanceId))
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b))
}

export function getEntity(sessionId: string): PiSession | null {
  return entities.get(sessionId) ?? null
}

export function markWebOriginated(sessionId: string): void {
  if (!recordWebOrigin(sessionId)) return
  const entity = entities.get(sessionId)
  if (!entity || entity.originated === 'web') return
  entity.originated = 'web'
  bump(sessionId)
}

export function removeEntity(sessionId: string): void {
  if (entities.delete(sessionId)) bump(sessionId)
  flushChanges()
}

export function entityCount(): number {
  return entities.size
}

let heartbeatPluginDetected = false

export function noteHeartbeatSync(pluginDetected: boolean): void {
  if (heartbeatPluginDetected === pluginDetected) return
  heartbeatPluginDetected = pluginDetected
  bump()
  flushChanges()
}

export function heartbeatPluginFound(): boolean {
  return heartbeatPluginDetected
}

export interface SessionFilter {
  origin?: SessionOrigin
  state?: SessionState | 'live'
  kind?: SessionKind
  parentFile?: string
  query?: string
  since?: number
}

export function listEntities(filter: SessionFilter = {}): PiSession[] {
  const query = filter.query?.trim().toLowerCase() ?? ''
  const out: PiSession[] = []
  for (const entity of entities.values()) {
    if (filter.origin && !sameOrigin(entity.origin, filter.origin)) continue
    if (filter.kind && entity.kind !== filter.kind) continue
    if (filter.parentFile && entity.parentFile !== filter.parentFile) continue
    if (filter.state === 'live') {
      if (entity.state === 'discovered') continue
    } else if (filter.state && entity.state !== filter.state) continue
    if (query) {
      const haystack = [entity.id, entity.title ?? '', entity.firstMessage ?? '', entity.cwd]
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(query)) continue
    }
    out.push(entity)
  }
  return out.sort((a, b) => b.seenAt - a.seenAt || a.id.localeCompare(b.id))
}

export function foreignRuntimeOf(entity: PiSession): RuntimeFact | null {
  return (
    entity.runtimes.find(
      (item) => item.origin === 'process' && item.host === LOCAL_HOST && item.pid !== process.pid,
    ) ?? null
  )
}

export function capabilitiesOf(entity: PiSession): PiSessionCapabilities {
  return {
    occupied: foreignRuntimeOf(entity) !== null,
  }
}

export function project(entity: PiSession): PiSession & { capabilities: PiSessionCapabilities } {
  return { ...entity, capabilities: capabilitiesOf(entity) }
}

export type SessionRowProjection = Pick<
  PiSession,
  | 'id'
  | 'kind'
  | 'filePath'
  | 'cwd'
  | 'title'
  | 'firstMessage'
  | 'latestMessage'
  | 'telemetry'
  | 'parentFile'
  | 'state'
  | 'runtimes'
  | 'model'
  | 'originated'
  | 'seenAt'
> & { capabilities: PiSessionCapabilities }

export function projectRow(entity: PiSession): SessionRowProjection {
  const {
    id,
    kind,
    filePath,
    cwd,
    title,
    firstMessage,
    latestMessage,
    telemetry,
    parentFile,
    state,
    runtimes,
    model,
    originated,
    seenAt,
  } = entity
  return {
    id,
    kind,
    filePath,
    cwd,
    title,
    firstMessage,
    latestMessage,
    telemetry,
    parentFile,
    state,
    runtimes,
    model,
    originated,
    seenAt,
    capabilities: capabilitiesOf(entity),
  }
}
