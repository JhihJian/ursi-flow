import { readFile } from 'node:fs/promises'
import { HANDLED, route } from '../http/router.ts'
import { HomeError } from '../shared/pi-home.ts'
import { replay } from '../facts/replay.ts'
import { existsSync } from 'node:fs'
import { capabilitiesOf, getEntity, project, transition, type PiSession } from '../sessions/registry.ts'
import { resolveRequestedHome } from '../shared/pi-home.ts'
import {
  abortChat,
  answerUiRequest,
  attachChatStream,
  closeChat,
  createChat,
  getChat,
  liveChat,
  promptChat,
  runtimeFor,
  setChatModel,
} from './chat.ts'
import { liveFactsText, projectLiveFacts } from './facts.ts'
import { abortSessionTask, startSessionTask } from './session-task.ts'
import { homes } from '../config/registry.ts'

/**
 * 运行时域路由：这些接口都作用在「活的会话运行时」上。
 *
 * 装配、发消息、中止、交互回执、模型切换、释放、事件流都归这里；会话清单、
 * 轨迹文件、删除与偏好在 `sessions/`。两边共用 `sessions/registry.ts` 的实体表：
 * 动作前一律先按 id 取实体，动作前后写回的也是同一份实体。
 *
 * 路由只声明 `none` 策略：home 是会话实体的属性，不由请求参数决定。
 */

function requireEntity(id: string) {
  const entity = getEntity(id)
  if (!entity) throw new HomeError(`没有这个会话：${id}`, 404, 'session_absent')
  return entity
}

/**
 * 续接计划：按会话此刻的占用情况决定续写还是分叉，调用方不用选。
 *
 * - 别的进程开着（含本机终端）：分叉，新会话落在源文件所在目录，cwd 同原会话。
 * - 没有：续写同一个文件，新条目追加到原 JSONL，与 pi TUI 的恢复一致。
 * - 原 cwd 不存在：409 `cwd_missing` 带原路径，用户重选后带 `cwd` 重试。
 */
export type ResumePlan =
  | { kind: 'resume'; file: string; cwd: string }
  | { kind: 'fork'; file: string; cwd: string; sourceId: string }

export function planResume(entity: PiSession, requestedCwd?: string): ResumePlan {
  const { canContinue, reason, occupied } = capabilitiesOf(entity)
  if (!canContinue) {
    throw new HomeError(`这条会话不能续接：${reason ?? '当前状态不允许'}`, 409, 'session_not_continuable')
  }
  if (!entity.filePath) {
    throw new HomeError(
      occupied
        ? `原会话还没有消息落盘，暂时无法分叉：${entity.id}`
        : `会话还没有落盘，不能续接：${entity.id}`,
      409,
      'session_not_persisted',
    )
  }
  if (!existsSync(entity.filePath)) {
    throw new HomeError(`会话文件已不存在：${entity.filePath}`, 404, 'session_not_found')
  }
  const original = entity.cwd
  const cwd = requestedCwd ?? original
  if (!cwd || !existsSync(cwd)) {
    throw new HomeError(`会话的工作目录已不存在：${original}`, 409, 'cwd_missing', { cwd: original })
  }
  return occupied
    ? { kind: 'fork', file: entity.filePath, cwd: original, sourceId: entity.id }
    : { kind: 'resume', file: entity.filePath, cwd }
}

/** 建 home 的解析：接受 home id 或路径。 */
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

/**
 * 新建对话。只接受 home + cwd + model + thinkingLevel（另可带 subagent）。
 * 续接在 `/api/sessions/:id/runtime`，一次性任务在 `/api/session-tasks`。
 */
route('POST', '/api/sessions', 'none', async ({ body }) => {
  const payload = await body<Record<string, unknown>>()
  if (payload.kind === 'task') {
    throw new HomeError('一次性任务请用 POST /api/session-tasks', 400, 'invalid_request')
  }
  if (payload.sessionId !== undefined) {
    throw new HomeError('续接请用 POST /api/sessions/:id/runtime', 400, 'invalid_request')
  }
  const home = await resolveHome(payload.home ?? payload.homeId)
  const chat = await createChat({
    home,
    cwd: text(payload.cwd),
    model: text(payload.model),
    thinkingLevel: text(payload.thinkingLevel),
    subagent: text(payload.subagent) ?? null,
  })
  const entity = getEntity(chat.sessionId)
  return { session: entity ? project(entity) : null }
})

/**
 * 续接：给一条已有会话装配本地运行时。
 *
 * 这条会话在本进程已有运行时就直接返回（幂等）；两个请求同时到，后到的拿到同一份
 * （并发是单飞，不是 409）。续写还是分叉由 `planResume` 决定。
 */
