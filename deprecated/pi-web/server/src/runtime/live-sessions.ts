import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { build, parse } from '@ursi/location'
import { ResourceEngineError } from '@ursi/resource-engine'
import { detectPlugin } from '../config/builtin-plugins.ts'
import { homes } from '../config/registry.ts'
import type { SessionPhase, SessionTokens } from '@ursi/session-contract'
import { defaultTelemetry, noteHeartbeatSync, syncProcessRuntimes } from '../sessions/registry.ts'
import {
  getResourceEngine,
  isRemoteEnabled,
  listRegisteredDevices,
  resolveRemotePiHome,
} from './remote.ts'

export { detectPlugin }

/**
 * 跨进程会话运行态：读心跳扩展写在 home 里的文件。
 *
 * 约定见 extension/README.md：每个活会话一个
 * `<home>/state/running-sessions/<sessionId>.json`。本模块只读目录，不启动
 * 会话、不改文件。心跳超过 60 秒没续写视为失联；同机条目再用 pid 判一次活，
 * 进程已经退出时不必等超时。
 */

export const HEARTBEAT_STALE_MS = 60_000

const HOST = hostname()

export interface LiveSession {
  home: string
  sessionId: string
  sessionFile: string | null
  /** subagent 子会话指向父会话文件。 */
  parentSessionFile: string | null
  /** 若该会话运行在 tmux 窗格内，记录对应的 pane id（如 `%3`）。 */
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
  host: string
  pid: number
  /** 心跳来自本机时为 true，跨机条目只能按 updatedAt 判活。 */
  sameHost: boolean
}

export interface LiveSessionsListing {
  sessions: LiveSession[]
  heartbeatDir: string
  /** extensions/ 下是否检测到心跳扩展（安装提示用）。 */
  pluginDetected: boolean
  /** 心跳已超时或进程已退出的条目数。 */
  stale: number
  now: number
  warnings: string[]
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

function asString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

function asTime(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

const headTitleCache = new Map<string, { mtimeMs: number; name: string | null; firstMessage: string | null }>()
const HEAD_READ_BYTES = 64 * 1024

function normalizeHeadText(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const compact = raw.replace(/\s+/g, ' ').trim()
    return compact ? (compact.length > 120 ? `${compact.slice(0, 120).trimEnd()}…` : compact) : null
  }
  if (!Array.isArray(raw)) return null
  const parts: string[] = []
  for (const item of raw) {
    if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
      const text = (item as { text?: unknown }).text
      if (typeof text === 'string' && text.trim()) parts.push(text.trim())
    }
  }
  const compact = parts.join(' ').replace(/\s+/g, ' ').trim()
  return compact ? (compact.length > 120 ? `${compact.slice(0, 120).trimEnd()}…` : compact) : null
}

const MAX_HEAD_SUMMARY_FILE_BYTES = 512 * 1024

function fileDirTarget(contextUri: string, absFilePath: string): { dirUri: string; name: string } {
  const ctx = parse(contextUri)
  const dir = dirname(absFilePath)
  const dirUri =
    ctx.scheme === 'ssh' && ctx.device ? build('ssh', ctx.device, dir).uri : build('file', dir).uri
  return { dirUri, name: basename(absFilePath) }
}

async function statFileViaEngine(contextUri: string, absFilePath: string) {
  try {
    const { dirUri, name } = fileDirTarget(contextUri, absFilePath)
    const info = await getResourceEngine().stat(dirUri, [name])
    return info.type === 'file' ? info : null
  } catch {
    return null
  }
}

