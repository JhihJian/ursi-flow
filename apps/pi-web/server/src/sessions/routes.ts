import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type http from 'node:http'
import { HANDLED, route } from '../http/router.ts'
import { HomeError, resolveRequestedHome } from '../shared/pi-home.ts'
import { homes } from '../config/registry.ts'
import { trajectoryIndexOf, readRange } from './trajectory.ts'
import {
  capabilitiesOf,
  collectionCursor,
  onChange,
  originOfRoot,
  getEntity,
  heartbeatPluginFound,
  homeOrigin,
  listEntities,
  project,
  projectRow,
  type SessionRowProjection,
  scopeKeyOf,
  touchExternalRoot,
  transition,
  type PiSession,
  type RegistryChange,
  type SessionOrigin,
  type SessionState,
} from './registry.ts'
import type { SessionService } from './service.ts'

/**
 * 会话域路由：所有读写都以实体 id 为准，路径里的 `:id` 就是 `sessionId`。
 * 作用域由 `home`（home 路径或 id）或 `root`（任意目录）给出。
 *
 * 本域只持有磁盘事实。装配运行时、跑一轮消息属于 runtime 域（`runtime/routes.ts`），
 * 两边共用 `sessions/registry.ts` 的实体表，互相不 import。
 */

let service: SessionService | null = null

export function setSessionService(next: SessionService): void {
  service = next
}

function requireService(): SessionService {
  if (!service) throw new HomeError('会话服务未初始化', 500, 'service_missing')
  return service
}

/**
 * 会话域唯一需要的运行时能力：本地运行时的权威行文本。
 * 轨迹接口在有本地运行时时以它为准，没有就读文件。装配、发消息都在 runtime 域，
 * 这里不 import 它，由组合根把这个函数接上。
 */
let chatTranscriptOf: ((sessionId: string) => string | null) | null = null

/** 没有本地运行时时轨迹走文件，这个函数可以为空。 */
export function setChatTranscript(next: (sessionId: string) => string | null): void {
  chatTranscriptOf = next
}

/** 所有已登记 / 已发现的有效 home 路径：会话根清单用。 */
function homePaths(): string[] {
  const paths: string[] = []
  for (const entry of homes.list()) {
    if (entry.valid && !paths.includes(entry.path)) paths.push(entry.path)
  }
  return paths
}

async function originFromQuery(url: URL): Promise<SessionOrigin | null> {
  const root = url.searchParams.get('root')
  if (root && root.trim()) {
    const svc = requireService()
    const path = await svc.resolveRoot(root)
    const origin = originOfRoot(path)
    if (origin.kind === 'external') touchExternalRoot(path)
    // 第一次见到的作用域立刻扫一次：用户刚选了目录，不能等到下一个扫描节拍。
    await svc.list(origin, { ensure: true })
    return origin
  }
  const home = url.searchParams.get('home')
  if (home && home.trim()) {
    const trimmed = home.trim()
    // 既接受路径，也接受 homeId：前端手里通常只有实体。
    const byId = homes.list().find((entry) => entry.id === trimmed)
    const path = byId ? byId.path : await resolveRequestedHome(trimmed)
    const origin = homeOrigin(path)
    await requireService().list(origin, { ensure: true })
    return origin
  }
  return null
}

// ---------------------------------------------------------------------------
// 集合流：会话集合的进展持续推给浏览器，侧栏不再轮询
// ---------------------------------------------------------------------------

/**
 * 帧的形状。`snapshot` 整份替换，`upserted` 与 `removed` 按 id 合并。
 * 重连不做增量补发：注册表只存当前值，断线期间的帧补不回来，所以每次连接必推快照。
 */
export type CollectionFrame =
  | { type: 'snapshot'; epoch: string; revision: number; reason: 'connected'; heartbeatDetected: boolean; sessions: SessionRowProjection[] }
  | { type: 'upserted'; revision: number; sessions: SessionRowProjection[] }
  | { type: 'removed'; revision: number; ids: string[] }
  | { type: 'meta'; revision: number; heartbeatDetected: boolean }
  /** 保活：EventSource 看不到 SSE 注释，半开连接要靠它检测。 */
  | { type: 'heartbeat'; revision: number }

interface Subscriber {
  res: http.ServerResponse
  /** 订阅作用域：只收这个作用域里实体的 `upserted`。`null` 收全部。 */
  scope: string | null
}

const subscribers = new Set<Subscriber>()

/** 实体被摘掉前它属于哪个作用域：`removed` 帧到来时实体已经查不到了。 */
const scopes = new Map<string, string | null>()

/** 写一帧；连接已断就摘掉，不抛。 */
function writeFrame(sub: Subscriber, frame: CollectionFrame): boolean {
  if (sub.res.writableEnded || sub.res.destroyed) {
    subscribers.delete(sub)
    return false
  }
  try {
    sub.res.write(`data: ${JSON.stringify(frame)}\n\n`)
    return true
  } catch {
    subscribers.delete(sub)
    return false
  }
}

let streamBound = false

