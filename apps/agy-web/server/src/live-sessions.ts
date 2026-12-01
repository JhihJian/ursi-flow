import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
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
import { RemoteDeviceSyncScheduler, type RemoteSyncDeviceStats } from './remote-sync-scheduler.ts'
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

/** 读取 `<agyHome>/state/running-sessions/<sessionId>.json` 下的所有有效心跳文件。 */
export function readHeartbeatFiles(
  agyHome = AGY_HOME,
  activeLocks?: Map<string, PresenceLockInfo>,
): Map<string, HeartbeatFileRecord> {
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
    const sessionId = typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : ''
    const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null
    if (!sessionId || updatedAt === null) continue

    const host = typeof raw.host === 'string' && raw.host ? raw.host : HOST
    const pid = typeof raw.pid === 'number' && Number.isFinite(raw.pid) ? raw.pid : 0
    const sameHost = host === HOST
    const hasPresenceLock = activeLocks?.has(sessionId) ?? false
    const alive = hasPresenceLock || (sameHost ? isProcessAlive(pid) : now - updatedAt <= HEARTBEAT_STALE_MS)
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

    const status: 'running' | 'idle' = raw.status === 'running' ? 'running' : 'idle'
    const rawTokens = (raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {}) as Record<string, unknown>
    const tIn = typeof rawTokens.input === 'number' && Number.isFinite(rawTokens.input) ? rawTokens.input : 0
    const tOut = typeof rawTokens.output === 'number' && Number.isFinite(rawTokens.output) ? rawTokens.output : 0
    const tCr =
      typeof rawTokens.cacheRead === 'number' && Number.isFinite(rawTokens.cacheRead) ? rawTokens.cacheRead : 0
    const tCw =
      typeof rawTokens.cacheWrite === 'number' && Number.isFinite(rawTokens.cacheWrite) ? rawTokens.cacheWrite : 0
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

    map.set(sessionId, {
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
    })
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

function summarizeToolArgs(toolName: string, args: unknown): string | null {
  if (!args || typeof args !== 'object') return null
  const obj = args as Record<string, unknown>
  const clean = (val: unknown): string | null => {
    if (typeof val !== 'string') return null
    const stripped = val.replace(/^"+|"+$/g, '').replace(/\s+/g, ' ').trim()
    return stripped ? (stripped.length > 72 ? `${stripped.slice(0, 72)}…` : stripped) : null
  }
  return (
    clean(obj.toolSummary) ??
    clean(obj.Path) ??
    clean(obj.CommandLine) ??
    clean(obj.query) ??
    clean(obj.Role) ??
    clean(obj.Description) ??
    null
  )
}

/**
 * 解析 transcript.jsonl 内容，提取首末指令、回合数、模型、累计 Token 与细粒度 phase。
 * 纯函数导出，方便单元测试直接喂样本验证。
 */
export function analyzeTranscriptText(
  jsonlText: string,
  options: { isAlive: boolean; sqliteStatus?: string; fallbackTimeMs?: number } = { isAlive: false },
): TranscriptAnalysis {
  const fallbackNow = options.fallbackTimeMs ?? Date.now()
  let firstMessage: string | null = null
  let latestMessage: string | null = null
  let completedTurns = 0
  let modelId: string | null = null
  let startedAt: number | null = null
  let updatedAt: number | null = null

  let totalInput = 0
  let totalOutput = 0
  let totalCacheRead = 0
  let latestContextTokens: number | null = null
  let latestStepInputTokens = 0
  let latestStepOutputTokens = 0

  interface StepRecord {
    type: string
    status: string
    createdAtMs: number
    outputTokens: number
    inputTokens: number
    toolCalls: Array<{ name: string; detail: string | null }>
  }

  let lastStep: StepRecord | null = null
  let prevStepTimeMs: number | null = null

  for (const rawLine of jsonlText.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    let row: Record<string, unknown>
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const stepType = typeof row.type === 'string' ? row.type : 'UNKNOWN'
    const stepStatus = typeof row.status === 'string' ? row.status : 'DONE'
    const createdAtMs = parseIsoMs(row.created_at) ?? updatedAt ?? fallbackNow
    if (startedAt === null) startedAt = createdAtMs
    prevStepTimeMs = updatedAt
    updatedAt = Math.max(updatedAt ?? 0, createdAtMs)

    if (stepType === 'USER_INPUT') {
      const prompt = extractCleanUserPrompt(row.content)
      if (prompt) {
        if (!firstMessage) firstMessage = prompt
        latestMessage = prompt
      }
      completedTurns += 1
    }

    if (typeof row.model === 'string' && row.model.trim()) {
      modelId = row.model.trim()
    }

    const inTok = typeof row.input_tokens === 'number' && Number.isFinite(row.input_tokens) ? row.input_tokens : 0
    const outTok = typeof row.output_tokens === 'number' && Number.isFinite(row.output_tokens) ? row.output_tokens : 0
    const cacheTok =
      typeof row.cache_read_tokens === 'number' && Number.isFinite(row.cache_read_tokens)
        ? row.cache_read_tokens
        : 0

    if (inTok > 0 || outTok > 0 || cacheTok > 0) {
      totalInput += inTok
      totalOutput += outTok
      totalCacheRead += cacheTok
      latestStepInputTokens = inTok + cacheTok
      latestStepOutputTokens = outTok
      latestContextTokens = inTok + cacheTok + outTok
    }

    const toolCalls: Array<{ name: string; detail: string | null }> = []
    if (Array.isArray(row.tool_calls)) {
      for (const tc of row.tool_calls) {
        if (tc && typeof tc === 'object') {
          const tcObj = tc as { name?: unknown; args?: unknown }
          if (typeof tcObj.name === 'string' && tcObj.name) {
            toolCalls.push({
              name: tcObj.name,
              detail: summarizeToolArgs(tcObj.name, tcObj.args),
            })
          }
        }
      }
    }

    lastStep = {
      type: stepType,
      status: stepStatus,
      createdAtMs,
      outputTokens: outTok,
      inputTokens: inTok + cacheTok,
      toolCalls,
    }
  }

  const tokens: SessionTokens = {
    input: totalInput,
    output: totalOutput,
    cacheRead: totalCacheRead,
    cacheWrite: 0,
    total: totalInput + totalOutput + totalCacheRead,
    contextTokens: latestContextTokens,
  }

  const isRunningStatus =
    options.sqliteStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
    (options.isAlive && lastStep !== null && lastStep.status !== 'DONE')

  const since = lastStep?.createdAtMs ?? updatedAt ?? startedAt ?? fallbackNow

  // 估算最近一次 PLANNER_RESPONSE 的输出 TPS
  let estimatedTps: number | null = null
  if (lastStep && lastStep.outputTokens > 0 && prevStepTimeMs && lastStep.createdAtMs > prevStepTimeMs) {
    const deltaSec = (lastStep.createdAtMs - prevStepTimeMs) / 1000
    if (deltaSec >= 0.2 && deltaSec <= 120) {
      estimatedTps = Math.round((lastStep.outputTokens / deltaSec) * 10) / 10
    }
  }

  let phase: SessionPhase = {
    category: 'wait',
    substate: 'wait_user',
    since,
    interactionKind: 'idle',
  }

  if (options.isAlive && lastStep) {
    const ageMs = Math.max(0, fallbackNow - lastStep.createdAtMs)
    const recentlyActive = ageMs < 45_000 || isRunningStatus

    if (lastStep.type === 'USER_INPUT' && recentlyActive) {
      // 用户刚提交输入，等待模型首字响应
      phase = {
        category: 'wait',
        substate: 'wait_llm',
        since: lastStep.createdAtMs,
      }
    } else if (lastStep.type === 'PLANNER_RESPONSE') {
      if (lastStep.toolCalls.length > 0 && recentlyActive) {
        const primaryTool = lastStep.toolCalls[0]
        if (primaryTool.name === 'ask_question') {
          phase = {
            category: 'wait',
            substate: 'wait_user',
            since: lastStep.createdAtMs,
            toolName: primaryTool.name,
            toolDetail: primaryTool.detail,
            interactionKind: 'select',
          }
        } else if (lastStep.status !== 'DONE') {
          phase = {
            category: 'output',
            substate: 'tool_calling',
            since: lastStep.createdAtMs,
            toolName: primaryTool.name,
            metrics: {
              inputTokens: latestStepInputTokens,
              outputTps: estimatedTps,
              streamingOutputTokens: latestStepOutputTokens,
            },
          }
        } else {
          // PLANNER_RESPONSE 已落盘且包含 tool_calls，但对应的工具返回 (GENERIC) 尚未落盘 -> 正在执行工具
          phase = {
            category: 'wait',
            substate: 'wait_tool',
            since: lastStep.createdAtMs,
            toolName: primaryTool.name,
            toolDetail: primaryTool.detail,
          }
        }
      } else if (lastStep.status !== 'DONE' || (isRunningStatus && ageMs < 15_000)) {
        phase = {
          category: 'output',
          substate: 'talking',
          since: lastStep.createdAtMs,
          metrics: {
            inputTokens: latestStepInputTokens,
            outputTps: estimatedTps,
            streamingOutputTokens: latestStepOutputTokens,
          },
        }
      }
    } else if (lastStep.type === 'GENERIC' && recentlyActive) {
      // 工具执行结果刚返回，等待下一轮 LLM 推理
      phase = {
        category: 'wait',
        substate: 'wait_llm',
        since: lastStep.createdAtMs,
      }
    }
  }

  return {
    firstMessage,
    latestMessage,
    completedTurns,
    modelId,
    startedAt,
    updatedAt,
    tokens,
    phase,
  }
}

/** 读取某个会话的 transcript.jsonl（大文件只取头部 32KB + 尾部 256KB 避免阻塞）。 */
const transcriptCache = new Map<string, { mtimeMs: number; size: number; data: TranscriptAnalysis; wasAlive: boolean }>()

export function readTranscriptAnalysis(
  agyHome: string,
  conversationId: string,
  isAlive: boolean,
  sqliteStatus?: string,
): TranscriptAnalysis | null {
  const transcriptPath = join(
    agyHome,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  )
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(transcriptPath)
  } catch {
    return null
  }
  const cached = transcriptCache.get(transcriptPath)
  if (
    cached &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size &&
    cached.wasAlive === isAlive &&
    !isAlive
  ) {
    return cached.data
  }

  let text = ''
  let fd: number | null = null
  try {
    if (st.size <= MAX_TRANSCRIPT_BYTES) {
      text = readFileSync(transcriptPath, 'utf8')
    } else {
      fd = openSync(transcriptPath, 'r')
      const headBuf = Buffer.allocUnsafe(32 * 1024)
      const headBytes = readSync(fd, headBuf, 0, headBuf.length, 0)
      const tailSize = 256 * 1024
      const tailBuf = Buffer.allocUnsafe(tailSize)
      const tailBytes = readSync(fd, tailBuf, 0, tailSize, Math.max(0, st.size - tailSize))
      const headText = headBuf.toString('utf8', 0, headBytes)
      const firstNewline = headText.lastIndexOf('\n')
      const tailText = tailBuf.toString('utf8', 0, tailBytes)
      const tailStart = tailText.indexOf('\n')
      text =
        (firstNewline > 0 ? headText.slice(0, firstNewline) : headText) +
        '\n' +
        (tailStart >= 0 ? tailText.slice(tailStart + 1) : tailText)
    }
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }

  const analysis = analyzeTranscriptText(text, { isAlive, sqliteStatus })
  if (transcriptCache.size > 300) transcriptCache.clear()
  transcriptCache.set(transcriptPath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    data: analysis,
    wasAlive: isAlive,
  })
  return analysis
}