/** 旧版心跳文件未写 firstMessage 时，经 ResourceEngine 读会话文件头部少量字节兜底提取可读标题。 */
async function readHeadSummary(
  contextUri: string,
  sessionFile: string | null,
): Promise<{ name: string | null; firstMessage: string | null }> {
  if (!sessionFile) return { name: null, firstMessage: null }
  const info = await statFileViaEngine(contextUri, sessionFile)
  if (!info || info.size > MAX_HEAD_SUMMARY_FILE_BYTES) {
    return { name: null, firstMessage: null }
  }
  const mtimeMs = info.mtime
  const cached = headTitleCache.get(sessionFile)
  if (cached && cached.mtimeMs === mtimeMs) {
    return { name: cached.name, firstMessage: cached.firstMessage }
  }
  let name: string | null = null
  let firstMessage: string | null = null
  try {
    const { dirUri, name: fileName } = fileDirTarget(contextUri, sessionFile)
    const file = await getResourceEngine().read(dirUri, [fileName])
    const text = file.content.slice(0, HEAD_READ_BYTES)
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let row: Record<string, unknown>
      try {
        row = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        // 截断的末尾行忽略
        continue
      }
      if (row.type === 'session_info' && typeof row.name === 'string' && row.name.trim()) {
        name = row.name.trim()
      } else if (!firstMessage && row.type === 'message') {
        const msg = row.message as { role?: unknown; content?: unknown } | undefined
        if (msg?.role === 'user') firstMessage = normalizeHeadText(msg.content)
      } else if (!firstMessage && row.type === 'user') {
        const msg = row.message as { content?: unknown } | undefined
        firstMessage = normalizeHeadText(msg?.content ?? row.content)
      }
      if (name && firstMessage) break
    }
  } catch {
    // 读不到文件不影响心跳主逻辑
  }
  if (headTitleCache.size > 200) headTitleCache.clear()
  headTitleCache.set(sessionFile, { mtimeMs, name, firstMessage })
  return { name, firstMessage }
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function parseTokens(raw: unknown): SessionTokens {
  if (!raw || typeof raw !== 'object') {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, contextTokens: null }
  }
  const obj = raw as Record<string, unknown>
  const input = asNumber(obj.input, 0)
  const output = asNumber(obj.output, 0)
  const cacheRead = asNumber(obj.cacheRead, 0)
  const cacheWrite = asNumber(obj.cacheWrite, 0)
  const total = asNumber(obj.total, input + output + cacheRead + cacheWrite)
  const contextTokens =
    typeof obj.contextTokens === 'number' && Number.isFinite(obj.contextTokens) ? obj.contextTokens : null
  return { input, output, cacheRead, cacheWrite, total, contextTokens }
}

function parsePhase(raw: unknown, status: 'running' | 'idle', fallbackTime: number): SessionPhase {
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    const since = asTime(obj.since) ?? fallbackTime
    if (obj.category === 'output') {
      const sub = obj.substate
      const substate: 'thinking' | 'talking' | 'tool_calling' =
        sub === 'thinking' || sub === 'tool_calling' ? sub : 'talking'
      const m = (obj.metrics && typeof obj.metrics === 'object' ? obj.metrics : {}) as Record<string, unknown>
      return {
        category: 'output',
        substate,
        since,
        ...(typeof obj.toolName === 'string' && obj.toolName ? { toolName: obj.toolName } : {}),
        metrics: {
          inputTokens: asNumber(m.inputTokens, 0),
          outputTps: typeof m.outputTps === 'number' && Number.isFinite(m.outputTps) ? m.outputTps : null,
          streamingOutputTokens: asNumber(m.streamingOutputTokens, 0),
        },
      }
    }
    if (obj.category === 'wait') {
      const sub = obj.substate
      const substate: 'wait_tool' | 'wait_user' | 'wait_llm' =
        sub === 'wait_tool' || sub === 'wait_llm' ? sub : 'wait_user'
      const kind = obj.interactionKind
      const interactionKind =
        kind === 'confirm' || kind === 'select' || kind === 'input' || kind === 'editor' || kind === 'custom' || kind === 'idle'
          ? kind
          : undefined
      return {
        category: 'wait',
        substate,
        since,
        ...(typeof obj.toolName === 'string' && obj.toolName ? { toolName: obj.toolName } : {}),
        ...(typeof obj.toolDetail === 'string' ? { toolDetail: obj.toolDetail } : {}),
        ...(interactionKind ? { interactionKind } : {}),
      }
    }
  }
  return defaultTelemetry(fallbackTime, status === 'running').phase
}

