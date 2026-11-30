import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname, homedir } from 'node:os'
import { join, sep } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

/**
 * Pi 会话心跳（v2）。
 *
 * pi 本身不维护跨进程的会话注册表：运行态只存在于进程内存里，磁盘上只有结束
 * 后也一样的 jsonl。本扩展把运行态落成每会话一个 JSON 文件，位置固定为
 *
 *   <pi home>/state/running-sessions/<sessionId>.json
 *
 * pi-web 等旁路进程按目录读取，就能看到 TUI、pi-web、SDK 起的会话。
 * 每个文件带 host 与 pid，读取方据此判断进程是否还活着；扩展自己也在每次
 * session_start 时清扫一遍同机的死进程残留。
 *
 * v2 新增遥测（向后兼容 v1 字段）：
 * - latestMessage：最近一条用户意图摘要
 * - completedTurns：已完成的对话轮次
 * - tokens：累计输入/输出/缓存/总 Token 与当前上下文窗口占用
 * - phase：output(thinking | talking | tool_calling) | wait(wait_tool | wait_user | wait_llm)
 *   在 output 状态下附带 inputTokens / outputTps / streamingOutputTokens（节流 800ms 刷新）
 *
 * 心跳是旁路信息，任何读写失败都不影响会话本身。
 */

const VERSION = 2
const BEAT_MS = 15_000
/** 流式输出期间写心跳文件的节流周期：既让观察台看到实时 TPS，又不高频刷磁盘。 */
const STREAM_WRITE_THROTTLE_MS = 800
/** 同机进程已消失就立即删除；跨机或无法解析时按年龄兜底。 */
const REMOTE_STALE_MS = 30 * 60_000
/** 写临时文件时进程被强杀会留下未 rename 的碎片。 */
const TMP_STALE_MS = 10 * 60_000
const HOST = hostname()

type SessionStatus = 'idle' | 'running'

export type HeartbeatPhase =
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

export interface HeartbeatTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  contextTokens: number | null
}

interface Heartbeat {
  version: number
  host: string
  pid: number
  sessionId: string
  sessionFile: string | null
  parentSessionFile: string | null
  tmuxPane: string | null
  cwd: string
  name: string | null
  firstMessage: string | null
  latestMessage: string | null
  mode: string
  model: string | null
  status: SessionStatus
  startedAt: number
  updatedAt: number
  completedTurns: number
  tokens: HeartbeatTokens
  phase: HeartbeatPhase
}

const CJK_PATTERN = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}\uac00-\ud7af]/u

function estimateChunkTokens(text: string): number {
  let cjk = 0
  let rest = 0
  for (const ch of text) {
    if (CJK_PATTERN.test(ch)) cjk++
    else rest++
  }
  return cjk + rest / 4
}

const TOOL_DETAIL_MAX = 120
const PATH_LIKE_KEY = /^(path|file_?path|dir_?path|command|cmd|pattern|query|url|skill|prompt)$/i

function summarizeToolArgs(args: unknown): string | null {
  if (typeof args !== 'object' || args === null) return null
  let fallback: string | null = null
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string' || !value.trim()) continue
    const text = value.replace(/\s+/g, ' ').trim()
    const clamped = text.length > TOOL_DETAIL_MAX ? `${text.slice(0, TOOL_DETAIL_MAX)}…` : text
    if (PATH_LIKE_KEY.test(key)) return clamped
    fallback ??= clamped
  }
  return fallback
}

/** 从 <home>/sessions/<project> 反推 home；自定义会话目录退回环境变量与默认值。 */
function resolveHome(sessionDir: string): string {
  const trimmed = sessionDir.replace(/[\\/]+$/, '')
  const at = trimmed.lastIndexOf(`${sep}sessions${sep}`)
  if (at > 0) return trimmed.slice(0, at)

  const bare = `${sep}sessions`
  if (trimmed.endsWith(bare) && trimmed.length > bare.length) {
    return trimmed.slice(0, -bare.length)
  }

  const env = process.env.PI_CODING_AGENT_DIR
  if (env) return env.startsWith('~') ? join(homedir(), env.slice(1)) : env
  return join(homedir(), '.pi', 'agent')
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM 说明进程存在但不属于当前用户。
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function parseBeat(path: string): Partial<Heartbeat> | null {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return value && typeof value === 'object' ? (value as Partial<Heartbeat>) : null
  } catch {
    return null
  }
}