function readProcEnvironValue(pid: number, key: string): string | null {
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, 'utf8')
    const prefix = `${key}=`
    for (const entry of raw.split('\0')) {
      if (entry.startsWith(prefix)) {
        const val = entry.slice(prefix.length).trim()
        return val || null
      }
    }
  } catch {
    // 非本用户或已退出进程忽略
  }
  return null
}

function readProcCwd(pid: number): string | null {
  try {
    return readlinkSync(`/proc/${pid}/cwd`)
  } catch {
    return null
  }
}

/**
 * 扫描 /proc/<pid>/fd/* 找出所有持有 `<agyHome>/presence/<conversationId>.lock` 的活跃进程。
 * 纯文件系统读取，耗时 ~2ms，无需派生 fuser 子进程。
 */
export function scanActivePresenceLocks(agyHome = AGY_HOME): Map<string, PresenceLockInfo> {
  const presenceDir = join(agyHome, 'presence')
  const result = new Map<string, PresenceLockInfo>()
  if (!existsSync(presenceDir)) return result

  const prefix = `${presenceDir}/`
  const suffix = '.lock'

  let procEntries: string[] = []
  try {
    procEntries = readdirSync('/proc')
  } catch {
    return result
  }

  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid <= 0 || pid === process.pid) continue
    const fdDir = `/proc/${pid}/fd`
    let fds: string[]
    try {
      fds = readdirSync(fdDir)
    } catch {
      continue
    }
    for (const fd of fds) {
      let target: string
      try {
        target = readlinkSync(`${fdDir}/${fd}`)
      } catch {
        continue
      }
      if (target.startsWith(prefix) && target.endsWith(suffix)) {
        const conversationId = target.slice(prefix.length, -suffix.length)
        if (!conversationId || result.has(conversationId)) continue
        let lockMtimeMs = Date.now()
        try {
          lockMtimeMs = statSync(target).mtimeMs
        } catch {
          // ignore
        }
        result.set(conversationId, {
          conversationId,
          pid,
          tmuxPane: readProcEnvironValue(pid, 'TMUX_PANE'),
          cwd: readProcCwd(pid),
          lockMtimeMs,
        })
      }
    }
  }
  return result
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

