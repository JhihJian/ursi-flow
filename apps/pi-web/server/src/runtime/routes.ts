import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homes } from '../config/registry.ts'
import { replay } from '../facts/replay.ts'
import { HANDLED, route } from '../http/router.ts'
import {
  detachRuntime,
  getEntity,
  markWebOriginated,
  project,
  syncRuntime,
} from '../sessions/registry.ts'
import { localPathOf } from '../shared/locate.ts'
import { HomeError, resolveRequestedHome } from '../shared/pi-home.ts'
import {
  isTmuxAvailable,
  killManagedTmuxSession,
  removeHeartbeatFile,
  tmuxSessionNameOf,
  tuiInstanceIdOf,
} from './pty-bridge.ts'
import { getResourceEngine, resolvePiCwdUri } from './remote.ts'
import { abortSessionTask, startSessionTask } from './session-task.ts'

/**
 * 运行时域路由：TUI 会话预建、受管终端中止/释放、一次性无头任务与运行事实重放。
 *
 * 多轮交互对话已直接复用原生 `pi` CLI TUI（通过 `WS /api/sessions/:id/terminal`），
 * 不再在 Node 进程内装配 SDK 对话运行时。
 */

function requireEntity(id: string) {
  const entity = getEntity(id)
  if (!entity) throw new HomeError(`没有这个会话：${id}`, 404, 'session_absent')
  return entity
}

/** 解析 home：接受 home id 或路径。 */
async function resolveHome(homeRaw: unknown): Promise<string> {
  if (typeof homeRaw !== 'string' || !homeRaw.trim()) {
    throw new HomeError('home 必填', 400, 'invalid_home')
  }
  const raw = homeRaw.trim()
  const summary = homes.list().find((entry) => entry.id === raw || entry.path === raw)
  return resolveRequestedHome(summary ? summary.path : raw)
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

function notLocal(id: string): HomeError {
  return new HomeError(`该会话没有本地运行时：${id}`, 409, 'session_not_local')
}

/** 终端能力探测（供前端展示 tmux 持久化状态）。 */
route('GET', '/api/terminal/status', 'none', async () => ({
  tmuxAvailable: isTmuxAvailable(),
}))

/**
 * 预建一个新的交互式 TUI 会话实体，返回分配的 `sessionId` 供前端连接
 * `WS /api/sessions/:id/terminal?new=1&...`。
 */
route('POST', '/api/sessions', 'none', async ({ body }) => {
  const payload = await body<Record<string, unknown>>()
  if (payload.kind === 'task') {
    throw new HomeError('一次性任务请用 POST /api/session-tasks', 400, 'invalid_request')
  }
  const home = await resolveHome(payload.home ?? payload.homeId)
  const rawCwd = text(payload.cwd) ?? process.cwd()
  const resolved = resolvePiCwdUri(rawCwd)
  if (resolved.kind === 'local' && !existsSync(resolved.cwd)) {
    throw new HomeError(`工作目录不存在：${resolved.cwd}`, 409, 'cwd_missing', { cwd: resolved.cwd })
  }
  const cwd = resolved.kind === 'ssh' ? resolved.locationUri : resolved.cwd

  const sessionId = randomUUID()
  const model = text(payload.model)
  const thinkingLevel = text(payload.thinkingLevel)
  const initialPrompt = text(payload.initialPrompt)

  markWebOriginated(sessionId)
  const entity = syncRuntime({
    sessionId,
    instanceId: tuiInstanceIdOf(sessionId),
    homePath: home,
    kind: 'chat',
    filePath: null,
    cwd,
    title: text(payload.title) ?? null,
    firstMessage: initialPrompt ?? null,
    toState: 'ready',
    ...(model ? { model: { provider: '', modelId: model, thinkingLevel: thinkingLevel ?? '' } } : {}),
  })
  return { session: project(entity) }
})

/**
 * 一次性任务：不进对话列表的会话，跑完即止。
 */
route('POST', '/api/session-tasks', 'none', async ({ body }) => {
  const payload = await body<Record<string, unknown>>()
  const home = await resolveHome(payload.home ?? payload.homeId)
  const task = await startSessionTask({
    agent: homes.list().find((entry) => entry.path === home)?.name ?? home,
    home,
    subagent: text(payload.subagent) ?? null,
    instruct: typeof payload.instruct === 'string' ? payload.instruct : '',
    cwd: text(payload.cwd),
    model: text(payload.model),
    thinkingLevel: text(payload.thinkingLevel),
  })
  const entity = getEntity(task.sessionId)
  return { session: entity ? project(entity) : null, task }
})

/**
 * 中止：一次性任务与受管 TUI 会话共用此入口。
 */
route('POST', '/api/sessions/:id/abort', 'none', async ({ params }) => {
  const entity = requireEntity(params.id)
  if (abortSessionTask(entity.id)) return { aborted: true, kind: 'task' }
  if (entity.originated !== 'web') {
    throw new HomeError('外部终端会话受保护，请在原终端操作', 409, 'external_session_protected')
  }
  let killed = killManagedTmuxSession(entity.id)
  if (!killed && entity.cwd.startsWith('ssh://')) {
    try {
      const res = await getResourceEngine().exec(
        entity.cwd,
        [],
        'tmux',
        ['kill-session', '-t', tmuxSessionNameOf(entity.id)],
        4_000,
      )
      killed = res.exitCode === 0
    } catch {
      // ignore
    }
  }
  const homePath = entity.origin.kind === 'home' ? entity.origin.homePath : null
  removeHeartbeatFile(homePath, entity.id)
  detachRuntime(entity.id, tuiInstanceIdOf(entity.id))
  if (!killed && !entity.runtimes.some((r) => r.origin === 'local')) {
    throw notLocal(entity.id)
  }
  return { aborted: true, kind: 'tui', killedTmux: killed }
})

/**
 * 释放受管 TUI 会话的本地运行时与 tmux 窗口（保留磁盘上的历史会话文件）。
 */
route('POST', '/api/sessions/:id/evict', 'none', async ({ params }) => {
  const entity = requireEntity(params.id)
  if (entity.originated !== 'web') {
    return { ok: false, externalProtected: true }
  }
  let killedTmux = killManagedTmuxSession(entity.id)
  if (!killedTmux && entity.cwd.startsWith('ssh://')) {
    try {
      const res = await getResourceEngine().exec(
        entity.cwd,
        [],
        'tmux',
        ['kill-session', '-t', tmuxSessionNameOf(entity.id)],
        4_000,
      )
      killedTmux = res.exitCode === 0
    } catch {
      // ignore
    }
  }
  const homePath = entity.origin.kind === 'home' ? entity.origin.homePath : null
  removeHeartbeatFile(homePath, entity.id)
  detachRuntime(entity.id, tuiInstanceIdOf(entity.id))
  return { ok: true, killedTmux }
})

/**
 * 运行事实：从会话文件重放。
 */
route('GET', '/api/sessions/:id/facts', 'none', async ({ params }) => {
  const entity = requireEntity(params.id)
  if (entity.filePath) {
    let content: string
    try {
      content = await readFile(entity.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HomeError(`会话文件不存在：${entity.filePath}`, 404, 'session_absent')
      }
      throw error
    }
    return replay(content)
  }
  throw notLocal(entity.id)
})
