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
 * 不扫描 sessions/ 历史目录，历史会话回看归 review-web。
 * 表一变就通知订阅者（`onChange`），集合流据此推增量。
 */

export type SessionState =
  | 'discovered'
  | 'loading'
  | 'ready'
  | 'running'
  | 'failed'
  | 'evicted'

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
  /** 本进程运行时此刻在做什么；心跳进程给不出，恒为空。 */
  activity?: RuntimeActivity
}

/** 运行中的进展：给侧栏与状态栏显示「正在执行工具 / 重试中 / 压缩中」。 */
export interface RuntimeActivity {
  /** 正在执行的工具名；没有工具在跑则省略。 */
  tool?: string
  /** 工具参数摘要（首个类路径/命令参数）；提不出来省略。 */
  toolDetail?: string | null
  /** 工具开始执行的时刻（epoch 毫秒）：本地运行时用事件时刻，心跳进程自己取。 */
  toolStartedAt?: number
  /** 自动重试中：第几次、最多几次。 */
  retry?: { attempt: number; maxAttempts: number }
  /** 正在压缩上下文。 */
  compacting: boolean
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

export interface DiskFacts {
  size: number
  mtime: number
  format: 'pi'
  firstMessage: string
  createdAt: number
  updatedAt: number
  projectKey: string
  projectName: string
  projectDir: string
}

export interface TaskExecution {
  timeoutMs: number
  outcome: 'running' | 'ok' | 'error' | 'cancelled'
  outputLength: number
  lastText: string
}

export interface PiSessionCapabilities {
  canLoad: boolean
  canTurn: boolean
  canEvict: boolean
  canDelete: boolean
  canContinue: boolean
  /**
   * 同机另一个 pi 进程正开着这条会话。续接照样可以，只是不能续写同一个文件
   * （两个进程各自追加会互相覆盖），续接接口会分叉成新会话。
   */
  occupied: boolean
  reason?: string
}

export interface PiSession {
  id: string
  identitySource: 'minted' | 'header'
  origin: SessionOrigin
  kind: SessionKind
  parentFile: string | null
  persistence: 'memory' | 'file'
  filePath: string | null
  cwd: string
  title: string | null
  firstMessage: string | null
  latestMessage: string | null
  telemetry: SessionTelemetry
  disk: DiskFacts | null
  state: SessionState
  stateSince: number
  error: { message: string; phase: 'assemble' | 'turn' } | null
  runtimes: RuntimeFact[]
  model: { provider: string; modelId: string; thinkingLevel: string } | null
  queue: number
  interactions: number
  execution: TaskExecution | null
  profileRevision: number
  /**
   * `web`：从 pi-web 界面发起；`null`：未知（CLI 起头，或来源清单里没有这条）。
   * 事实归 `origins.ts` 的清单，实体只做投影，不单独持久化。
   */
  originated: 'web' | null
  /** 实体被注册表记录的时刻，用于稳定排序与外部根回收。 */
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
  /** 分叉链：会话头里的 `parentSession`，只在实体首次创建或缺失时补写；不传表示非分叉。 */
  parentFile?: string | null
  /** 目标状态：只声明运行时能直接到达的那几种，其余（loading / evicted）走 transition 与 detachRuntime。 */
  toState: 'ready' | 'running' | 'failed'
  model?: { provider: string; modelId: string; thinkingLevel: string } | null
  queue?: number
  interactions?: number
  error?: { message: string; phase: 'assemble' | 'turn' } | null
  profileRevision?: number
  execution?: TaskExecution | null
  instanceId: string
  /** 本进程运行时此刻在做什么；不传表示「没有进展可报」。 */
  activity?: RuntimeActivity
}

/**
 * 合法迁移表：状态只能沿这张表走，装配（loading）与释放（evicted）各有自己的入口。
 *
 * `failed` 可以直接回到 `running`：上一轮失败的对话运行时还活着，重试不必重新装配；
 * 需要重新装配时走 `failed → loading`。
 */
const TRANSITIONS: Record<SessionState, SessionState[]> = {
  discovered: ['loading'],
  loading: ['ready', 'failed'],
  ready: ['running', 'failed', 'evicted'],
  running: ['ready', 'failed', 'evicted'],
  failed: ['loading', 'running', 'evicted'],
  evicted: ['loading'],
}

const LOCAL_HOST = hostname()

const entities = new Map<string, PiSession>()
let revision = 0

/**
 * 变化通知：全局版本号加一个脏集合。
 *
 * 只给版本号，读者就得整表比对；只给 id，`noteHeartbeatSync` 这种不属于任何实体的
 * 变化又没法表达。所以两者都留：`bump(id)` 登记受影响的会话，`bump()` 表示「有变化
 * 但说不出是谁」。订阅者在 `flushChanges` 里按实体是否还在表里分成 upserted 与 removed，
 * 调用方不用区分删除与更新。
 */
export interface RegistryChange {
  upserted: string[]
  removed: string[]
  /** 有不属于单条实体的变化，例如心跳插件是否装上。 */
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

/** 订阅表的变化，返回取消函数。监听器里抛出的异常不影响其它监听器。 */
export function onChange(listener: RegistryListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 写入口离开前调一次：把这一轮登记的变化合并成一帧通知，没有变化就不发。 */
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

/**
 * 一个扫描目录的归属：正好是某个已登记 home 的 sessions/ 就归该 home，
 * 否则是外部目录。归属必须与 createChat 写入的一致，否则运行时登记的
 * home 实体在按目录访问的列表里永远缺席。
 */
export function originOfRoot(rootPath: string): SessionOrigin {
  const owner = homes.list().find((entry) => entry.valid && join(entry.path, 'sessions') === rootPath)
  return owner ? homeOrigin(owner.path) : externalOrigin(rootPath)
}

function sameOrigin(a: SessionOrigin, b: SessionOrigin): boolean {
  return scopeKeyOf(a) === scopeKeyOf(b)
}

/** 心跳的 `provider/model` 转成实体上的模型事实；拆不开或不完整的引用不记。 */
function modelOf(ref: string | null): PiSession['model'] {
  if (!ref) return null
  const slash = ref.indexOf('/')
  if (slash <= 0 || slash === ref.length - 1) return null
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1), thinkingLevel: '' }
}

/** 一条会话的归属：按会话文件落在哪个已登记 home 的 sessions/ 下判定。 */
export function originOfSessionFile(filePath: string): SessionOrigin {
  const owner = homes.list().find((entry) => entry.valid && filePath.startsWith(`${join(entry.path, 'sessions')}/`))
  return owner ? homeOrigin(owner.path) : externalOrigin('')
}

/** 状态字段的唯一写入口：只有这里能改 `state`，每次变化同步 `stateSince`。 */
function setState(entity: PiSession, to: SessionState): void {
  if (entity.state === to) return
  entity.state = to
  entity.stateSince = Date.now()
  bump(entity.id)
}

/**
 * 状态迁移的唯一入口：按 `TRANSITIONS` 校验，非法迁移报冲突（路由层转 409）。
 *
 * 同状态重复迁移是幂等的 no-op：心跳与事件回调会反复同步同一个目标状态。
 * 实体不存在时返回 null，调用方按「还没登记」处理，不在这里凭空建实体。
 */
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

/** 默认遥测状态：还没拿到具体指标时按等待用户输入或等待 LLM 兜底。 */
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
    // 没显式给 phase 时，若主状态已切到 running 而旧 phase 还停在 idle wait_user，同步推到 wait_llm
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

/** 运行时字段的唯一写者：对话、任务都从这里同步。状态则统一走 `transition`。 */
export function syncRuntime(snapshot: RuntimeSnapshot): PiSession {
  const origin = homeOrigin(snapshot.homePath)
  let entity = entities.get(snapshot.sessionId)
  const now = Date.now()
  if (!entity) {
    const baseTelemetry = defaultTelemetry(now, snapshot.toState === 'running')
    // 新实体直接落成运行时给的目标状态：它没有前一个状态可迁移。
    entity = {
      id: snapshot.sessionId,
      identitySource: 'minted',
      origin,
      kind: snapshot.kind,
      parentFile: snapshot.parentFile ?? null,
      persistence: snapshot.filePath ? 'file' : 'memory',
      filePath: snapshot.filePath,
      cwd: snapshot.cwd,
      title: snapshot.title ?? null,
      firstMessage: snapshot.firstMessage ?? null,
      latestMessage: snapshot.latestMessage ?? snapshot.firstMessage ?? null,
      telemetry: mergeTelemetry(baseTelemetry, snapshot.telemetry, snapshot.toState === 'running'),
      disk: null,
      state: snapshot.toState,
      stateSince: now,
      error: snapshot.error ?? null,
      runtimes: [],
      model: snapshot.model ?? null,
      queue: snapshot.queue ?? 0,
      interactions: snapshot.interactions ?? 0,
      execution: snapshot.execution ?? null,
      profileRevision: snapshot.profileRevision ?? 0,
      originated: isWebOriginated(snapshot.sessionId) ? 'web' : null,
      seenAt: now,
    }
    entities.set(entity.id, entity)
    bump(entity.id)
  } else {
    const stateChanged = entity.state !== snapshot.toState
    const nextTelemetry = mergeTelemetry(
      entity.telemetry,
      snapshot.telemetry,
      snapshot.toState === 'running',
    )
    const nextLatest = snapshot.latestMessage ?? entity.latestMessage ?? snapshot.firstMessage ?? entity.firstMessage
    const telemetryChanged = JSON.stringify(entity.telemetry) !== JSON.stringify(nextTelemetry)
    const changed =
      stateChanged
      || entity.error?.message !== snapshot.error?.message
      || entity.queue !== (snapshot.queue ?? 0)
      || entity.filePath !== snapshot.filePath
      || (snapshot.title != null && snapshot.title !== entity.title)
      || (snapshot.firstMessage != null && snapshot.firstMessage !== entity.firstMessage)
      || nextLatest !== entity.latestMessage
      || telemetryChanged
      || JSON.stringify(entity.runtimes.find((item) => item.instanceId === snapshot.instanceId)?.activity ?? null)
        !== JSON.stringify(snapshot.activity ?? null)
    entity.error = snapshot.error ?? null
    entity.filePath = snapshot.filePath ?? entity.filePath
    entity.persistence = entity.filePath ? 'file' : 'memory'
    entity.cwd = snapshot.cwd || entity.cwd
    entity.title = snapshot.title ?? entity.title
    entity.firstMessage = snapshot.firstMessage ?? entity.firstMessage
    entity.latestMessage = nextLatest
    entity.telemetry = nextTelemetry
    entity.model = snapshot.model ?? entity.model
    // 分叉链与 cwd 同口径：缺失时补上，已有时不覆盖（文件头事实不变）。
    if (!entity.parentFile && snapshot.parentFile) entity.parentFile = snapshot.parentFile
    entity.queue = snapshot.queue ?? 0
    entity.interactions = snapshot.interactions ?? 0
    entity.execution = snapshot.execution ?? null
    entity.profileRevision = snapshot.profileRevision ?? entity.profileRevision
    // 只有实质变化才刷 seenAt：心跳每几秒一次，每次都刷会让所有活跃会话的
    // modified 相同，列表排序退化成注册顺序，刚发消息的新会话排不到前面。
    if (changed) {
      entity.seenAt = Date.now()
      bump(entity.id)
    }
    // 状态走唯一入口：非法迁移直接抛冲突，不会静默把实体写成别的样子。
    transition(entity.id, snapshot.toState, { instanceId: snapshot.instanceId })
  }

  // 本进程的工具开始时刻就是事件时刻，已经是 epoch；跨进程只对齐一次时钟，避免逐帧加偏移。
  const activity = snapshot.activity
    ? snapshot.activity.toolStartedAt != null && snapshot.activity.toolStartedAt > now
      ? { ...snapshot.activity, toolStartedAt: now }
      : snapshot.activity
    : undefined
  const fact: RuntimeFact = {
    instanceId: snapshot.instanceId,
    origin: 'local',
    host: '',
    pid: process.pid,
    status: snapshot.toState === 'running' ? 'running' : 'idle',
    updatedAt: now,
    ...(activity ? { activity } : {}),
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
  entity.queue = 0
  entity.interactions = 0
  bump(sessionId)
  flushChanges()
}

/**
 * 其它进程正在用的会话：心跳里有路径、目录、名称、模型与归属 home。
 */
export interface ProcessSessionHint {
  homePath?: string | null
  sessionFile: string | null
  cwd: string
  name?: string | null
  firstMessage?: string | null
  latestMessage?: string | null
  /** 心跳里的模型引用 `provider/model`，只给侧栏显示用。 */
  model?: string | null
  startedAt?: number | null
  updatedAt?: number | null
  /** 心跳里的分叉链：subagent 子会话指向父会话文件；主会话为 null。 */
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

/**
 * 跨进程心跳：只替换 `origin: 'process'` 的那批运行态。
 *
 * 心跳每 15 秒续写一次 `updatedAt`，那不是语义变化：比较时把它去掉，否则每个活着的
 * 外部会话每个节拍都会推一帧，集合流被心跳刷屏。
 * 心跳消失且没有本地运行时时，从注册表摘掉该实体。
 */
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
        entity.persistence = entity.filePath ? 'file' : 'memory'
        if (hint.updatedAt) entity.seenAt = hint.updatedAt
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
      identitySource: 'header',
      origin: originForHeartbeat(hint),
      kind: 'cli',
      parentFile: hint?.parentSessionFile ?? null,
      persistence: filePath ? 'file' : 'memory',
      filePath,
      cwd: hint?.cwd ?? '',
      title: hint?.name ?? null,
      firstMessage: hint?.firstMessage ?? null,
      latestMessage: hint?.latestMessage ?? hint?.firstMessage ?? null,
      telemetry: telemetryFromHint(hint, null, isRunning),
      disk: null,
      state: 'discovered',
      stateSince: Date.now(),
      error: null,
      runtimes: list,
      model: modelOf(hint?.model),
      queue: 0,
      interactions: 0,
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

/** 运行态事实的语义比较：`updatedAt` 只是心跳时刻，不算。 */
function sameFacts(a: RuntimeFact[], b: RuntimeFact[]): boolean {
  const strip = (list: RuntimeFact[]) =>
    list.map(({ updatedAt: _at, ...rest }) => rest).sort((x, y) => x.instanceId.localeCompare(y.instanceId))
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b))
}

export function getEntity(sessionId: string): PiSession | null {
  return entities.get(sessionId) ?? null
}

/**
 * 记下「这条会话由界面发起」。
 *
 * 运行时域不直接碰来源清单：写方向也只有这一个口子，与读方向的 `originated`
 * 字段对称。实体还没登记（刚装配、还没第一次 syncRuntime）时只落清单，下一次
 * syncRuntime 建实体时自然读到。
 */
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

/**
 * 心跳汇总的旁路事实：心跳插件是否装在任一 home。
 *
 * 由 runtime 的心跳合流写、会话清单读：会话域不 import runtime，也不自己扫 extensions/。
 */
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
      if (entity.state === 'discovered' || entity.state === 'evicted') continue
    } else if (filter.state && entity.state !== filter.state) continue
    if (query) {
      const haystack = [entity.id, entity.title ?? '', entity.firstMessage ?? '', entity.cwd, entity.disk?.firstMessage ?? '']
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(query)) continue
    }
    out.push(entity)
  }
  return out.sort((a, b) => modifiedOf(b) - modifiedOf(a) || a.id.localeCompare(b.id))
}