export function syncAgySessions(agyHome = AGY_HOME): void {
  const locks = scanActivePresenceLocks(agyHome)
  const heartbeats = readHeartbeatFiles(agyHome, locks)
  const summaries = readSqliteSummaries(agyHome, 50)
  const now = Date.now()

  // 记录最新观测到的 tmuxPane，并清理已退出的本地 chat 会话
  for (const [id, lock] of locks.entries()) {
    if (lock.tmuxPane) lastKnownTmuxPanes.set(id, lock.tmuxPane)
  }
  for (const [id, beat] of heartbeats.entries()) {
    if (beat.tmuxPane) lastKnownTmuxPanes.set(id, beat.tmuxPane)
  }

  for (const [id, local] of [...localSessions.entries()]) {
    if (local.kind !== 'chat') continue
    const hasLockOrBeat = locks.has(id) || heartbeats.has(id)
    if (hasLockOrBeat) {
      local.hasObservedPresence = true
      const pane = locks.get(id)?.tmuxPane ?? heartbeats.get(id)?.tmuxPane
      if (pane) local.tmuxPane = pane
      continue
    }
    const ptyAlive = isProcessAlive(local.pid)
    // 若曾观测到 agy 进程锁/心跳且现已消失，或关联的 PTY 进程已退出且超过启动缓冲期，自动注销本地会话
    if (local.hasObservedPresence || (!ptyAlive && now - local.updatedAt > 3_000)) {
      localSessions.delete(id)
    }
  }

  const candidateIds = new Set<string>([
    ...locks.keys(),
    ...heartbeats.keys(),
    ...localSessions.keys(),
    ...summaries.keys(),
  ])

  const nextActive = new Map<string, AgySessionEntity>()
  const nextAll = new Map<string, AgySessionEntity>()

  for (const id of candidateIds) {
    const lock = locks.get(id)
    const beat = heartbeats.get(id)
    const summary = summaries.get(id)
    const local = localSessions.get(id)

    const isAlive =
      Boolean(lock) ||
      Boolean(beat) ||
      (local !== undefined && (local.status === 'running' || local.status === 'idle'))
    const transcript = readTranscriptAnalysis(agyHome, id, isAlive, summary?.status)

    // 决定工作目录与位置 URI
    const rawUriOrPath =
      summary?.workspaceUris?.[0] ??
      beat?.cwd ??
      local?.cwd ??
      lock?.cwd ??
      process.cwd()
    const { cwd, locationUri, projectName } = resolveLocalCwd(rawUriOrPath)

    const startedAt =
      beat?.startedAt ??
      transcript?.startedAt ??
      local?.startedAt ??
      summary?.lastUserInputTimeMs ??
      summary?.lastModifiedTimeMs ??
      lock?.lockMtimeMs ??
      Date.now()

    const updatedAt =
      Math.max(
        beat?.updatedAt ?? 0,
        transcript?.updatedAt ?? 0,
        local?.updatedAt ?? 0,
        summary?.lastModifiedTimeMs ?? 0,
        lock?.lockMtimeMs ?? 0,
      ) || startedAt

    const firstMessage =
      beat?.firstMessage ??
      transcript?.firstMessage ??
      local?.firstMessage ??
      (summary?.preview ? summary.preview : null)

    const latestMessage =
      beat?.latestMessage ??
      transcript?.latestMessage ??
      firstMessage

    const title =
      (summary?.title && summary.title.trim()) ||
      beat?.name ||
      local?.title ||
      firstMessage ||
      `Antigravity #${id.slice(0, 8)}`

    const rawModel =
      beat?.model ??
      transcript?.modelId ??
      local?.model ??
      (summary?.agentName ? summary.agentName : null)

    const model = rawModel
      ? {
          provider: rawModel.includes('/') ? rawModel.split('/')[0] : 'google',
          modelId: rawModel.includes('/') ? rawModel.split('/').slice(1).join('/') : rawModel,
        }
      : null

    const parentId = summary?.parentConversationId ? summary.parentConversationId : null
    const kind: AgySessionEntity['kind'] =
      local?.kind === 'task'
        ? 'task'
        : parentId
          ? 'subagent'
          : local?.kind === 'chat'
            ? 'chat'
            : 'cli'

    // 当心跳插件刚写入最新事件（beat.updatedAt >= transcript.updatedAt）时，优先采用心跳的实时 phase（如 PreToolUse 精确捕获的 wait_tool）
    const preferBeatPhase =
      beat !== undefined &&
      (transcript === null || beat.updatedAt >= (transcript.updatedAt ?? 0))
    const defaultPhase: SessionPhase =
      local?.status === 'running'
        ? { category: 'wait', substate: 'wait_llm', since: startedAt }
        : { category: 'wait', substate: 'wait_user', since: updatedAt, interactionKind: 'idle' }

    const phase = preferBeatPhase ? beat.phase : (transcript?.phase ?? beat?.phase ?? defaultPhase)
    const tokens: SessionTokens =
      transcript && transcript.tokens.total > 0
        ? transcript.tokens
        : beat?.tokens ?? {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
            contextTokens: null,
          }

    const runtimes: SessionRuntimeFact[] = []
    if (local && (local.status === 'running' || local.status === 'idle')) {
      runtimes.push({
        instanceId: `local:${id}`,
        origin: 'local',
        host: HOST,
        pid: local.pid || process.pid,
        status: local.status === 'running' ? 'running' : 'idle',
        updatedAt,
      })
    }
    const processPid = lock?.pid ?? beat?.pid
    if (processPid) {
      runtimes.push({
        instanceId: `process:${beat?.host ?? HOST}:${processPid}:${id}`,
        origin: 'process',
        host: beat?.host ?? HOST,
        pid: processPid,
        status:
          beat?.status === 'running' ||
          phase.category === 'output' ||
          phase.substate === 'wait_tool' ||
          phase.substate === 'wait_llm'
            ? 'running'
            : 'idle',
        updatedAt,
      })
    }

    const brainDir = join(agyHome, 'brain', id)
    const hasBrainDir = existsSync(brainDir)
    const resolvedTmuxPane = lock?.tmuxPane ?? beat?.tmuxPane ?? null
    const isWebManagedChat = local?.kind === 'chat'
    const occupiedByExternal = Boolean((lock || beat) && !isWebManagedChat)

    const entity: AgySessionEntity = {
      id,
      agentType: 'agy',
      kind,
      originated: local ? 'web' : null,
      cwd,
      locationUri,
      projectName,
      title,
      firstMessage,
      latestMessage,
      parentConversationId: parentId,
      state:
        local?.status === 'error'
          ? 'failed'
          : beat?.status === 'running' ||
              phase.category === 'output' ||
              phase.substate === 'wait_tool' ||
              phase.substate === 'wait_llm' ||
              local?.status === 'running'
            ? 'running'
            : isAlive
              ? 'ready'
              : 'idle',
      model,
      telemetry: {
        startedAt,
        completedTurns:
          Math.max(beat?.completedTurns ?? 0, transcript?.completedTurns ?? 0) ||
          Math.max(0, Math.floor((summary?.stepCount ?? 0) / 3)),
        tmuxPane: resolvedTmuxPane,
        tokens,
        phase,
      },
      disk: {
        firstMessage: firstMessage ?? undefined,
        createdAt: startedAt,
        updatedAt,
        projectName,
        stepCount: summary?.stepCount ?? 0,
        brainDir: hasBrainDir ? brainDir : null,
      },
      runtimes,
      capabilities: {
        occupied: occupiedByExternal,
        hasTmux: true,
        tmuxSession: tmuxSessionNameOf(id),
        canAttachTui: !occupiedByExternal && local?.status !== 'running',
      },
      execution:
        local?.kind === 'task'
          ? {
              timeoutMs: 600_000,
              outcome:
                local.status === 'running'
                  ? 'running'
                  : local.status === 'done'
                    ? 'ok'
                    : local.status === 'cancelled'
                      ? 'cancelled'
                      : 'error',
              outputLength: local.outputLength ?? 0,
              lastText: local.answer ?? '',
            }
          : null,
    }

    nextAll.set(id, entity)
    if (isAlive) {
      nextActive.set(id, entity)
    }
  }

  // 合入远端已发现的会话实体（由 syncAllRemoteAgyDevices 异步刷新）
  for (const [id, entity] of remoteAllEntities.entries()) {
    if (!nextAll.has(id)) nextAll.set(id, entity)
  }
  for (const [id, entity] of remoteActiveEntities.entries()) {
    if (!nextActive.has(id)) nextActive.set(id, entity)
  }

  emitCollectionDiff(nextActive, nextAll, agyHome)
}