/** 只接受心跳扩展写出的形状；坏文件计入 stale 警告，不阻塞其余条目。 */
async function parseBeat(home: string, homeUri: string, path: string, text: string): Promise<LiveSession> {
  const raw = JSON.parse(text) as Record<string, unknown>
  const sessionId = asString(raw.sessionId)
  const updatedAt = asTime(raw.updatedAt)
  if (!sessionId || updatedAt === null) {
    throw new Error(`${path} 缺少 sessionId 或 updatedAt`)
  }
  const status = raw.status === 'running' ? 'running' : 'idle'
  const host = asString(raw.host) ?? ''
  const pid = typeof raw.pid === 'number' && Number.isFinite(raw.pid) ? raw.pid : 0
  const rawSessionFile = asString(raw.sessionFile)
  // pi TUI 延迟落盘：session_start 时 getSessionFile() 已有路径，但发首条消息前文件还不存在。
  // 磁盘上尚未出现时先按未落盘处理，待文件写出后由下一轮心跳合流补回路径。
  const sessionFile =
    rawSessionFile && (await statFileViaEngine(homeUri, rawSessionFile)) ? rawSessionFile : null
  let name = asString(raw.name)
  let firstMessage = asString(raw.firstMessage)
  if (!name && !firstMessage && sessionFile) {
    const head = await readHeadSummary(homeUri, sessionFile)
    name = head.name
    firstMessage = head.firstMessage
  }
  const latestMessage = asString(raw.latestMessage) ?? firstMessage
  const startedAt = asTime(raw.startedAt) ?? updatedAt
  const completedTurns = Math.max(0, Math.floor(asNumber(raw.completedTurns, 0)))
  const tokens = parseTokens(raw.tokens)
  const phase = parsePhase(raw.phase, status, updatedAt)
  return {
    home,
    sessionId,
    sessionFile,
    parentSessionFile: asString(raw.parentSessionFile),
    tmuxPane: asString(raw.tmuxPane),
    cwd: asString(raw.cwd) ?? '',
    name,
    firstMessage,
    latestMessage,
    mode: asString(raw.mode) ?? 'unknown',
    model: asString(raw.model),
    status,
    startedAt,
    updatedAt,
    completedTurns,
    tokens,
    phase,
    host,
    pid,
    sameHost: host === HOST,
  }
}

/** 心跳合流的间隔：流式期间心跳扩展每 800ms 刷新 TPS，2 秒合流一次让跨进程会话卡片也实时可见。 */
export const HEARTBEAT_SYNC_MS = 2_000

/**
 * 定时把心跳合流进会话实体，初次立即执行一次。返回 stop，退出时调用。
 *
 * 会话清单不再自己触发合流：读接口只管读，运行态的刷新由运行时域按固定节拍做。
 * 有效 home 从配置注册表取，不依赖调用方传进来。
 */
const remoteWatchers = new Map<string, { close: () => void }>()
const remoteSessionsByDevice = new Map<string, LiveSession[]>()

async function ensureRemotePiWatch(device: string, remoteHomePath: string): Promise<void> {
  if (remoteWatchers.has(device)) return
  try {
    const engine = getResourceEngine()
    const handle = await engine.watch(
      build('ssh', device, remoteHomePath).uri,
      ['state', 'running-sessions'],
      false,
      () => {
        void syncRemotePiDevice(device)
      },
    )
    remoteWatchers.set(device, handle)
  } catch {
    // ignore if remote running-sessions does not exist yet
  }
}

