import { randomUUID } from 'node:crypto'
import { AGY_BIN, AgyError, MAX_TASKS, TASK_TIMEOUT_MS } from './config.ts'
import {
  getAgySession,
  registerLocalSession,
  resolveCwdUri,
  syncAgySessions,
} from './live-sessions.ts'
import { getResourceEngine, shellQuote } from './remote.ts'

/**
 * 一次性无头 Agent 任务：通过 `agy --print` 执行单次任务并支持结构化 JSON 输出。
 *
 * 运行期间自动登记到 `live-sessions.ts`，使 `agent-web` 观察台与 `agy-web` 侧栏
 * 实时展示该 TASK 会话卡片；任务结束后其会话记录保留在 `~/.gemini/antigravity-cli`，
 * 用户可在 `agy-web` 侧栏点击它直接以交互式 TUI (`agy --conversation <id>`) 继续追问。
 */

export type AgyTaskState = 'running' | 'done' | 'error' | 'cancelled'

export interface AgySessionTask {
  sessionId: string
  instruct: string
  cwd: string
  locationUri: string
  model: string | null
  effort: string | null
  mode: string
  agent: string | null
  state: AgyTaskState
  startedAt: number
  finishedAt: number | null
  answer: string | null
  structured: unknown | null
  error: string | null
  textLength: number
}

export interface StartAgyTaskOptions {
  instruct: string
  cwd?: string
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  mode?: 'auto' | 'accept-edits' | 'plan'
  agent?: string
  jsonSchema?: Record<string, unknown> | string
  timeoutMs?: number
  /** 测试注入点：自定义 runner 替代真实 `agy` 子进程。 */
  runner?: (args: {
    cmd: string
    cliArgs: string[]
    cwd: string
    onChunk: (text: string) => void
  }) => { promise: Promise<{ stdout: string; stderr: string; exitCode: number }>; kill: () => void; pid?: number }
}

const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const VALID_MODES = ['auto', 'accept-edits', 'plan'] as const

const tasks = new Map<string, AgySessionTask>()
const runningHandles = new Map<string, { kill: () => void; promise: Promise<AgySessionTask> }>()

export function taskCapacity(): { running: number; limit: number } {
  let running = 0
  for (const task of tasks.values()) {
    if (task.state === 'running') running += 1
  }
  return { running, limit: MAX_TASKS }
}

export function getAgyTask(sessionId: string): AgySessionTask | null {
  return tasks.get(sessionId) ?? null
}

export function listAgyTasks(): AgySessionTask[] {
  return [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt)
}

export function buildAgyPrintArgs(options: StartAgyTaskOptions): string[] {
  const args: string[] = [
    '--print',
    options.instruct.trim(),
    '--mode',
    options.mode?.trim() || 'auto',
    '--dangerously-skip-permissions',
  ]
  if (options.model?.trim()) {
    args.push('--model', options.model.trim())
  }
  if (options.effort) {
    args.push('--effort', options.effort)
  }
  if (options.agent?.trim()) {
    args.push('--agent', options.agent.trim())
  }
  if (options.jsonSchema) {
    const schemaText =
      typeof options.jsonSchema === 'string'
        ? options.jsonSchema
        : JSON.stringify(options.jsonSchema)
    args.push('--json-schema', schemaText)
  }
  return args
}