function emitCollectionDiff(
  nextActive: Map<string, AgySessionEntity>,
  nextAll: Map<string, AgySessionEntity>,
  agyHome = AGY_HOME,
): void {
  const upserted: AgySessionEntity[] = []
  const removed: string[] = []

  for (const prevId of activeEntities.keys()) {
    if (!nextActive.has(prevId)) {
      removed.push(prevId)
      lastSignatures.delete(prevId)
      const prevEntity = activeEntities.get(prevId)
      const prevPane = prevEntity?.telemetry.tmuxPane ?? lastKnownTmuxPanes.get(prevId) ?? null
      const wasManagedWeb = prevEntity?.originated === 'web'
      const isRemote = prevEntity?.locationUri.startsWith('ssh://') ?? false
      lastKnownTmuxPanes.delete(prevId)
      if (!isRemote) {
        removeHeartbeatFile(prevId, agyHome)
        if (sessionExitHook) {
          try {
            sessionExitHook({ sessionId: prevId, tmuxPane: prevPane, wasManagedWeb })
          } catch {
            // ignore
          }
        }
      }
    }
  }

  for (const [id, entity] of nextActive.entries()) {
    const sig = serializeEntitySignature(entity)
    if (lastSignatures.get(id) !== sig) {
      lastSignatures.set(id, sig)
      upserted.push(entity)
    }
  }

  activeEntities.clear()
  for (const [id, entity] of nextActive.entries()) activeEntities.set(id, entity)

  allEntities.clear()
  for (const [id, entity] of nextAll.entries()) allEntities.set(id, entity)

  if (upserted.length > 0 || removed.length > 0) {
    revision += 1
    for (const listener of listeners) {
      listener({ revision, upserted, removed })
    }
  }
}

