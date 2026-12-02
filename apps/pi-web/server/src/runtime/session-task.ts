import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ResourceEngineError } from '@ursi/resource-engine'
import { listAgentProfiles, THINKING_LEVELS as AGENT_THINKING_LEVELS, type AgentProfile } from '../config/agents.ts'
import { profileRevisionOf } from '../config/registry.ts'
import { MAX_TASKS as MAX_TASKS_VALUE, TASK_TIMEOUT_MS } from '../config.ts'
import { detachRuntime, syncRuntime, transition } from '../sessions/registry.ts'
import { HomeError } from '../shared/pi-home.ts'
import { getResourceEngine, resolvePiCwdUri, resolveRemotePiHome, shellQuote } from './remote.ts'

/**
 * 一次性无头任务：本机（file://）与远程（ssh://）统一经 `@ursi/resource-engine.spawn`
 * 以非 PTY 流式管道执行 `pi -p --mode json`，跑完即释放，支持实时进度与主动中止。
 */

export const THINKING_LEVELS = AGENT_THINKING_LEVELS
export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

export type TaskState = 'running' | 'done' | 'error' | 'cancelled'

export interface SessionTask {
  sessionId: string
  /** agent 身份 = 这份 pi home 在清单里的 name。 */
  agent: string
  home: string
  /** 本次按其定义执行的 subagent（agents/<name>.md）；空表示普通主会话。 */
  subagent: string | null
  instruct: string
  cwd: string
  state: TaskState
  startedAt: number
  finishedAt: number | null
  /** 成功时的最后一条助手文本。 */
  answer: string | null
  /** 失败时的错误说明。 */
  error: string | null
  /** 会话文件（相对 home 或绝对路径），由远端/本机 pi 进程决定。 */
  sessionFile: string | null
  /** 运行中累计的助手文本长度，用于观察进度。 */
  textLength: number
}

export interface StartOptions {
  agent: string
  home: string
  subagent: string | null
  instruct: string
  cwd?: string
  model?: string
  thinkingLevel?: string
}

const MAX_TASKS = MAX_TASKS_VALUE
const DEFAULT_TIMEOUT_MS = TASK_TIMEOUT_MS
const piBin = (): string => process.env.PI_BIN?.trim() || 'pi'

/** 运行中的活跃任务表：完成后即从表内摘除，不留内存历史堆积。 */
const tasks = new Map<string, SessionTask>()
/** 运行中的会话取消句柄。 */
const live = new Map<string, { abort: () => void }>()

export function normalizeThinkingLevel(raw: string | null | undefined): ThinkingLevel | null {
  if (!raw) return null
  if (!(THINKING_LEVELS as readonly string[]).includes(raw)) {
    throw new HomeError(
      `thinkingLevel 只能是 ${THINKING_LEVELS.join(' / ')}，收到 ${raw}`,
      400,
      'invalid_request',
    )
  }
  return raw as ThinkingLevel
}

/** 找一个 subagent 定义：先按文件名，再按 frontmatter 的 name（都不区分大小写）。 */
export function resolveSubagent(home: string, name: string): AgentProfile {
  const wanted = name.trim().toLowerCase()
  const profiles = listAgentProfiles(home)
  const found = profiles.find(
    (p) => p.file.replace(/\.md$/i, '').toLowerCase() === wanted || p.name.toLowerCase() === wanted,
  )
  if (!found) {
    const known = profiles.map((p) => p.file.replace(/\.md$/i, ''))
    throw new HomeError(
      `该 pi home 里没有这个 subagent：${name}${known.length ? `（可选：${known.join('、')}）` : '（agents/ 目录为空）'}`,
      404,
      'subagent_not_found',
    )
  }
  return found
}

/** 从 subagent 定义的 frontmatter 取一个标量值（extraKeys 是 "key: value" 原样行）。 */
export function subagentScalar(profile: AgentProfile, key: string): string | null {
  for (const line of profile.extraKeys) {
    const m = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line.trim())
    if (m && m[1].toLowerCase() === key.toLowerCase()) {
      return m[2].replace(/^["']|["']$/g, '').trim() || null
    }
  }
  return null
}

/** subagent 的 `tools:` 是逗号分隔的工具名；空值或 "none" 表示不给工具。 */
export function parseSubagentTools(raw: string | null): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name && name.toLowerCase() !== 'none')
}

export function taskCapacity(): { running: number; limit: number } {
  return { running: tasks.size, limit: MAX_TASKS }
}

