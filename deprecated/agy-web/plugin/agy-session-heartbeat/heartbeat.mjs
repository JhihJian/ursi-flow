#!/usr/bin/env node
/**
 * Antigravity 会话心跳插件（v2）。
 *
 * 对齐 `apps/pi-web/extension/pi-session-heartbeat.ts` 的 v2 格式，在 Antigravity
 * 生命周期钩子（SessionStart / PreInvocation / PreToolUse / PostToolUse /
 * PostInvocation / Stop）触发时，将当前会话的实时运行态、精确工具调用阶段（phase）
 * 与累计 Token 水位原子落盘到：
 *
 *   <agy home>/state/running-sessions/<conversationId>.json
 *
 * 心跳是旁路信息，任何读写异常都不影响 Agent 主循环：
 * - `PreToolUse` 永远输出 `{"decision": "allow"}`
 * - 其余钩子永远输出 `{}`
 */

import {
  closeSync,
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
  writeFileSync,
} from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION = 2
const REMOTE_STALE_MS = 30 * 60_000
const TMP_STALE_MS = 10 * 60_000
const MAX_TRANSCRIPT_BYTES = 512 * 1024
const TOOL_DETAIL_MAX = 120
const HOST = hostname()

const PATH_LIKE_KEY =
  /^(toolSummary|path|file_?path|dir_?path|CommandLine|command|cmd|pattern|query|url|skill|prompt|Role|Description)$/i

function warn(message) {
  if (process.env.AGY_SESSION_HEARTBEAT_DEBUG !== '1') return
  process.stderr.write(`[agy-session-heartbeat] ${message}\n`)
}

export function safeSessionId(raw) {
  const id = String(raw || '').replace(/[^A-Za-z0-9._-]/g, '_')
  return id || 'session'
}

export function normalizeTitleText(raw) {
  if (typeof raw !== 'string') return null
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  const body = (match ? match[1] : raw)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!body) return null
  return body.length > 120 ? `${body.slice(0, 120).trimEnd()}…` : body
}

export function summarizeToolArgs(args) {
  if (typeof args !== 'object' || args === null) return null
  let fallback = null
  const preferredKeys = [
    'toolSummary',
    'Path',
    'path',
    'CommandLine',
    'command',
    'query',
    'pattern',
    'Role',
    'Description',
    'Prompt',
  ]
  for (const key of preferredKeys) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      const cleaned = args[key].replace(/^"+|"+$/g, '').replace(/\s+/g, ' ').trim()
      if (cleaned) {
        return cleaned.length > TOOL_DETAIL_MAX ? `${cleaned.slice(0, TOOL_DETAIL_MAX)}…` : cleaned
      }
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string' || !value.trim()) continue
    const text = value.replace(/^"+|"+$/g, '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    const clamped = text.length > TOOL_DETAIL_MAX ? `${text.slice(0, TOOL_DETAIL_MAX)}…` : text
    if (PATH_LIKE_KEY.test(key)) return clamped
    if (fallback === null) fallback = clamped
  }
  return fallback
}

/**
 * 从 hook 输入的 transcriptPath 或 artifactDirectoryPath 反推 agy home 目录；
 * 例如 `/home/user/.gemini/antigravity-cli/brain/<id>/...` -> `/home/user/.gemini/antigravity-cli`。
 */
export function resolveAgyHome(payload = {}) {
  if (process.env.AGY_HOME && process.env.AGY_HOME.trim()) {
    const envHome = process.env.AGY_HOME.trim()
    return envHome.startsWith('~') ? join(homedir(), envHome.slice(1)) : resolve(envHome)
  }
  const candidates = [payload.transcriptPath, payload.artifactDirectoryPath]
  const marker = `${sep}brain${sep}`
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const idx = raw.indexOf(marker)
    if (idx > 0) return raw.slice(0, idx)
  }
  return join(homedir(), '.gemini', 'antigravity-cli')
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

function readProcEnvironValue(pid, key) {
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
    // ignore
  }
  return null
}

/**
 * 解析当前会话对应的长生命周期 agy 宿主进程 PID 与 TMUX_PANE：
 * 1. 优先从 /proc 扫描持有 `<agyHome>/presence/<conversationId>.lock` 的进程；
 * 2. 回退到沿着 ppid 链向上查找名为 `agy` 的父进程，或使用 `process.ppid`。
 */