const remoteActiveByDevice = new Map<string, Map<string, AgySessionEntity>>()
const remoteAllByDevice = new Map<string, Map<string, AgySessionEntity>>()
const remoteActiveEntities = new Map<string, AgySessionEntity>()
const remoteAllEntities = new Map<string, AgySessionEntity>()
const remoteWatchers = new Map<string, { close: () => void }>()
const remoteSyncScheduler = new RemoteDeviceSyncScheduler()
const remoteLastLockProbeAt = new Map<string, number>()
const remoteCachedLocks = new Map<string, Map<string, PresenceLockInfo>>()
const REMOTE_LOCK_PROBE_INTERVAL_MS = 30_000

export function getRemoteSyncStats(): RemoteSyncDeviceStats[] {
  return remoteSyncScheduler.getStats()
}

function rebuildRemoteAggregates(): void {
  remoteActiveEntities.clear()
  remoteAllEntities.clear()
  for (const devMap of remoteActiveByDevice.values()) {
    for (const [id, ent] of devMap.entries()) remoteActiveEntities.set(id, ent)
  }
  for (const devMap of remoteAllByDevice.values()) {
    for (const [id, ent] of devMap.entries()) remoteAllEntities.set(id, ent)
  }
}

function normalizeRemoteWorkspaceUri(device: string, rawUriOrPath: string): ResolvedCwdUri {
  const trimmed = rawUriOrPath.trim()
  if (!trimmed) {
    return {
      kind: 'ssh',
      device,
      cwd: '/',
      locationUri: build('ssh', device, '/').uri,
      projectName: device,
    }
  }
  if (trimmed.startsWith('ssh://')) {
    return resolveCwdUri(trimmed)
  }
  const pathPart = trimmed.startsWith('file://') ? trimmed.slice('file://'.length) : trimmed
  const absPath = pathPart.startsWith('/') ? pathPart : `/${pathPart}`
  const loc = build('ssh', device, absPath)
  return {
    kind: 'ssh',
    device,
    cwd: loc.path,
    locationUri: loc.uri,
    projectName: basename(loc) || pathBasename(loc.path) || device,
  }
}