route('POST', '/api/sessions/:id/runtime', 'none', async ({ params, body }) => {
  const entity = requireEntity(params.id)
  const payload = await body<Record<string, unknown>>()
  const running = runtimeFor(entity.id)
  if (running) {
    const current = getEntity(running.sessionId)
    return { session: current ? project(current) : null, forked: running.sessionId !== entity.id }
  }
  const plan = planResume(entity, text(payload.cwd))
  const home =
    entity.origin.kind === 'home'
      ? entity.origin.homePath
      : await resolveHome(payload.home ?? payload.homeId)
  // 先把实体标成「装配中」：并发的 turn / model / delete 拿到 409，而不是又装一份运行时。
  if (plan.kind === 'resume') transition(entity.id, 'loading')
  const chat = await createChat({
    home,
    cwd: text(payload.cwd),
    model: text(payload.model),
    thinkingLevel: text(payload.thinkingLevel),
    subagent: text(payload.subagent) ?? null,
    ...(plan.kind === 'fork'
      ? { forkFrom: { sessionId: plan.sourceId, file: plan.file, cwd: plan.cwd } }
      : { sessionFile: plan.file }),
  })
  const result = getEntity(chat.sessionId)
  return { session: result ? project(result) : null, forked: plan.kind === 'fork' }
})

/**
 * 一次性任务：不进对话列表的会话，跑完即止。与对话分开地址，
 * `POST /api/sessions` 不再靠 `kind` 分支。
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

/** 没有本地运行时的统一报错：与轨迹、事件流、中止三个入口同一个 code。 */
function notLocal(id: string): HomeError {
  return new HomeError(`该会话没有本地运行时：${id}`, 409, 'session_not_local')
}

/** 事件流：只有存在本地运行时的会话有增量；其它会话由客户端轮询集合。 */
route('GET', '/api/sessions/:id/events', 'none', async ({ params, url, req, res }) => {
  const entity = requireEntity(params.id)
  if (!entity.runtimes.some((fact) => fact.origin === 'local')) throw notLocal(entity.id)
  attachChatStream(entity.id, req, res, { omitTranscript: url.searchParams.get('omitTranscript') === '1' })
  return HANDLED
})

route('POST', '/api/sessions/:id/turn', 'none', async ({ params, body, res }) => {
  const entity = requireEntity(params.id)
  if (entity.state === 'loading') throw new HomeError('会话正在装配，稍后再试', 409, 'session_loading')
  const payload = await body<{ text?: unknown; mode?: unknown }>()
  if (typeof payload.text !== 'string') throw new HomeError('text 必填', 400, 'invalid_request')
  const result = await promptChat(
    entity.id,
    payload.text,
    payload.mode === 'steer' ? 'steer' : 'followUp',
  )
  const updated = getEntity(entity.id)
  res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify({ ...result, session: updated ? project(updated) : null }))
  return HANDLED
})

/**
 * 中止：一次性任务与对话共用这一个入口。
 *
 * 先看有没有运行中的任务（任务只在运行时可取消），没有任务再交给对话运行时；
 * 两者都没有说明这条会话在本进程里没有运行时，报 409 而不是 404。
 */
route('POST', '/api/sessions/:id/abort', 'none', async ({ params }) => {
  const entity = requireEntity(params.id)
  if (abortSessionTask(entity.id)) return { steering: [], followUp: [] }
  if (!getChat(entity.id)) throw notLocal(entity.id)
  return abortChat(entity.id)
})

route('POST', '/api/sessions/:id/interaction', 'none', async ({ params, body }) => {
  requireEntity(params.id)
  const payload = await body<{ interactionId?: unknown; requestId?: unknown; value?: unknown }>()
  const requestId = payload.interactionId ?? payload.requestId
  if (typeof requestId !== 'string' || !requestId) {
    throw new HomeError('interactionId 必填', 400, 'invalid_request')
  }
  answerUiRequest(params.id, requestId, payload.value)
  return { ok: true }
})

route('POST', '/api/sessions/:id/model', 'none', async ({ params, body }) => {
  const entity = requireEntity(params.id)
  if (entity.state === 'loading') throw new HomeError('会话正在装配，稍后再试', 409, 'session_loading')
  const payload = await body<{ provider?: unknown; modelId?: unknown; thinkingLevel?: unknown }>()
  if (typeof payload.provider !== 'string' || !payload.provider.trim()) {
    throw new HomeError('provider 必填', 400, 'invalid_request')
  }
  return setChatModel(
    entity.id,
    payload.provider.trim(),
    typeof payload.modelId === 'string' && payload.modelId.trim() ? payload.modelId.trim() : undefined,
    typeof payload.thinkingLevel === 'string' && payload.thinkingLevel.trim()
      ? payload.thinkingLevel.trim()
      : undefined,
  )
})

route('POST', '/api/sessions/:id/evict', 'none', async ({ params }) => {
  requireEntity(params.id)
  await closeChat(params.id)
  return { ok: true }
})

/**
 * 运行事实：有本地运行时由运行时直接投影（模型、工具以运行时为准），
 * 否则重放会话文件；两样都没有就没什么可说。
 */
route('GET', '/api/sessions/:id/facts', 'none', async ({ params }) => {
  const entity = requireEntity(params.id)
  const chat = liveChat(entity.id)
  if (chat) return projectLiveFacts(chat, liveFactsText(chat))
  if (entity.filePath) {
    let text: string
    try {
      text = await readFile(entity.filePath, 'utf8')
    } catch (error) {
      // 实体还挂着文件但文件已被外部删除：按会话缺失报，不落 500。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HomeError(`会话文件不存在：${entity.filePath}`, 404, 'session_absent')
      }
      throw error
    }
    return replay(text)
  }
  throw notLocal(entity.id)
})