function extractTextFromMessage(message: unknown): string | null {
  if (!message || typeof message !== 'object') return null
  const msg = message as { role?: unknown; content?: unknown }
  if (msg.role !== 'assistant') return null
  if (typeof msg.content === 'string') return msg.content
  if (!Array.isArray(msg.content)) return null
  const parts: string[] = []
  for (const item of msg.content) {
    if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
      const t = (item as { text?: unknown }).text
      if (typeof t === 'string') parts.push(t)
    }
  }
  return parts.length > 0 ? parts.join('') : null
}

export async function startSessionTask(options: StartOptions): Promise<SessionTask> {
  const instruct = options.instruct.trim()
  if (!instruct) throw new HomeError('instruct 不能为空', 400, 'invalid_request')

  const capacity = taskCapacity()
  if (capacity.running >= capacity.limit) {
    throw new HomeError(
      `同时运行的会话已达上限 ${capacity.limit}，等待现有任务结束或先取消`,
      429,
      'too_many_tasks',
    )
  }

  const thinkingLevel = normalizeThinkingLevel(options.thinkingLevel)
  if (options.model && !/^[^/]+\/.+$/.test(options.model)) {
    throw new HomeError(
      `model 需要写成 provider/modelId（收到 ${options.model}）`,
      400,
      'invalid_request',
    )
  }

  const profile = options.subagent ? resolveSubagent(options.home, options.subagent) : null
  const resolved = resolvePiCwdUri(options.cwd)
  const engine = getResourceEngine()
  try {
    await engine.realize(resolved.locationUri)
  } catch (err) {
    if (err instanceof HomeError) throw err
    if (err instanceof ResourceEngineError && (err.code === 'not_found' || err.code === 'not_dir')) {
      throw new HomeError(`cwd 不存在：${resolved.cwd}`, 404, 'cwd_not_found')
    }
    throw err
  }

  const targetHome =
    resolved.kind === 'ssh' ? await resolveRemotePiHome(resolved.device!) : options.home

  const sessionId = randomUUID()
  const sessionFile =
    resolved.kind === 'local' ? join(targetHome, 'sessions', `${sessionId}.jsonl`) : null

  const effectiveModel =
    options.model ?? profile?.fields.model ?? (profile ? subagentScalar(profile, 'model') : null)
  const effectiveThinking =
    thinkingLevel ?? profile?.fields.thinking ?? (profile ? subagentScalar(profile, 'thinking') : null)

  const piArgs: string[] = [
    piBin(),
    '-p',
    '--mode',
    'json',
    '--session-id',
    sessionId,
    '--session-dir',
    join(targetHome, 'sessions'),
  ]
  if (effectiveModel) piArgs.push('--model', effectiveModel)
  if (effectiveThinking) piArgs.push('--thinking', effectiveThinking)
  if (profile) {
    if (profile.body.trim()) {
      piArgs.push('--system-prompt', profile.body.trim())
    }
    const toolsList =
      profile.fields.tools ??
      (() => {
        const raw = subagentScalar(profile, 'tools')
        return raw !== null ? parseSubagentTools(raw) : null
      })()
    if (toolsList !== null) {
      if (toolsList.length === 0) piArgs.push('--no-tools')
      else piArgs.push('--tools', toolsList.join(','))
    }
  }
  piArgs.push('--', instruct)

  const quotedExec = `exec ${['env', `PI_CODING_AGENT_DIR=${targetHome}`, ...piArgs].map(shellQuote).join(' ')}`

  const task: SessionTask = {
    sessionId,
    agent: options.agent,
    home: options.home,
    subagent: options.subagent ? options.subagent.replace(/\.md$/i, '') : null,
    instruct,
    cwd: resolved.kind === 'ssh' ? resolved.locationUri : resolved.cwd,
    state: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    answer: null,
    error: null,
    sessionFile,
    textLength: 0,
  }
  tasks.set(task.sessionId, task)
  syncTaskEntity(task)
  try {
    transition(task.sessionId, 'loading')
  } catch {
    // 若已处于可运行态则忽略
  }

  let lineBuf = ''
  const rawStdoutChunks: string[] = []
  const rawStderrChunks: string[] = []
  let jsonAnswer: string | null = null
  let streamedText = ''

  const consumeStdoutLine = (line: string): void => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const ev = JSON.parse(trimmed) as {
        type?: unknown
        assistantMessageEvent?: { type?: unknown; delta?: unknown }
        message?: unknown
        messages?: unknown[]
      }
      if (
        ev.type === 'message_update' &&
        ev.assistantMessageEvent?.type === 'text_delta' &&
        typeof ev.assistantMessageEvent.delta === 'string'
      ) {
        streamedText += ev.assistantMessageEvent.delta
        task.textLength += ev.assistantMessageEvent.delta.length
      } else if (ev.type === 'message_end') {
        const text = extractTextFromMessage(ev.message)
        if (text !== null) jsonAnswer = text
      } else if (ev.type === 'agent_end' && Array.isArray(ev.messages)) {
        for (let i = ev.messages.length - 1; i >= 0; i -= 1) {
          const text = extractTextFromMessage(ev.messages[i])
          if (text !== null) {
            jsonAnswer = text
            break
          }
        }
      }
    } catch {
      // 非 JSON 行保留在 rawStdoutChunks 中作为兜底文本
    }
  }

  let handleRef: { kill: (signal?: 'SIGTERM' | 'SIGKILL') => void; close: () => void } | null = null
  let cancelled = false

  live.set(task.sessionId, {
    abort: () => {
      cancelled = true
      handleRef?.kill('SIGTERM')
    },
  })

  try {
    const handle = await engine.spawn(
      resolved.locationUri,
      {
        command: 'sh',
        args: ['-lc', quotedExec],
        timeoutMs: DEFAULT_TIMEOUT_MS,
      },
      (ev) => {
        if (ev.kind === 'stdout' && ev.data) {
          const chunk = ev.data.toString('utf8')
          rawStdoutChunks.push(chunk)
          lineBuf += chunk
          const lines = lineBuf.split('\n')
          lineBuf = lines.pop() ?? ''
          for (const line of lines) consumeStdoutLine(line)
          return
        }
        if (ev.kind === 'stderr' && ev.data) {
          rawStderrChunks.push(ev.data.toString('utf8'))
          return
        }
        if (ev.kind === 'error') {
          if (!cancelled) {
            finish(task, 'error', ev.error ?? '无头任务执行异常')
          }
          detachRuntime(task.sessionId, `task:${task.sessionId}`)
          handleRef?.close()
          return
        }
        if (ev.kind === 'exit') {
          if (lineBuf.trim()) consumeStdoutLine(lineBuf)
          if (!cancelled) {
            if (ev.timedOut) {
              finish(task, 'error', `会话超过 ${DEFAULT_TIMEOUT_MS} ms 未结束，已中止`)
            } else if ((ev.exitCode ?? 0) !== 0) {
              const errText =
                rawStderrChunks.join('').trim() ||
                rawStdoutChunks.join('').trim() ||
                `pi 退出码 ${ev.exitCode ?? 1}`
              finish(task, 'error', errText)
            } else {
              const answer = jsonAnswer ?? (streamedText || rawStdoutChunks.join('').trim())
              if (task.textLength === 0 && answer.length > 0) task.textLength = answer.length
              finish(task, 'done', null, answer)
            }
          }
          detachRuntime(task.sessionId, `task:${task.sessionId}`)
          handleRef?.close()
        }
      },
    )
    handleRef = handle
    if (cancelled) {
      handle.kill('SIGTERM')
    }
  } catch (err) {
    if (!cancelled) {
      finish(task, 'error', err instanceof Error ? err.message : String(err))
    }
    detachRuntime(task.sessionId, `task:${task.sessionId}`)
  }

  return task
}