export function resolveHostProcessInfo(agyHome, conversationId) {
  const lockFile = join(agyHome, 'presence', `${conversationId}.lock`)
  if (existsSync(lockFile)) {
    try {
      const entries = readdirSync('/proc')
      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue
        const pid = Number(entry)
        if (pid <= 0 || pid === process.pid) continue
        let fds
        try {
          fds = readdirSync(`/proc/${pid}/fd`)
        } catch {
          continue
        }
        for (const fd of fds) {
          try {
            if (readlinkSync(`/proc/${pid}/fd/${fd}`) === lockFile) {
              return {
                pid,
                tmuxPane: process.env.TMUX_PANE || readProcEnvironValue(pid, 'TMUX_PANE') || null,
              }
            }
          } catch {
            continue
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // 回退：检查父进程链（hook 由 sh -c 启动，其父进程或祖父进程为 agy）
  let cursor = process.ppid
  for (let depth = 0; depth < 4 && cursor > 1; depth++) {
    try {
      const statText = readFileSync(`/proc/${cursor}/stat`, 'utf8')
      const commMatch = statText.match(/^\d+\s+\(([^)]+)\)\s+[A-Z]\s+(\d+)/)
      if (commMatch) {
        const comm = commMatch[1]
        const nextPpid = Number(commMatch[2])
        if (comm === 'agy' || comm.startsWith('antigravity')) {
          return {
            pid: cursor,
            tmuxPane: process.env.TMUX_PANE || readProcEnvironValue(cursor, 'TMUX_PANE') || null,
          }
        }
        cursor = nextPpid
      } else {
        break
      }
    } catch {
      break
    }
  }

  return {
    pid: process.ppid,
    tmuxPane: process.env.TMUX_PANE || readProcEnvironValue(process.ppid, 'TMUX_PANE') || null,
  }
}

export function parseBeatFile(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/** 清扫同机死进程、跨机过期条目与残留 .tmp 文件。 */
export function sweepStaleHeartbeats(dir, ownFile) {
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  const now = Date.now()
  for (const name of names) {
    const path = join(dir, name)
    if (path === ownFile) continue

    let age = Number.POSITIVE_INFINITY
    try {
      age = now - statSync(path).mtimeMs
    } catch {
      continue
    }

    if (name.endsWith('.tmp')) {
      if (age > TMP_STALE_MS) rmSync(path, { force: true })
      continue
    }
    if (!name.endsWith('.json')) continue

    const beat = parseBeatFile(path)
    if (!beat) {
      if (age > REMOTE_STALE_MS) rmSync(path, { force: true })
      continue
    }

    const updatedAt = typeof beat.updatedAt === 'number' ? beat.updatedAt : 0
    if (beat.host === HOST && typeof beat.pid === 'number') {
      if (!isProcessAlive(beat.pid) || now - updatedAt > REMOTE_STALE_MS) {
        rmSync(path, { force: true })
      }
      continue
    }
    if (now - updatedAt > REMOTE_STALE_MS) rmSync(path, { force: true })
  }
}

function readTranscriptWindow(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return ''
  let st
  try {
    st = statSync(transcriptPath)
  } catch {
    return ''
  }
  let fd = null
  try {
    if (st.size <= MAX_TRANSCRIPT_BYTES) {
      return readFileSync(transcriptPath, 'utf8')
    }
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
    return (
      (firstNewline > 0 ? headText.slice(0, firstNewline) : headText) +
      '\n' +
      (tailStart >= 0 ? tailText.slice(tailStart + 1) : tailText)
    )
  } catch {
    return ''
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

export function summarizeTranscriptText(jsonlText) {
  let firstMessage = null
  let latestMessage = null
  let completedTurns = 0
  let model = null
  let startedAt = null
  let input = 0
  let output = 0
  let cacheRead = 0
  let contextTokens = null
  let lastStepOutputTokens = 0
  let lastStepInputTokens = 0
  let lastOutputTps = null
  let prevStepTimeMs = null

  if (!jsonlText) {
    return {
      firstMessage,
      latestMessage,
      completedTurns,
      model,
      startedAt,
      lastStepInputTokens,
      lastStepOutputTokens,
      lastOutputTps,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, contextTokens: null },
    }
  }

  for (const rawLine of jsonlText.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const createdAtMs = typeof row.created_at === 'string' ? Date.parse(row.created_at) : Number.NaN
    if (Number.isFinite(createdAtMs)) {
      if (startedAt === null) startedAt = createdAtMs
    }

    if (row.type === 'USER_INPUT') {
      const text = normalizeTitleText(row.content)
      if (text) {
        if (!firstMessage) firstMessage = text
        latestMessage = text
      }
      completedTurns += 1
    }

    if (typeof row.model === 'string' && row.model.trim()) {
      model = row.model.trim()
    }

    const uIn = typeof row.input_tokens === 'number' && Number.isFinite(row.input_tokens) ? row.input_tokens : 0
    const uOut = typeof row.output_tokens === 'number' && Number.isFinite(row.output_tokens) ? row.output_tokens : 0
    const uCr =
      typeof row.cache_read_tokens === 'number' && Number.isFinite(row.cache_read_tokens)
        ? row.cache_read_tokens
        : 0

    if (uIn > 0 || uOut > 0 || uCr > 0) {
      input += uIn
      output += uOut
      cacheRead += uCr
      lastStepInputTokens = uIn + uCr
      lastStepOutputTokens = uOut
      contextTokens = uIn + uCr + uOut
      if (uOut > 0 && Number.isFinite(createdAtMs) && prevStepTimeMs && createdAtMs > prevStepTimeMs) {
        const deltaSec = (createdAtMs - prevStepTimeMs) / 1000
        if (deltaSec >= 0.2 && deltaSec <= 120) {
          lastOutputTps = Math.round((uOut / deltaSec) * 10) / 10
        }
      }
    }

    if (Number.isFinite(createdAtMs)) {
      prevStepTimeMs = createdAtMs
    }
  }

  return {
    firstMessage,
    latestMessage: latestMessage ?? firstMessage,
    completedTurns,
    model,
    startedAt,
    lastStepInputTokens,
    lastStepOutputTokens,
    lastOutputTps,
    tokens: {
      input,
      output,
      cacheRead,
      cacheWrite: 0,
      total: input + output + cacheRead,
      contextTokens,
    },
  }
}

/**
 * 根据 Hook 输入载荷、历史心跳与 transcript 摘要构建最新的 v2 Heartbeat 对象。
 */
export function buildHeartbeatFromHookPayload(payload, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const agyHome = options.agyHome || resolveAgyHome(payload)
  const conversationId = String(payload.conversationId || 'unknown')
  const transcriptPath =
    typeof payload.transcriptPath === 'string' && payload.transcriptPath.trim()
      ? payload.transcriptPath.trim()
      : join(agyHome, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl')

  const previous = options.previousBeat || null
  const transcriptText =
    typeof options.transcriptText === 'string'
      ? options.transcriptText
      : readTranscriptWindow(transcriptPath)
  const summary = summarizeTranscriptText(transcriptText)

  const hostInfo = options.hostInfo || resolveHostProcessInfo(agyHome, conversationId)
  const userInputFromHook = normalizeTitleText(payload.lastUserInput)

  const firstMessage =
    summary.firstMessage ??
    previous?.firstMessage ??
    userInputFromHook ??
    null
  const latestMessage =
    userInputFromHook ??
    summary.latestMessage ??
    previous?.latestMessage ??
    firstMessage

  const rawModel =
    summary.model ??
    (typeof payload.modelName === 'string' && payload.modelName !== 'auto' ? payload.modelName : null) ??
    previous?.model ??
    (typeof payload.modelName === 'string' ? payload.modelName : null)
  const model = rawModel
    ? rawModel.includes('/')
      ? rawModel
      : `google/${rawModel}`
    : null

  const cwd =
    (typeof payload.cwd === 'string' && payload.cwd.trim()) ||
    (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string'
      ? payload.workspacePaths[0]
      : '') ||
    previous?.cwd ||
    process.cwd()

  const eventName = String(payload.hookEventName || 'SessionStart')
  let status = 'running'
  let phase = {
    category: 'wait',
    substate: 'wait_llm',
    since: now,
  }

  if (eventName === 'SessionStart') {
    status = 'idle'
    phase = {
      category: 'wait',
      substate: 'wait_user',
      since: now,
      interactionKind: 'idle',
    }
  } else if (eventName === 'PreInvocation') {
    status = 'running'
    phase = {
      category: 'wait',
      substate: 'wait_llm',
      since: now,
    }
  } else if (eventName === 'PreToolUse') {
    status = 'running'
    const toolCall = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : {}
    const toolName = typeof toolCall.name === 'string' && toolCall.name ? toolCall.name : 'tool'
    const toolDetail = summarizeToolArgs(toolCall.args)
    if (toolName === 'ask_question') {
      phase = {
        category: 'wait',
        substate: 'wait_user',
        since: now,
        toolName,
        ...(toolDetail ? { toolDetail } : {}),
        interactionKind: 'select',
      }
    } else {
      phase = {
        category: 'wait',
        substate: 'wait_tool',
        since: now,
        toolName,
        ...(toolDetail ? { toolDetail } : {}),
      }
    }
  } else if (eventName === 'PostToolUse') {
    status = 'running'
    phase = {
      category: 'wait',
      substate: 'wait_llm',
      since: now,
    }
  } else if (eventName === 'PostInvocation') {
    status = 'running'
    phase = {
      category: 'output',
      substate: 'talking',
      since: now,
      metrics: {
        inputTokens: summary.lastStepInputTokens || summary.tokens.contextTokens || summary.tokens.input,
        outputTps: summary.lastOutputTps,
        streamingOutputTokens: summary.lastStepOutputTokens,
      },
    }
  } else if (eventName === 'Stop') {
    status = 'idle'
    phase = {
      category: 'wait',
      substate: 'wait_user',
      since: now,
      interactionKind: 'idle',
    }
  }

  const startedAt =
    summary.startedAt ??
    previous?.startedAt ??
    now

  return {
    version: VERSION,
    host: HOST,
    pid: hostInfo.pid,
    sessionId: conversationId,
    sessionFile: existsSync(transcriptPath) ? transcriptPath : previous?.sessionFile ?? transcriptPath,
    parentSessionFile: previous?.parentSessionFile ?? null,
    tmuxPane: hostInfo.tmuxPane ?? previous?.tmuxPane ?? null,
    cwd,
    name: previous?.name ?? null,
    firstMessage,
    latestMessage,
    mode: previous?.mode ?? 'auto',
    model,
    status,
    startedAt,
    updatedAt: now,
    completedTurns: Math.max(summary.completedTurns, previous?.completedTurns ?? 0, userInputFromHook ? 1 : 0),
    tokens:
      summary.tokens.total > 0 || !previous?.tokens
        ? summary.tokens
        : previous.tokens,
    phase,
  }
}

export function handleHookPayload(payload, options = {}) {
  const agyHome = options.agyHome || resolveAgyHome(payload)
  const conversationId = String(payload?.conversationId || '')
  if (conversationId) {
    const dir = join(agyHome, 'state', 'running-sessions')
    const file = join(dir, `${safeSessionId(conversationId)}.json`)
    const previousBeat = parseBeatFile(file)

    if (payload.hookEventName === 'SessionStart') {
      sweepStaleHeartbeats(dir, file)
    }

    const beat = buildHeartbeatFromHookPayload(payload, {
      ...options,
      agyHome,
      previousBeat,
    })

    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, `${JSON.stringify(beat, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
    } catch (error) {
      warn(error instanceof Error ? error.message : String(error))
    }
  }

  if (payload?.hookEventName === 'PreToolUse') {
    return { decision: 'allow' }
  }
  return {}
}

async function readStdinJson() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

async function main() {
  let payload = {}
  try {
    payload = await readStdinJson()
  } catch (error) {
    warn(`stdin JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`)
  }
  let response = {}
  try {
    response = handleHookPayload(payload)
  } catch (error) {
    warn(`写心跳失败: ${error instanceof Error ? error.message : String(error)}`)
    response = payload?.hookEventName === 'PreToolUse' ? { decision: 'allow' } : {}
  }
  process.stdout.write(`${JSON.stringify(response)}\n`)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main()
}
