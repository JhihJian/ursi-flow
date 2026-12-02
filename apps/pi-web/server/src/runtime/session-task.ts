import { randomUUID } from 'node:crypto'
import {
  THINKING_LEVELS,
  assembleSession,
  disposeSession,
  parseSubagentTools,
  resolveSubagent,
  type AgentSession,
} from './session-runtime.ts'
import { getResourceEngine, resolvePiCwdUri } from './remote.ts'
import { HomeError } from '../shared/pi-home.ts'
import { profileRevisionOf } from '../config/registry.ts'
import { MAX_TASKS as MAX_TASKS_VALUE, TASK_TIMEOUT_MS } from '../config.ts'
import { detachRuntime, syncRuntime, transition } from '../sessions/registry.ts'

/**
 * 一次性无头任务：在指定 pi home 下拉起单次运行，跑完即释放。
 *
 * SDK 按需加载：没装 @earendil-works/pi-coding-agent 时管理台仍能正常管理配置，
 * 只有执行接口返回 503。
 */

export { parseSubagentTools, resolveSubagent }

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
  /** 会话文件（相对 home 或绝对路径），由 SDK 的 SessionManager 决定。 */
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

/** 运行中的活跃任务表：完成后即从表内摘除，不留内存历史堆积。 */
const tasks = new Map<string, SessionTask>()
/** 运行中的会话取消句柄。 */
const live = new Map<string, { abort: () => Promise<void>; dispose: () => Promise<void> }>()

export function taskCapacity(): { running: number; limit: number } {
  return { running: tasks.size, limit: MAX_TASKS }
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

  if (options.thinkingLevel && !(THINKING_LEVELS as readonly string[]).includes(options.thinkingLevel)) {
    throw new HomeError(
      `thinkingLevel 只能是 ${THINKING_LEVELS.join(' / ')}，收到 ${options.thinkingLevel}`,
      400,
      'invalid_request',
    )
  }
  if (options.model && !/^[^/]+\/.+$/.test(options.model)) {
    throw new HomeError(
      `model 需要写成 provider/modelId（收到 ${options.model}）`,
      400,
      'invalid_request',
    )
  }
  if (options.subagent) resolveSubagent(options.home, options.subagent)

  if (options.cwd && options.cwd.trim().startsWith('ssh://')) {
    const resolved = resolvePiCwdUri(options.cwd)
    const sessionId = randomUUID()
    const task: SessionTask = {
      sessionId,
      agent: options.agent,
      home: options.home,
      subagent: options.subagent ? options.subagent.replace(/\.md$/i, '') : null,
      instruct,
      cwd: resolved.locationUri,
      state: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      answer: null,
      error: null,
      sessionFile: null,
      textLength: 0,
    }
    tasks.set(task.sessionId, task)
    syncTaskEntity(task)

    const piArgs = ['-p', instruct]
    if (options.model) piArgs.push('--model', options.model)
    if (options.thinkingLevel) piArgs.push('--thinking', options.thinkingLevel)
    let cancelled = false
    live.set(task.sessionId, {
      abort: async () => {
        cancelled = true
      },
      dispose: async () => {},
    })

    void getResourceEngine()
      .exec(resolved.locationUri, process.env.PI_BIN ?? 'pi', piArgs, DEFAULT_TIMEOUT_MS)
      .then((res) => {
        if (cancelled) return
        if (res.timedOut) {
          finish(task, 'error', `远程一次性任务超过 ${DEFAULT_TIMEOUT_MS}ms 未完成`)
        } else if (res.exitCode !== 0) {
          finish(task, 'error', res.stderr.trim() || res.stdout.trim() || `pi 退出码 ${res.exitCode}`)
        } else {
          task.textLength = res.stdout.trim().length
          finish(task, 'done', null, res.stdout.trim())
        }
      })
      .catch((err) => {
        if (!cancelled) {
          finish(task, 'error', err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => {
        detachRuntime(task.sessionId, `task:${task.sessionId}`)
      })

    return task
  }

  const assembled = await assembleSession({
    home: options.home,
    cwd: options.cwd,
    model: options.model,
    thinkingLevel: options.thinkingLevel,
    subagent: options.subagent,
  })

  try {
    transition(assembled.sessionId, 'loading')
  } catch (error) {
    await disposeSession(assembled.session, options.home)
    throw error
  }

  const task: SessionTask = {
    sessionId: assembled.sessionId,
    agent: options.agent,
    home: options.home,
    subagent: options.subagent ? options.subagent.replace(/\.md$/i, '') : null,
    instruct,
    cwd: assembled.cwd,
    state: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    answer: null,
    error: null,
    sessionFile: assembled.sessionFile,
    textLength: 0,
  }
  tasks.set(task.sessionId, task)
  syncTaskEntity(task)

  live.set(task.sessionId, {
    abort: () => assembled.session.abort(),
    dispose: () => disposeSession(assembled.session, options.home),
  })

  void runTask({ session: assembled.session, task, home: options.home }).catch((error: unknown) => {
    finish(task, 'error', error instanceof Error ? error.message : String(error))
    void disposeSession(assembled.session, options.home)
  })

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
    queue: 0,
    interactions: 0,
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

async function runTask(args: { session: AgentSession; task: SessionTask; home: string }): Promise<void> {
  const { session, task, home } = args
  const unsubscribe = session.subscribe((event) => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      task.textLength += event.assistantMessageEvent.delta.length
    }
  })

  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`会话超过 ${DEFAULT_TIMEOUT_MS} ms 未结束，已中止`)),
      DEFAULT_TIMEOUT_MS,
    )
  })

  try {
    await Promise.race([session.prompt(task.instruct), timeout])
    const answer = session.getLastAssistantText?.() ?? null
    finish(task, 'done', null, answer ?? '')
  } catch (error) {
    finish(task, 'error', error instanceof Error ? error.message : String(error))
  } finally {
    if (timer) clearTimeout(timer)
    unsubscribe()
    await disposeSession(session, home)
    tasks.delete(task.sessionId)
    live.delete(task.sessionId)
    detachRuntime(task.sessionId, `task:${task.sessionId}`)
  }
}

/**
 * 取消一条正在运行的一次性任务；没有运行中的任务时返回 false。
 */
export function abortSessionTask(sessionId: string): boolean {
  const task = tasks.get(sessionId)
  if (!task || task.state !== 'running') return false
  const handle = live.get(sessionId)
  finish(task, 'cancelled', '调用方取消了会话')
  void handle?.abort().catch(() => undefined)
  return true
}