/** 清掉同机死进程、跨机过期条目和残留临时文件；正在写的文件由调用方排除。 */
function sweep(dir: string, ownFile: string): void {
  let names: string[]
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

    const beat = parseBeat(path)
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

function safeSessionId(raw: string): string {
  const id = raw.replace(/[^A-Za-z0-9._-]/g, '_')
  return id || 'session'
}

function normalizeTitleText(raw: string): string | null {
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (!compact) return null
  return compact.length > 120 ? `${compact.slice(0, 120).trimEnd()}…` : compact
}

function extractUserText(content: unknown): string | null {
  if (typeof content === 'string') return normalizeTitleText(content)
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const item of content) {
    if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
      const text = (item as { text?: unknown }).text
      if (typeof text === 'string' && text.trim()) parts.push(text.trim())
    }
  }
  return normalizeTitleText(parts.join(' '))
}

interface SessionSummarySnapshot {
  firstMessage: string | null
  latestMessage: string | null
  completedTurns: number
  tokens: HeartbeatTokens
}

function summarizeSessionEntries(ctx: ExtensionContext): SessionSummarySnapshot {
  let firstMessage: string | null = null
  let latestMessage: string | null = null
  let completedTurns = 0
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let total = 0
  let lastContextTokens: number | null = null

  try {
    const contextUsage = ctx.getContextUsage?.()
    if (contextUsage && typeof contextUsage.tokens === 'number' && Number.isFinite(contextUsage.tokens)) {
      lastContextTokens = contextUsage.tokens
    }
  } catch {
    /* ignore */
  }

  try {
    let hasAssistantInTurn = false
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== 'message') continue
      const message = (entry as { message?: { role?: unknown; content?: unknown; usage?: unknown } }).message
      if (!message) continue
      if (message.role === 'user') {
        if (hasAssistantInTurn) {
          completedTurns += 1
          hasAssistantInTurn = false
        }
        const text = extractUserText(message.content)
        if (text) {
          if (!firstMessage) firstMessage = text
          latestMessage = text
        }
      } else if (message.role === 'assistant') {
        hasAssistantInTurn = true
        const usage = message.usage as
          | { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number }
          | undefined
        if (usage && typeof usage === 'object') {
          const uIn = typeof usage.input === 'number' && Number.isFinite(usage.input) ? usage.input : 0
          const uOut = typeof usage.output === 'number' && Number.isFinite(usage.output) ? usage.output : 0
          const uCr = typeof usage.cacheRead === 'number' && Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0
          const uCw = typeof usage.cacheWrite === 'number' && Number.isFinite(usage.cacheWrite) ? usage.cacheWrite : 0
          const uTot =
            typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0
              ? usage.totalTokens
              : uIn + uOut + uCr + uCw
          input += uIn
          output += uOut
          cacheRead += uCr
          cacheWrite += uCw
          total += uTot
          if (uIn + uCr + uCw > 0) {
            lastContextTokens = uIn + uCr + uCw
          }
        }
      }
    }
    if (hasAssistantInTurn && ctx.isIdle()) {
      completedTurns += 1
    }
  } catch {
    // 心跳是旁路信息，读取失败不影响会话本身。
  }

  return {
    firstMessage,
    latestMessage: latestMessage ?? firstMessage,
    completedTurns,
    tokens: {
      input,
      output,
      cacheRead,
      cacheWrite,
      total,
      contextTokens: lastContextTokens,
    },
  }
}