export async function syncRemotePiDevice(device: string): Promise<void> {
  if (!isRemoteEnabled()) return
  const engine = getResourceEngine()
  let remoteHomePath: string
  try {
    remoteHomePath = await resolveRemotePiHome(device)
  } catch {
    return
  }
  const remoteHomeUri = build('ssh', device, remoteHomePath).uri
  void ensureRemotePiWatch(device, remoteHomePath)

  const entries = await engine
    .list(remoteHomeUri, ['state', 'running-sessions'])
    .catch(() => [])
  const now = Date.now()
  const found: LiveSession[] = []

  await Promise.all(
    entries
      .filter((e) => e.type === 'file' && e.name.endsWith('.json'))
      .map(async (entry) => {
        try {
          const file = await engine.read(remoteHomeUri, ['state', 'running-sessions', entry.name])
          const raw = JSON.parse(file.content) as Record<string, unknown>
          const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : ''
          const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : null
          if (!sessionId || updatedAt === null) return
          if (now - updatedAt > 60_000) return
          const rawCwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : '/'
          const cwdUri = rawCwd.startsWith('ssh://')
            ? rawCwd
            : build('ssh', device, rawCwd.startsWith('/') ? rawCwd : `/${rawCwd}`).uri
          const rawPhase = (raw.phase && typeof raw.phase === 'object' ? raw.phase : {}) as Record<
            string,
            unknown
          >
          const rawTokens = (
            raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {}
          ) as Record<string, unknown>
          const tIn = Number(rawTokens.input ?? 0) || 0
          const tOut = Number(rawTokens.output ?? 0) || 0
          const tCr = Number(rawTokens.cacheRead ?? 0) || 0
          const tCw = Number(rawTokens.cacheWrite ?? 0) || 0
          const phase: SessionPhase =
            rawPhase.category === 'output'
              ? {
                  category: 'output',
                  substate:
                    rawPhase.substate === 'thinking' ||
                    rawPhase.substate === 'talking' ||
                    rawPhase.substate === 'tool_calling'
                      ? rawPhase.substate
                      : 'talking',
                  since: Number(rawPhase.since ?? updatedAt) || updatedAt,
                  metrics: { inputTokens: tIn, outputTps: null, streamingOutputTokens: tOut },
                }
              : {
                  category: 'wait',
                  substate:
                    rawPhase.substate === 'wait_tool' ||
                    rawPhase.substate === 'wait_user' ||
                    rawPhase.substate === 'wait_llm'
                      ? rawPhase.substate
                      : 'wait_user',
                  since: Number(rawPhase.since ?? updatedAt) || updatedAt,
                }
          found.push({
            sessionId,
            home: remoteHomeUri,
            host: typeof raw.host === 'string' && raw.host ? raw.host : device,
            pid: Number(raw.pid ?? 0) || 0,
            sessionFile: typeof raw.sessionFile === 'string' ? raw.sessionFile : null,
            parentSessionFile:
              typeof raw.parentSessionFile === 'string' ? raw.parentSessionFile : null,
            tmuxPane: typeof raw.tmuxPane === 'string' ? raw.tmuxPane : null,
            cwd: cwdUri,
            name: typeof raw.name === 'string' ? raw.name : null,
            firstMessage: typeof raw.firstMessage === 'string' ? raw.firstMessage : null,
            latestMessage: typeof raw.latestMessage === 'string' ? raw.latestMessage : null,
            model: null,
            mode: typeof raw.mode === 'string' ? raw.mode : 'tui',
            sameHost: false,
            status: raw.status === 'running' ? 'running' : 'idle',
            startedAt: Number(raw.startedAt ?? updatedAt) || updatedAt,
            updatedAt,
            completedTurns: Number(raw.completedTurns ?? 0) || 0,
            tokens: {
              input: tIn,
              output: tOut,
              cacheRead: tCr,
              cacheWrite: tCw,
              total: Number(rawTokens.total ?? 0) || tIn + tOut + tCr + tCw,
              contextTokens:
                typeof rawTokens.contextTokens === 'number' ? rawTokens.contextTokens : null,
            },
            phase,
          })
        } catch {
          // ignore
        }
      }),
  )

  remoteSessionsByDevice.set(device, found)
  const paths: string[] = []
  for (const entry of homes.list()) {
    if (entry.valid && !paths.includes(entry.path)) paths.push(entry.path)
  }
  await syncLiveSessions(paths)
}

export async function syncAllRemotePiDevices(): Promise<void> {
  if (!isRemoteEnabled()) return
  const devices = await listRegisteredDevices()
  await Promise.all(devices.map((dev) => syncRemotePiDevice(dev)))
}

export function startHeartbeatSync(intervalMs = HEARTBEAT_SYNC_MS): () => void {
  let inflight = false
  const run = (): void => {
    if (inflight) return
    inflight = true
    const paths: string[] = []
    for (const entry of homes.list()) {
      if (entry.valid && !paths.includes(entry.path)) paths.push(entry.path)
    }
    void syncLiveSessions(paths)
      .catch(() => {})
      .finally(() => {
        inflight = false
      })
  }
  run()
  const timer = setInterval(run, intervalMs)
  timer.unref?.()

  let remoteTimer: NodeJS.Timeout | null = null
  if (isRemoteEnabled()) {
    void syncAllRemotePiDevices()
    remoteTimer = setInterval(() => {
      void syncAllRemotePiDevices()
    }, Math.max(4_000, intervalMs * 2))
    remoteTimer.unref?.()
  }

  return () => {
    clearInterval(timer)
    if (remoteTimer) clearInterval(remoteTimer)
    for (const w of remoteWatchers.values()) w.close()
    remoteWatchers.clear()
  }
}

/**
 * 跨进程心跳合流进会话实体：只替换 `origin: 'process'` 的运行态。
 *
 * 心跳每次续写 `updatedAt` 不算语义变化，注册表只在状态迁移时递增集合版本。
 */