// 使用 find 在内核态/C 层过滤 /proc/*/fd，避免 shell 循环为每个 fd fork 一次 readlink。
const REMOTE_LOCK_PROBE_SCRIPT = `
TAB=$(printf '\\t')
find /proc/[0-9]*/fd -maxdepth 1 -lname '*/presence/*.lock' -printf '%l\\t%p\\n' 2>/dev/null |
while IFS="$TAB" read -r t f; do
  [ -n "$t" ] || continue
  pid=\${f#/proc/}; pid=\${pid%%/*}
  id=\${t##*/}; id=\${id%.lock}
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null)
  pane=$(tr '\\0' '\\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^TMUX_PANE=//p' | head -n1)
  printf '%s\\t%s\\t%s\\t%s\\n' "$id" "$pid" "$pane" "$cwd"
done
`.trim()

async function ensureRemoteHeartbeatWatch(device: string, remoteHomePath: string): Promise<void> {
  if (remoteWatchers.has(device)) return
  try {
    const engine = getResourceEngine()
    const handle = await engine.watch(
      `ssh://${device}${remoteHomePath}`,
      ['state', 'running-sessions'],
      false,
      () => {
        remoteSyncScheduler.schedule(device, syncRemoteAgyDeviceImpl)
      },
    )
    remoteWatchers.set(device, handle)
  } catch {
    // 远端 running-sessions 目录尚不存在时跳过 watch，定时同步会继续兜底
  }
}

export async function syncRemoteAgyDevice(device: string): Promise<void> {
  if (!isRemoteEnabled()) return
  return remoteSyncScheduler.run(device, syncRemoteAgyDeviceImpl)
}