/**
 * 活动时间：有磁盘事实就用文件修改时间，还没落盘的新会话才用注册时刻。
 * seenAt 每次扫描、每次实质变化都会刷，拿它参与排序会让整份列表在同一毫秒
 * 上并列，退化成注册顺序。
 */
export function modifiedOf(entity: PiSession): number {
  return entity.disk?.updatedAt ?? entity.seenAt
}

/**
 * 同机另一个进程正在用这条会话。SDK 没有文件锁，本进程不能续写同一个文件，
 * 要用就分叉。跨机心跳不算：那边的进程写的是它自己机器上的副本。
 *
 * 本进程自己的心跳也不算：pi-web 装配的会话同样加载了心跳扩展，会话上同时
 * 挂着 local 与 process 两条事实是常态。释放运行时后心跳文件要等下一轮合流
 * （最长 12 秒）才消失，SDK 崩溃的残留更是要等到服务进程退出；按 pid 排除
 * 自己，这两段窗口内续接都不会误判占用而多分叉一份会话文件。
 */
export function foreignRuntimeOf(entity: PiSession): RuntimeFact | null {
  return (
    entity.runtimes.find(
      (item) => item.origin === 'process' && item.host === LOCAL_HOST && item.pid !== process.pid,
    ) ?? null
  )
}