export async function startAgySessionTask(
  options: StartAgyTaskOptions,
  wait = false,
): Promise<{ task: AgySessionTask; session: ReturnType<typeof getAgySession> }> {
  const instruct = (options.instruct ?? '').trim()
  if (!instruct) {
    throw new AgyError('instruct 不能为空', 400, 'invalid_request')
  }
  if (options.effort && !(VALID_EFFORTS as readonly string[]).includes(options.effort)) {
    throw new AgyError(
      `effort 只能是 ${VALID_EFFORTS.join(' / ')}，收到 ${options.effort}`,
      400,
      'invalid_request',
    )
  }
  if (options.mode && !(VALID_MODES as readonly string[]).includes(options.mode)) {
    throw new AgyError(
      `mode 只能是 ${VALID_MODES.join(' / ')}，收到 ${options.mode}`,
      400,
      'invalid_request',
    )
  }

  const capacity = taskCapacity()
  if (capacity.running >= capacity.limit) {
    throw new AgyError(
      `同时运行的无头任务已达上限 ${capacity.limit}，请等待现有任务完成或先取消`,
      429,
      'too_many_tasks',
    )
  }

  const resolved = resolveCwdUri(options.cwd)
  const cwd = resolved.kind === 'ssh' ? resolved.locationUri : resolved.cwd
  const locationUri = resolved.locationUri
  const sessionId = randomUUID()
  const now = Date.now()
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : TASK_TIMEOUT_MS

  const task: AgySessionTask = {
    sessionId,
    instruct,
    cwd,
    locationUri,
    model: options.model?.trim() || null,
    effort: options.effort?.trim() || null,
    mode: options.mode?.trim() || 'auto',
    agent: options.agent?.trim() || null,
    state: 'running',
    startedAt: now,
    finishedAt: null,
    answer: null,
    structured: null,
    error: null,
    textLength: 0,
  }

  tasks.set(sessionId, task)
  const cliArgs = buildAgyPrintArgs(options)

  const syncTaskToRegistry = (pid = process.pid) => {
    registerLocalSession({
      id: task.sessionId,
      kind: 'task',
      cwd: task.cwd,
      title: instruct.replace(/\s+/g, ' ').slice(0, 64),
      firstMessage: instruct.replace(/\s+/g, ' ').slice(0, 120),
      model: task.model,
      mode: task.mode,
      effort: task.effort,
      startedAt: task.startedAt,
      updatedAt: Date.now(),
      pid,
      status: task.state,
      answer: task.answer,
      error: task.error,
      outputLength: task.textLength,
    })
  }

  const defaultRunner: NonNullable<StartAgyTaskOptions['runner']> = ({
    cmd,
    cliArgs: cArgs,
    onChunk,
  }) => {
    // 本机 file:// 与远程 ssh:// 统一经 resource-engine.spawn 执行，包在登录 shell 里解析 agy
    let spawnHandle: { kill: (signal?: 'SIGTERM' | 'SIGKILL') => void; close: () => void } | null = null
    let killed = false
    const promise = new Promise<{ stdout: string; stderr: string; exitCode: number }>(
      (resolvePromise, rejectPromise) => {
        const outChunks: Buffer[] = []
        const errChunks: Buffer[] = []
        let settled = false
        void getResourceEngine()
          .spawn(
            locationUri,
            {
              command: 'sh',
              args: ['-lc', [cmd, ...cArgs].map(shellQuote).join(' ')],
              timeoutMs,
            },
            (ev) => {
              if (settled) return
              if (ev.kind === 'stdout' && ev.data) {
                outChunks.push(ev.data)
                onChunk(ev.data.toString('utf8'))
              } else if (ev.kind === 'stderr' && ev.data) {
                errChunks.push(ev.data)
              } else if (ev.kind === 'error') {
                settled = true
                rejectPromise(new Error(ev.error ?? 'spawn error'))
              } else if (ev.kind === 'exit') {
                settled = true
                resolvePromise({
                  stdout: Buffer.concat(outChunks).toString('utf8'),
                  stderr: Buffer.concat(errChunks).toString('utf8'),
                  exitCode: ev.timedOut ? 124 : (ev.exitCode ?? 0),
                })
              }
            },
          )
          .then((h) => {
            spawnHandle = h
            if (killed) {
              h.kill('SIGTERM')
              h.close()
            }
          })
          .catch((err) => {
            if (!settled) {
              settled = true
              rejectPromise(err)
            }
          })
      },
    )
    return {
      promise,
      pid: process.pid,
      kill: () => {
        killed = true
        try {
          spawnHandle?.kill('SIGTERM')
          spawnHandle?.close()
        } catch {
          // ignore
        }
      },
    }
  }

  const runner = options.runner ?? defaultRunner
  const handle = runner({
    cmd: AGY_BIN,
    cliArgs,
    cwd,
    onChunk: (chunkText) => {
      task.textLength += chunkText.length
    },
  })

  syncTaskToRegistry(handle.pid ?? process.pid)

  let timer: NodeJS.Timeout | undefined
  const executionPromise = (async () => {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        handle.kill()
        reject(new Error(`无头任务超过 ${timeoutMs}ms 未结束，已超时中止`))
      }, timeoutMs)
      timer.unref?.()
    })

    try {
      const result = await Promise.race([handle.promise, timeoutPromise])
      if (task.state !== 'running') return task
      if (result.exitCode !== 0) {
        task.state = 'error'
        task.error =
          result.stderr.trim() || result.stdout.trim() || `agy 退出码 ${result.exitCode}`
      } else {
        task.state = 'done'
        task.answer = result.stdout.trim()
        task.textLength = task.answer.length
        if (options.jsonSchema && task.answer) {
          try {
            task.structured = JSON.parse(task.answer)
          } catch {
            // 保留原始文本
          }
        }
      }
    } catch (err) {
      if (task.state === 'running') {
        task.state = 'error'
        task.error = err instanceof Error ? err.message : String(err)
      }
    } finally {
      if (timer) clearTimeout(timer)
      task.finishedAt = Date.now()
      runningHandles.delete(sessionId)
      syncTaskToRegistry(handle.pid ?? process.pid)
    }
    return task
  })()

  runningHandles.set(sessionId, {
    kill: handle.kill,
    promise: executionPromise,
  })

  if (wait) {
    await executionPromise
  }

  void syncAgySessions()
  return {
    task,
    session: getAgySession(sessionId),
  }
}

export function abortAgySessionTask(sessionId: string): boolean {
  const task = tasks.get(sessionId)
  if (!task || task.state !== 'running') return false
  const handle = runningHandles.get(sessionId)
  task.state = 'cancelled'
  task.error = '调用方取消了无头任务'
  task.finishedAt = Date.now()
  handle?.kill()
  runningHandles.delete(sessionId)
  registerLocalSession({
    id: task.sessionId,
    kind: 'task',
    cwd: task.cwd,
    title: task.instruct.slice(0, 64),
    firstMessage: task.instruct.slice(0, 120),
    model: task.model,
    mode: task.mode,
    effort: task.effort,
    startedAt: task.startedAt,
    updatedAt: Date.now(),
    pid: process.pid,
    status: 'cancelled',
    answer: task.answer,
    error: task.error,
    outputLength: task.textLength,
  })
  return true
}