/** 订阅注册表的变化并分发给所有连接；模块加载后只绑一次。 */
function bindStream(): void {
  if (streamBound) return
  streamBound = true
  onChange((change: RegistryChange) => {
    if (subscribers.size === 0) return
    // 同一轮既有删除又有更新：先腾位置再填。
    // 被删的实体已经取不到归属，按连接自己看到的 id 过滤：它没收过就不会收到。
    if (change.removed.length > 0) {
      const removals = change.removed.map((id) => ({ id, scope: scopes.get(id) ?? null }))
      scopes.clear()
      for (const sub of [...subscribers]) {
        const ids = removals.filter((item) => sub.scope === null || item.scope === null || item.scope === sub.scope).map((item) => item.id)
        if (ids.length > 0) writeFrame(sub, { type: 'removed', revision: change.revision, ids })
      }
    }
    if (change.upserted.length > 0) {
      const entities = new Map<string, PiSession>()
      for (const id of change.upserted) {
        const entity = getEntity(id)
        if (entity) entities.set(id, entity)
      }
      for (const id of entities.keys()) scopes.set(id, scopeKeyOf(entities.get(id)!.origin))
      for (const sub of [...subscribers]) {
        const inScope = change.upserted.filter((id) => {
          const entity = entities.get(id)
          return entity && (sub.scope === null || scopeKeyOf(entity.origin) === sub.scope)
        })
        if (inScope.length === 0) continue
        writeFrame(sub, { type: 'upserted', revision: change.revision, sessions: inScope.map((id) => projectRow(entities.get(id)!)) })
      }
    }
    if (change.meta) {
      for (const sub of [...subscribers]) {
        writeFrame(sub, { type: 'meta', revision: change.revision, heartbeatDetected: heartbeatPluginFound() })
      }
    }
  })
}

/**
 * 集合流。顺序固定：先把连接登记进表，再取当前 revision 与实体发 `snapshot`。
 * 监听器是同步调用的，登记到发出快照之间没有 await，所以不存在漏帧的窗口。
 */
route('GET', '/api/sessions/events', 'none', async ({ url, req, res }) => {
  const origin = await originFromQuery(url)
  bindStream()
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const sub: Subscriber = { res, scope: origin ? scopeKeyOf(origin) : null }
  const cursor = collectionCursor()
  const frame: CollectionFrame = {
    type: 'snapshot',
    epoch: cursor.epoch,
    revision: cursor.revision,
    reason: 'connected',
    heartbeatDetected: heartbeatPluginFound(),
    sessions: listEntities({ ...(origin ? { origin } : {}) }).map(projectRow),
  }
  subscribers.add(sub)
  writeFrame(sub, frame)
  // 首帧要立刻上线：chunked 小帧不显式刷会被攒着，浏览器半天等不到快照。
  res.flushHeaders()

  // 用数据帧而不是 SSE 注释做心跳：EventSource 看不到注释，半开连接就检测不到。
  const ping = setInterval(() => writeFrame(sub, { type: 'heartbeat', revision: collectionCursor().revision }), 15_000)
  ping.unref?.()
  const cleanup = () => {
    clearInterval(ping)
    subscribers.delete(sub)
  }
  req.on('close', cleanup)
  res.on('close', cleanup)
  return HANDLED
})

/** 只读注册表：扫描由组合根按节拍做，读请求不再触发。流断开时它是兜底。 */
route('GET', '/api/sessions', 'none', async ({ url }) => {
  const origin = await originFromQuery(url)
  const state = url.searchParams.get('state') as SessionState | 'live' | null
  const kind = url.searchParams.get('kind') as never
  const entities = listEntities({
    ...(origin ? { origin } : {}),
    ...(state ? { state } : {}),
    ...(kind ? { kind } : {}),
    ...(url.searchParams.get('parentFile') ? { parentFile: url.searchParams.get('parentFile') as string } : {}),
    ...(url.searchParams.get('q') ? { query: url.searchParams.get('q') as string } : {}),
  }).map(projectRow)

  const cursor = collectionCursor()
  const since = Number(url.searchParams.get('since') ?? '')
  if (Number.isFinite(since) && since === cursor.revision) {
    return { ...cursor, notModified: true, heartbeatDetected: heartbeatPluginFound() }
  }
  return {
    ...cursor,
    sessions: entities,
    /** 心跳插件是否装在任一 home：会话视图的运行态功能以此为开关。心跳合流由运行时域定时做。 */
    heartbeatDetected: heartbeatPluginFound(),
    ...(origin?.kind === 'home' ? { homeId: origin.homeId } : {}),
    ...(origin?.kind === 'external' ? { root: origin.rootPath } : {}),
  }
})

route('GET', '/api/sessions/prefs', 'none', async () => requireService().prefs.get())