/** 能力由状态与身份派生，不单独存字段。 */
export function capabilitiesOf(entity: PiSession): PiSessionCapabilities {
  const local = entity.runtimes.some((item) => item.origin === 'local')
  const occupied = foreignRuntimeOf(entity) !== null
  const base: PiSessionCapabilities = {
    canLoad: entity.state === 'discovered' || entity.state === 'evicted' || entity.state === 'failed',
    canTurn: entity.state === 'ready' || entity.state === 'running',
    canEvict: local,
    canDelete: entity.state !== 'running' && entity.state !== 'loading',
    canContinue: true,
    occupied,
  }
  if (entity.origin.kind === 'external' && entity.kind === 'cli') {
    // 外部目录的会话要用某个 home 的 profile 才能运行，由调用方显式指定。
    return { ...base, canTurn: false, canContinue: base.canLoad }
  }
  return base
}

/** 对外投影：大字段（disk 的原始行）在这里补上派生值。 */
export function project(entity: PiSession): PiSession & { capabilities: PiSessionCapabilities } {
  return { ...entity, capabilities: capabilitiesOf(entity) }
}

/**
 * 集合流与列表接口的瘦投影：只带前端 `toRow` 读的字段。
 *
 * `project` 展开整个实体，含 `queue`、`interactions`、`execution`、`profileRevision`、
 * `stateSince`、`identitySource`、`persistence`、`error`、`origin`、`seenAt`，这些在侧栏
 * 一个都不显示，却每次快照都推一遍：1164 条 1.38MB。单实体接口继续用 `project`，
 * 对话页要读 `error`、`queue`、`origin`。
 */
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
  | 'disk'
  | 'state'
  | 'runtimes'
  | 'model'
  | 'originated'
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
    disk,
    state,
    runtimes,
    model,
    originated,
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
    disk,
    state,
    runtimes,
    model,
    originated,
    capabilities: capabilitiesOf(entity),
  }
}