function syncTaskEntity(task: SessionTask): void {
  const running = task.state === 'running'
  syncRuntime({
    sessionId: task.sessionId,
    kind: 'task',
    homePath: task.home,
    filePath: task.sessionFile,
    cwd: task.cwd,
    firstMessage: task.instruct.replace(/\s+/g, ' ').slice(0, 120).trim(),
    toState: running ? 'running' : task.state === 'error' ? 'failed' : 'ready',
    model: null,
    error: task.error ? { message: task.error, phase: 'turn' } : null,
    profileRevision: profileRevisionOf(task.home),
    execution: {
      timeoutMs: DEFAULT_TIMEOUT_MS,
      outcome: running ? 'running' : task.state === 'cancelled' ? 'cancelled' : task.state === 'done' ? 'ok' : 'error',
      outputLength: task.textLength,
      lastText: task.answer ?? '',
    },
    instanceId: `task:${task.sessionId}`,
  })
}

function finish(task: SessionTask, state: TaskState, error: string | null, answer?: string): void {
  if (task.state !== 'running') return
  task.state = state
  task.error = error
  if (answer !== undefined) task.answer = answer
  task.finishedAt = Date.now()
  tasks.delete(task.sessionId)
  live.delete(task.sessionId)
  syncTaskEntity(task)
}

/**
 * 取消一条正在运行的一次性任务；没有运行中的任务时返回 false。
 */
export function abortSessionTask(sessionId: string): boolean {
  const task = tasks.get(sessionId)
  if (!task || task.state !== 'running') return false
  const handle = live.get(sessionId)
  finish(task, 'cancelled', '调用方取消了会话')
  handle?.abort()
  return true
}