route('PUT', '/api/sessions/prefs', 'none', async ({ body }) => {
  const payload = await body<{ pin?: unknown; unpin?: unknown }>()
  if (payload.pin !== undefined && typeof payload.pin !== 'string') {
    throw new HomeError('pin 必须是 projectKey 字符串', 400, 'invalid_prefs')
  }
  if (payload.unpin !== undefined && typeof payload.unpin !== 'string') {
    throw new HomeError('unpin 必须是 projectKey 字符串', 400, 'invalid_prefs')
  }
  if (payload.pin === undefined && payload.unpin === undefined) {
    throw new HomeError('需要 pin 或 unpin', 400, 'invalid_prefs')
  }
  const result = await requireService().prefs.apply({
    ...(payload.pin !== undefined ? { pin: payload.pin as string } : {}),
    ...(payload.unpin !== undefined ? { unpin: payload.unpin as string } : {}),
  })
  return { pinnedProjects: result.pinnedProjects }
})

function requireEntity(id: string) {
  const entity = getEntity(id)
  if (!entity) throw new HomeError(`没有这个会话：${id}`, 404, 'session_absent')
  return entity
}

route('GET', '/api/sessions/:id', 'none', async ({ params }) => project(requireEntity(params.id)))

/**
 * 轨迹索引：哪些行在当前分支上、每个 turn 在哪。前端拿它决定请求哪段字节。
 * 只对文件形态的会话有意义；运行时开着时前端走事件流，不调它。
 */
route('GET', '/api/sessions/:id/trajectory/index', 'none', async ({ params }) => {
  const entity = requireEntity(params.id)
  if (!entity.filePath) throw new HomeError('会话还没有落盘文件', 409, 'session_memory_only')
  const { index, stat } = await trajectoryIndexOf(entity.filePath)
  return { sessionId: entity.id, revision: `${stat.mtimeMs}.${stat.size}`, ...index }
})

/**
 * 轨迹原始字节 `[start, end)`。不做任何转换：pi v3 的行 viewer 直接认。
 * `end` 超过文件长度时截断；`start` 超过时 416。
 */
route('GET', '/api/sessions/:id/trajectory/range', 'none', async ({ params, url, res }) => {
  const entity = requireEntity(params.id)
  if (!entity.filePath) throw new HomeError('会话还没有落盘文件', 409, 'session_memory_only')
  const start = Number(url.searchParams.get('start') ?? '')
  const end = Number(url.searchParams.get('end') ?? '')
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
    throw new HomeError('start 与 end 要是非负整数且 end > start', 400, 'invalid_range')
  }
  const { index } = await trajectoryIndexOf(entity.filePath)
  if (start >= index.len) {
    res.writeHead(416, { 'Content-Range': `bytes */${index.len}` })
    res.end()
    return HANDLED
  }
  const to = Math.min(end, index.len)
  const body = await readRange(entity.filePath, start, to)
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'no-store',
    'Content-Length': String(body.length),
    'X-Content-Range': `bytes ${start}-${to - 1}/${index.len}`,
  })
  res.end(body)
  return HANDLED
})

/** 轨迹：有本地运行时用它的权威行文本，否则读文件；两者同一份返回形状。 */
route('GET', '/api/sessions/:id/trajectory', 'none', async ({ params, req, res }) => {
  const entity = requireEntity(params.id)
  const local = entity.runtimes.some((fact) => fact.origin === 'local')
  if (local) {
    const jsonl = chatTranscriptOf?.(entity.id) ?? null
    if (jsonl !== null) {
      const info = entity.filePath ? await stat(entity.filePath).catch(() => null) : null
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(
        JSON.stringify({
          sessionId: entity.id,
          revision: `${info?.mtimeMs ?? 0}.${info?.size ?? 0}`,
          source: 'runtime',
          format: entity.disk?.format ?? 'pi',
          text: jsonl,
          complete: true,
          reset: true,
        }),
      )
      return HANDLED
    }
  }
  // 文件形态：逐行转换成组件库认的形状后流式输出，可 gzip。
  await requireService().streamText(entity, res, String(req.headers['accept-encoding'] ?? ''))
  return HANDLED
})

route('DELETE', '/api/sessions/:id', 'none', async ({ params }) => {
  const entity = requireEntity(params.id)
  if (entity.state === 'running') throw new HomeError('会话正在运行，先中止再删除', 409, 'session_busy')
  if (entity.state === 'loading') throw new HomeError('会话正在装配，稍后再删', 409, 'session_loading')
  if (!entity.filePath) throw new HomeError('会话还没有落盘文件', 409, 'session_memory_only')
  const root =
    entity.origin.kind === 'home' ? join(entity.origin.homePath, 'sessions') : entity.origin.rootPath
  const removed = await requireService().remove(entity, root)
  return { id: entity.id, removed }
})

/** 会话根的只读查询：外部目录与 home 都走同一套校验。 */
route('GET', '/api/sessions/roots', 'none', async ({ url }) => {
  const target = url.searchParams.get('home') ?? ''
  if (!target.trim()) {
    return { homes: homePaths().map((path) => ({ path, root: join(path, 'sessions'), exists: existsSync(join(path, 'sessions')) })) }
  }
  const path = await resolveRequestedHome(target)
  const root = join(path, 'sessions')
  return { path, root, exists: existsSync(root) }
})