export async function syncLiveSessions(homePaths: string[]): Promise<LiveSessionsListing> {
  const listing = await readLiveSessionsAllHomes(homePaths)
  const allLive = [...listing.sessions]
  for (const devSessions of remoteSessionsByDevice.values()) {
    allLive.push(...devSessions)
  }
  noteHeartbeatSync(listing.pluginDetected)
  syncProcessRuntimes(
    allLive.map((session) => ({
      sessionId: session.sessionId,
      hint: {
        homePath: session.home,
        sessionFile: session.sessionFile,
        cwd: session.cwd,
        name: session.name,
        firstMessage: session.firstMessage,
        latestMessage: session.latestMessage,
        model: session.model,
        startedAt: session.startedAt,
        updatedAt: session.updatedAt,
        parentSessionFile: session.parentSessionFile,
        tmuxPane: session.tmuxPane,
        completedTurns: session.completedTurns,
        tokens: session.tokens,
        phase: session.phase,
      },
      fact: {
        instanceId: `process:${session.host}:${session.pid}:${session.sessionId}`,
        origin: 'process' as const,
        host: session.host,
        pid: session.pid,
        status: session.status,
        updatedAt: session.updatedAt,
      },
    })),
  )
  return listing
}

export async function readLiveSessions(home: string): Promise<LiveSessionsListing> {
  return (await readHomes([home]))[0]
}

/**
 * 汇总多份 home 的心跳：会话模块只认会话文件的绝对路径，不需要知道 home 的概念。
 * 同一个 sessionId 在多份 home 里同时出现时保留第一条（会话文件路径本来就不同）。
 */
export async function readLiveSessionsAllHomes(paths: string[]): Promise<LiveSessionsListing> {
  const listings = await readHomes(paths)
  const seen = new Set<string>()
  const sessions: LiveSession[] = []
  const warnings: string[] = []
  let stale = 0
  let pluginDetected = false
  for (const listing of listings) {
    stale += listing.stale
    pluginDetected = pluginDetected || listing.pluginDetected
    if (warnings.length < 20) warnings.push(...listing.warnings.slice(0, 20 - warnings.length))
    for (const session of listing.sessions) {
      if (seen.has(session.sessionId)) continue
      seen.add(session.sessionId)
      sessions.push(session)
    }
  }
  sessions.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'running' ? -1 : 1
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return b.startedAt - a.startedAt
  })
  return {
    sessions,
    heartbeatDir: listings.length === 1 ? listings[0].heartbeatDir : paths.map((p) => join(p, 'state', 'running-sessions')).join(', '),
    pluginDetected,
    stale,
    now: Date.now(),
    warnings,
  }
}

function readHomes(paths: string[]): Promise<LiveSessionsListing[]> {
  return Promise.all(paths.map((home) => readOneHome(home)))
}

async function readOneHome(home: string): Promise<LiveSessionsListing> {
  const homeUri = home.startsWith('file://') || home.startsWith('ssh://') ? home : build('file', home).uri
  const heartbeatDir = join(home, 'state', 'running-sessions')
  const pluginDetected = detectPlugin(home)
  const warnings: string[] = []
  const sessions: LiveSession[] = []
  let stale = 0

  const engine = getResourceEngine()
  let entries
  try {
    entries = await engine.list(homeUri, ['state', 'running-sessions'])
  } catch (error) {
    // 目录不存在等于还没收到过心跳，不是错误。
    if (!(error instanceof ResourceEngineError && error.code === 'not_found')) {
      warnings.push(`读取心跳目录失败：${(error as Error).message}`)
    }
    return { sessions, heartbeatDir, pluginDetected, stale, now: Date.now(), warnings }
  }

  const now = Date.now()
  const jsonEntries = entries
    .filter((entry) => entry.type === 'file' && entry.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name))

  for (const entry of jsonEntries) {
    const path = join(heartbeatDir, entry.name)
    let beat: LiveSession
    try {
      const file = await engine.read(homeUri, ['state', 'running-sessions', entry.name])
      beat = await parseBeat(home, homeUri, path, file.content)
    } catch (error) {
      stale += 1
      if (warnings.length < 20) {
        warnings.push(`忽略无法解析的心跳：${(error as Error).message}`)
      }
      continue
    }

    const expired = now - beat.updatedAt > HEARTBEAT_STALE_MS
    const dead = beat.sameHost && !isProcessAlive(beat.pid)
    if (expired || dead) {
      stale += 1
      continue
    }
    sessions.push(beat)
  }

  sessions.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'running' ? -1 : 1
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return b.startedAt - a.startedAt
  })

  return { sessions, heartbeatDir, pluginDetected, stale, now, warnings }
}