export default function sessionHeartbeat(pi: ExtensionAPI) {
  let dir: string | null = null
  let file: string | null = null
  let beat: Heartbeat | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let throttleTimer: ReturnType<typeof setTimeout> | null = null
  let lastWriteAt = 0
  let exitHook: (() => void) | null = null
  let warned = false

  // 流式 TPS 与活跃工具追踪
  let streamStartedAt: number | null = null
  let streamingOutputTokens = 0
  let currentToolCallName: string | null = null
  const activeTools = new Map<string, { name: string; detail: string | null; startedAt: number }>()

  function warn(message: string): void {
    if (warned || process.env.PI_SESSION_HEARTBEAT_DEBUG !== '1') return
    warned = true
    process.stderr.write(`[session-heartbeat] ${message}\n`)
  }

  function write(): void {
    if (throttleTimer) {
      clearTimeout(throttleTimer)
      throttleTimer = null
    }
    if (!dir || !file || !beat) return
    const now = Date.now()
    lastWriteAt = now
    const payload: Heartbeat = {
      ...beat,
      sessionFile: beat.sessionFile,
      updatedAt: now,
    }
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
      beat = payload
    } catch (error) {
      // 目录只读、磁盘满等情况下放弃心跳，不影响会话。
      warn(error instanceof Error ? error.message : String(error))
    }
  }

  function scheduleThrottledWrite(): void {
    const elapsed = Date.now() - lastWriteAt
    if (elapsed >= STREAM_WRITE_THROTTLE_MS) {
      write()
      return
    }
    if (throttleTimer) return
    throttleTimer = setTimeout(() => {
      throttleTimer = null
      write()
    }, STREAM_WRITE_THROTTLE_MS - elapsed)
    throttleTimer.unref?.()
  }

  /** 只删除本进程写下的文件：同一 session 可能已被另一个进程接管。 */
  function removeOwnFile(): void {
    if (!file) return
    const current = parseBeat(file)
    if (current?.host === HOST && current.pid === process.pid) {
      try {
        unlinkSync(file)
      } catch {
        // 已被清扫或不存在。
      }
    }
    file = null
  }

  function stop(): void {
    if (timer) clearInterval(timer)
    timer = null
    if (throttleTimer) clearTimeout(throttleTimer)
    throttleTimer = null
    if (exitHook) {
      process.off('exit', exitHook)
      exitHook = null
    }
  }

  function currentInputTokens(): number {
    if (!beat) return 0
    return beat.tokens.contextTokens ?? beat.tokens.input
  }

  function computeOutputTps(now: number): number | null {
    if (streamStartedAt === null || streamingOutputTokens <= 0) return null
    const elapsedSec = (now - streamStartedAt) / 1000
    if (elapsedSec < 0.4) return null
    return Math.round((streamingOutputTokens / elapsedSec) * 10) / 10
  }

  function refreshFromContext(ctx: ExtensionContext): void {
    if (!beat) return
    const summary = summarizeSessionEntries(ctx)
    const nextFile = ctx.sessionManager.getSessionFile() ?? beat.sessionFile
    beat = {
      ...beat,
      sessionFile: nextFile,
      firstMessage: summary.firstMessage ?? beat.firstMessage,
      latestMessage: summary.latestMessage ?? beat.latestMessage ?? summary.firstMessage ?? beat.firstMessage,
      completedTurns: summary.completedTurns,
      tokens: summary.tokens,
    }
  }

  function start(ctx: ExtensionContext): void {
    stop()

    const sessionFile = ctx.sessionManager.getSessionFile() ?? null
    const header = ctx.sessionManager.getHeader()
    const sessionId = ctx.sessionManager.getSessionId()
    const home = resolveHome(ctx.sessionManager.getSessionDir())
    dir = join(home, 'state', 'running-sessions')
    file = join(dir, `${safeSessionId(sessionId)}.json`)
    sweep(dir, file)

    const headerStarted = header?.timestamp ? Date.parse(header.timestamp) : Number.NaN
    const now = Date.now()
    const isIdle = ctx.isIdle()
    const summary = summarizeSessionEntries(ctx)
    beat = {
      version: VERSION,
      host: HOST,
      pid: process.pid,
      sessionId,
      sessionFile,
      parentSessionFile: header?.parentSession ?? null,
      tmuxPane: process.env.TMUX_PANE || null,
      cwd: ctx.cwd,
      name: ctx.sessionManager.getSessionName() ?? null,
      firstMessage: summary.firstMessage,
      latestMessage: summary.latestMessage,
      mode: ctx.mode,
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      status: isIdle ? 'idle' : 'running',
      startedAt: Number.isFinite(headerStarted) ? headerStarted : now,
      updatedAt: now,
      completedTurns: summary.completedTurns,
      tokens: summary.tokens,
      phase: isIdle
        ? { category: 'wait', substate: 'wait_user', since: now, interactionKind: 'idle' }
        : { category: 'wait', substate: 'wait_llm', since: now },
    }

    write()
    timer = setInterval(write, BEAT_MS)
    timer.unref?.()

    exitHook = () => removeOwnFile()
    process.once('exit', exitHook)
  }

  pi.on('session_start', async (_event, ctx) => start(ctx))

  pi.on('session_shutdown', async () => {
    stop()
    removeOwnFile()
    beat = null
  })

  pi.on('before_agent_start', async (event, ctx) => {
    if (!beat) start(ctx)
    if (!beat) return
    const fromEvent =
      event.messageType === 'user' && typeof event.prompt === 'string'
        ? normalizeTitleText(event.prompt)
        : null
    refreshFromContext(ctx)
    if (fromEvent) {
      if (!beat.firstMessage) beat.firstMessage = fromEvent
      beat.latestMessage = fromEvent
    }
    write()
  })

  pi.on('agent_start', async (_event, ctx) => {
    if (!beat) start(ctx)
    if (!beat) return
    streamStartedAt = null
    streamingOutputTokens = 0
    currentToolCallName = null
    activeTools.clear()
    refreshFromContext(ctx)
    const now = Date.now()
    beat = {
      ...beat,
      status: 'running',
      phase: { category: 'wait', substate: 'wait_llm', since: now },
    }
    write()
  })

  pi.on('message_start', async (event, ctx) => {
    if (!beat) return
    const role = (event.message as { role?: string } | undefined)?.role
    if (role === 'user') {
      refreshFromContext(ctx)
      write()
    } else if (role === 'assistant') {
      streamStartedAt = null
      streamingOutputTokens = 0
      currentToolCallName = null
    }
  })

  pi.on('message_update', async (event) => {
    if (!beat) return
    const assistant = event.assistantMessageEvent
    if (!assistant) return
    const now = Date.now()
    let nextSubstate: 'thinking' | 'talking' | 'tool_calling' | null = null

    if (assistant.type === 'thinking_start' || assistant.type === 'thinking_delta') {
      nextSubstate = 'thinking'
      if (assistant.type === 'thinking_delta' && typeof assistant.delta === 'string') {
        streamStartedAt ??= now
        streamingOutputTokens += estimateChunkTokens(assistant.delta)
      }
    } else if (assistant.type === 'text_start' || assistant.type === 'text_delta') {
      nextSubstate = 'talking'
      if (assistant.type === 'text_delta' && typeof assistant.delta === 'string') {
        streamStartedAt ??= now
        streamingOutputTokens += estimateChunkTokens(assistant.delta)
      }
    } else if (assistant.type === 'toolcall_start' || assistant.type === 'toolcall_delta' || assistant.type === 'toolcall_end') {
      nextSubstate = 'tool_calling'
      if (assistant.type === 'toolcall_delta' && typeof assistant.delta === 'string') {
        streamStartedAt ??= now
        streamingOutputTokens += estimateChunkTokens(assistant.delta)
      }
      if (assistant.type === 'toolcall_end' && assistant.toolCall?.name) {
        currentToolCallName = assistant.toolCall.name
      } else {
        const blocks = assistant.partial?.content
        if (Array.isArray(blocks)) {
          for (let i = blocks.length - 1; i >= 0; i--) {
            const b = blocks[i] as { type?: string; name?: string }
            if (b && b.type === 'toolCall' && typeof b.name === 'string' && b.name) {
              currentToolCallName = b.name
              break
            }
          }
        }
      }
    }

    if (!nextSubstate) return
    const substateChanged =
      beat.phase.category !== 'output' || beat.phase.substate !== nextSubstate
    const since = substateChanged ? now : beat.phase.since
    beat = {
      ...beat,
      status: 'running',
      phase: {
        category: 'output',
        substate: nextSubstate,
        since,
        ...(nextSubstate === 'tool_calling' && currentToolCallName ? { toolName: currentToolCallName } : {}),
        metrics: {
          inputTokens: currentInputTokens(),
          outputTps: computeOutputTps(now),
          streamingOutputTokens: Math.round(streamingOutputTokens),
        },
      },
    }
    if (substateChanged) write()
    else scheduleThrottledWrite()
  })

  pi.on('message_end', async (_event, ctx) => {
    if (!beat) return
    streamStartedAt = null
    streamingOutputTokens = 0
    currentToolCallName = null
    refreshFromContext(ctx)
  })

  pi.on('tool_execution_start', async (event) => {
    if (!beat) return
    const now = Date.now()
    const id = event.toolCallId || event.toolName
    const detail = summarizeToolArgs(event.args)
    activeTools.set(id, { name: event.toolName, detail, startedAt: now })
    const [first] = activeTools.values()
    beat = {
      ...beat,
      status: 'running',
      phase: {
        category: 'wait',
        substate: 'wait_tool',
        since: first?.startedAt ?? now,
        toolName: first?.name ?? event.toolName,
        toolDetail: first?.detail ?? detail,
      },
    }
    write()
  })

  pi.on('tool_execution_end', async (event) => {
    if (!beat) return
    const id = event.toolCallId || event.toolName
    if (!activeTools.delete(id)) {
      for (const [k, v] of activeTools) {
        if (v.name === event.toolName) {
          activeTools.delete(k)
          break
        }
      }
    }
    const now = Date.now()
    const [remaining] = activeTools.values()
    if (remaining) {
      beat = {
        ...beat,
        status: 'running',
        phase: {
          category: 'wait',
          substate: 'wait_tool',
          since: remaining.startedAt,
          toolName: remaining.name,
          toolDetail: remaining.detail,
        },
      }
    } else {
      beat = {
        ...beat,
        status: 'running',
        phase: {
          category: 'wait',
          substate: 'wait_llm',
          since: now,
        },
      }
    }
    write()
  })

  pi.on('ui_prompt_start', async (event) => {
    if (!beat) return
    const now = Date.now()
    beat = {
      ...beat,
      phase: {
        category: 'wait',
        substate: 'wait_user',
        since: now,
        interactionKind: event.kind,
      },
    }
    write()
  })

  pi.on('ui_prompt_end', async () => {
    if (!beat) return
    const now = Date.now()
    const [tool] = activeTools.values()
    beat = {
      ...beat,
      phase:
        beat.status === 'running'
          ? tool
            ? {
                category: 'wait',
                substate: 'wait_tool',
                since: tool.startedAt,
                toolName: tool.name,
                toolDetail: tool.detail,
              }
            : { category: 'wait', substate: 'wait_llm', since: now }
          : { category: 'wait', substate: 'wait_user', since: now, interactionKind: 'idle' },
    }
    write()
  })

  pi.on('turn_end', async (_event, ctx) => {
    if (!beat) return
    refreshFromContext(ctx)
    write()
  })

  pi.on('agent_settled', async (_event, ctx) => {
    if (!beat) return
    streamStartedAt = null
    streamingOutputTokens = 0
    currentToolCallName = null
    activeTools.clear()
    refreshFromContext(ctx)
    const now = Date.now()
    beat = {
      ...beat,
      status: 'idle',
      phase: {
        category: 'wait',
        substate: 'wait_user',
        since: now,
        interactionKind: 'idle',
      },
    }
    write()
  })

  pi.on('session_info_changed', async (event) => {
    if (!beat) return
    beat = { ...beat, name: event.name ?? null }
    write()
  })

  pi.on('model_select', async (_event, ctx) => {
    if (!beat) return
    beat = { ...beat, model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null }
    write()
  })
}