async function syncRemoteAgyDeviceImpl(device: string): Promise<void> {
  if (!isRemoteEnabled()) return
  const engine = getResourceEngine()
  const remoteHomePath = await resolveRemoteAgyHome(device)
  const remoteHomeUri = build('ssh', device, remoteHomePath).uri

  void ensureRemoteHeartbeatWatch(device, remoteHomePath)

  const probeNow = Date.now()
  const shouldProbeLocks =
    probeNow - (remoteLastLockProbeAt.get(device) ?? 0) >= REMOTE_LOCK_PROBE_INTERVAL_MS

  // 并行探测远端：1) SQLite 只读摘要  2) 心跳目录  3) 低频 /proc presence 锁校验
  const [summariesRes, heartbeatsRes, locksRes] = await Promise.all([
    engine
      .sqliteQuery(
        remoteHomeUri,
        ['conversation_summaries.db'],
        `SELECT conversation_id, title, preview, step_count, last_modified_time, last_user_input_time, workspace_uris, status, project_id, agent_name, parent_conversation_id, not_fully_idle
         FROM conversation_summaries WHERE killed = 0 ORDER BY last_modified_time DESC LIMIT 30`,
      )
      .catch(() => null),
    engine.list(remoteHomeUri, ['state', 'running-sessions']).catch(() => []),
    shouldProbeLocks
      ? engine
          .exec(remoteHomeUri, [], 'sh', ['-lc', REMOTE_LOCK_PROBE_SCRIPT], 5_000)
          .catch(() => null)
      : Promise.resolve(null),
  ])

  if (locksRes?.timedOut) {
    throw new Error('远端 /proc presence 锁探测超时')
  }

  const summaries = new Map<string, SqliteConversationSummary>()
  const strCell = (v: unknown): string => (typeof v === 'string' ? v : '')
  if (summariesRes) {
    const idx = Object.fromEntries(summariesRes.columns.map((c, i) => [c, i]))
    for (const row of summariesRes.rows) {
      const id = strCell(row[idx.conversation_id])
      if (!id) continue
      let workspaceUris: string[] = []
      const rawWs = row[idx.workspace_uris]
      if (typeof rawWs === 'string' && rawWs.trim()) {
        try {
          const parsed = JSON.parse(rawWs)
          if (Array.isArray(parsed)) {
            workspaceUris = parsed.filter((x): x is string => typeof x === 'string')
          }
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
  }

  let locks: Map<string, PresenceLockInfo>
  if (shouldProbeLocks && locksRes && locksRes.exitCode === 0) {
    locks = new Map<string, PresenceLockInfo>()
    for (const line of locksRes.stdout.split('\n')) {
      const [id, pidStr, pane, cwd] = line.split('\t')
      if (!id || locks.has(id)) continue
      locks.set(id, {
        conversationId: id,
        pid: Number(pidStr) || 0,
        tmuxPane: pane?.trim() || null,
        cwd: cwd?.trim() || null,
        lockMtimeMs: Date.now(),
      })
    }
    remoteLastLockProbeAt.set(device, probeNow)
    remoteCachedLocks.set(device, locks)
  } else {
    locks = remoteCachedLocks.get(device) ?? new Map<string, PresenceLockInfo>()
  }

  const heartbeats = new Map<string, HeartbeatFileRecord>()
  const now = Date.now()
  await Promise.all(
    heartbeatsRes
      .filter((e) => e.type === 'file' && e.name.endsWith('.json'))
      .map(async (entry) => {
        try {
          const file = await engine.read(remoteHomeUri, ['state', 'running-sessions', entry.name])
          const raw = JSON.parse(file.content) as Record<string, unknown>
          const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : ''
          const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : null
          if (!sessionId || updatedAt === null) return
          if (!locks.has(sessionId) && now - updatedAt > HEARTBEAT_STALE_MS) return
          const rawTokens = (
            raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {}
          ) as Record<string, unknown>
          const tIn = Number(rawTokens.input ?? 0) || 0
          const tOut = Number(rawTokens.output ?? 0) || 0
          const tCr = Number(rawTokens.cacheRead ?? 0) || 0
          const tCw = Number(rawTokens.cacheWrite ?? 0) || 0
          const rawPhase = (
            raw.phase && typeof raw.phase === 'object' ? raw.phase : {}
          ) as Record<string, unknown>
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
                  metrics: {
                    inputTokens: tIn,
                    outputTps: null,
                    streamingOutputTokens: tOut,
                  },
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
                  ...(typeof rawPhase.toolName === 'string' ? { toolName: rawPhase.toolName } : {}),
                  ...(typeof rawPhase.toolDetail === 'string'
                    ? { toolDetail: rawPhase.toolDetail }
                    : {}),
                }
          heartbeats.set(sessionId, {
            sessionId,
            host: typeof raw.host === 'string' && raw.host ? raw.host : device,
            pid: Number(raw.pid ?? 0) || 0,
            sessionFile: typeof raw.sessionFile === 'string' ? raw.sessionFile : null,
            parentSessionFile:
              typeof raw.parentSessionFile === 'string' ? raw.parentSessionFile : null,
            tmuxPane: typeof raw.tmuxPane === 'string' ? raw.tmuxPane : null,
            cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
            name: typeof raw.name === 'string' ? raw.name : null,
            firstMessage: typeof raw.firstMessage === 'string' ? raw.firstMessage : null,
            latestMessage: typeof raw.latestMessage === 'string' ? raw.latestMessage : null,
            mode: typeof raw.mode === 'string' ? raw.mode : 'auto',
            model: typeof raw.model === 'string' ? raw.model : null,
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
          // ignore malformed remote heartbeat
        }
      }),
  )

  const devActive = new Map<string, AgySessionEntity>()
  const devAll = new Map<string, AgySessionEntity>()
  const candidateIds = new Set<string>([
    ...locks.keys(),
    ...heartbeats.keys(),
    ...summaries.keys(),
  ])

  for (const id of candidateIds) {
    const lock = locks.get(id)
    const beat = heartbeats.get(id)
    const summary = summaries.get(id)
    const local = localSessions.get(id)
    const isRemoteLocal =
      local !== undefined &&
      local.cwd.startsWith(`ssh://${device}/`) &&
      (local.status === 'running' || local.status === 'idle')
    const isAlive = Boolean(lock) || Boolean(beat) || isRemoteLocal

    let transcript: ReturnType<typeof analyzeTranscriptText> | null = null
    if (isAlive) {
      try {
        const res = await engine.read(remoteHomeUri, [
          'brain',
          id,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        ])
        transcript = analyzeTranscriptText(res.content, { isAlive, sqliteStatus: summary?.status })
      } catch {
        // ignore if no transcript yet
      }
    }

    const rawPath =
      summary?.workspaceUris?.[0] ?? beat?.cwd ?? lock?.cwd ?? (isRemoteLocal ? local.cwd : '/')
    const resolved = normalizeRemoteWorkspaceUri(device, rawPath)
    const startedAt =
      beat?.startedAt ??
      transcript?.startedAt ??
      (isRemoteLocal ? local.startedAt : undefined) ??
      summary?.lastUserInputTimeMs ??
      summary?.lastModifiedTimeMs ??
      lock?.lockMtimeMs ??
      now
    const updatedAt =
      Math.max(
        beat?.updatedAt ?? 0,
        transcript?.updatedAt ?? 0,
        isRemoteLocal ? local.updatedAt : 0,
        summary?.lastModifiedTimeMs ?? 0,
        lock?.lockMtimeMs ?? 0,
      ) || startedAt
    const firstMessage =
      beat?.firstMessage ??
      transcript?.firstMessage ??
      (isRemoteLocal ? local.firstMessage : null) ??
      (summary?.preview || null)
    const latestMessage = beat?.latestMessage ?? transcript?.latestMessage ?? firstMessage
    const title =
      (summary?.title && summary.title.trim()) ||
      beat?.name ||
      (isRemoteLocal ? local.title : null) ||
      firstMessage ||
      `Antigravity #${id.slice(0, 8)}`
    const rawModel =
      beat?.model ?? transcript?.modelId ?? (isRemoteLocal ? local.model : null) ?? summary?.agentName ?? null
    const model = rawModel
      ? {
          provider: rawModel.includes('/') ? rawModel.split('/')[0] : 'google',
          modelId: rawModel.includes('/') ? rawModel.split('/').slice(1).join('/') : rawModel,
        }
      : null
    const parentId = summary?.parentConversationId || null
    const defaultPhase: SessionPhase = {
      category: 'wait',
      substate: 'wait_user',
      since: updatedAt,
      interactionKind: 'idle',
    }
    const preferBeatPhase =
      beat !== undefined && (transcript === null || beat.updatedAt >= (transcript.updatedAt ?? 0))
    const phase = preferBeatPhase ? beat.phase : (transcript?.phase ?? beat?.phase ?? defaultPhase)
    const tokens: SessionTokens =
      transcript && transcript.tokens.total > 0
        ? transcript.tokens
        : beat?.tokens ?? {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
            contextTokens: null,
          }
    const isWebManagedChat = isRemoteLocal && local.kind === 'chat'
    const occupiedByExternal = Boolean((lock || beat) && !isWebManagedChat)
    const runtimes: SessionRuntimeFact[] = []
    const processPid = lock?.pid ?? beat?.pid
    if (processPid) {
      runtimes.push({
        instanceId: `remote:${device}:${processPid}:${id}`,
        origin: 'process',
        host: device,
        pid: processPid,
        status:
          beat?.status === 'running' ||
          phase.category === 'output' ||
          phase.substate === 'wait_tool' ||
          phase.substate === 'wait_llm'
            ? 'running'
            : 'idle',
        updatedAt,
      })
    }

    const entity: AgySessionEntity = {
      id,
      agentType: 'agy',
      kind: isRemoteLocal && local.kind === 'task' ? 'task' : parentId ? 'subagent' : isWebManagedChat ? 'chat' : 'cli',
      originated: isRemoteLocal ? 'web' : null,
      cwd: resolved.cwd,
      locationUri: resolved.locationUri,
      projectName: `${device}:${resolved.projectName}`,
      title,
      firstMessage,
      latestMessage,
      parentConversationId: parentId,
      state:
        beat?.status === 'running' ||
        phase.category === 'output' ||
        phase.substate === 'wait_tool' ||
        phase.substate === 'wait_llm'
          ? 'running'
          : isAlive
            ? 'ready'
            : 'idle',
      model,
      telemetry: {
        startedAt,
        completedTurns:
          Math.max(beat?.completedTurns ?? 0, transcript?.completedTurns ?? 0) ||
          Math.max(0, Math.floor((summary?.stepCount ?? 0) / 3)),
        tmuxPane: lock?.tmuxPane ?? beat?.tmuxPane ?? null,
        tokens,
        phase,
      },
      disk: {
        firstMessage: firstMessage ?? undefined,
        createdAt: startedAt,
        updatedAt,
        projectName: resolved.projectName,
        stepCount: summary?.stepCount ?? 0,
        brainDir: build('ssh', device, `${remoteHomePath}/brain/${id}`).uri,
      },
      runtimes,
      capabilities: {
        occupied: occupiedByExternal,
        hasTmux: true,
        tmuxSession: tmuxSessionNameOf(id),
        canAttachTui: !occupiedByExternal,
      },
      execution: null,
    }
    devAll.set(id, entity)
    if (isAlive) devActive.set(id, entity)
  }

  remoteActiveByDevice.set(device, devActive)
  remoteAllByDevice.set(device, devAll)
  rebuildRemoteAggregates()
  syncAgySessions()
}

export async function syncAllRemoteAgyDevices(): Promise<void> {
  if (!isRemoteEnabled()) return
  const devices = await listRegisteredDevices()
  await Promise.all(devices.map((dev) => syncRemoteAgyDevice(dev)))
}

export function startLiveSessionSync(intervalMs = 2_000): () => void {
  syncAgySessions()
  const timer = setInterval(() => {
    try {
      syncAgySessions()
    } catch {
      // ignore transient errors
    }
  }, intervalMs)
  timer.unref?.()

  let remoteTimer: NodeJS.Timeout | null = null
  if (isRemoteEnabled()) {
    void syncAllRemoteAgyDevices()
    remoteTimer = setInterval(() => {
      void syncAllRemoteAgyDevices()
    }, Math.max(4_000, intervalMs * 2))
    remoteTimer.unref?.()
  }

  return () => {
    clearInterval(timer)
    if (remoteTimer) clearInterval(remoteTimer)
    remoteSyncScheduler.dispose()
    for (const w of remoteWatchers.values()) {
      w.close()
    }
    remoteWatchers.clear()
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
