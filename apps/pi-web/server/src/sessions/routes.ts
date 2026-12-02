import { join } from 'node:path'
import type http from 'node:http'
import { HANDLED, route } from '../http/router.ts'
import { HomeError, resolveRequestedHome } from '../shared/pi-home.ts'
import { homes } from '../config/registry.ts'
import { deleteSessionFile } from './delete.ts'
import { forgetWebOriginated } from './origins.ts'
import {
  collectionCursor,
  onChange,
  getEntity,
  heartbeatPluginFound,
  homeOrigin,
  listEntities,
  projectRow,
  removeEntity,
  type SessionRowProjection,
  scopeKeyOf,
  type PiSession,
  type RegistryChange,
  type SessionOrigin,
  type SessionState,
} from './registry.ts'

/**
 * 会话域路由：活跃会话集合查询、SSE 集合流与落盘会话删除。
 * 作用域统一按 `home`（home 路径或 id）筛选，不传则返回全量活跃会话。
 */

async function originFromQuery(url: URL): Promise<SessionOrigin | null> {
  const home = url.searchParams.get('home')
  if (!home || !home.trim()) return null
  const trimmed = home.trim()
  const byId = homes.list().find((entry) => entry.id === trimmed || entry.path === trimmed)
  const path = byId ? byId.path : await resolveRequestedHome(trimmed)
  return homeOrigin(path)
}

export type CollectionFrame =
  | { type: 'snapshot'; epoch: string; revision: number; reason: 'connected'; heartbeatDetected: boolean; sessions: SessionRowProjection[] }
  | { type: 'upserted'; revision: number; sessions: SessionRowProjection[] }
  | { type: 'removed'; revision: number; ids: string[] }
  | { type: 'meta'; revision: number; heartbeatDetected: boolean }
  | { type: 'heartbeat'; revision: number }

interface Subscriber {
  res: http.ServerResponse
  scope: string | null
}

const subscribers = new Set<Subscriber>()
const scopes = new Map<string, string | null>()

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

function bindStream(): void {
  if (streamBound) return
  streamBound = true
  onChange((change: RegistryChange) => {
    if (subscribers.size === 0) return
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
  res.flushHeaders()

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
    heartbeatDetected: heartbeatPluginFound(),
    ...(origin?.kind === 'home' ? { homeId: origin.homeId } : {}),
  }
})

let onBeforeDeleteHook: ((entity: PiSession) => void) | null = null

export function setBeforeDeleteHook(next: (entity: PiSession) => void): void {
  onBeforeDeleteHook = next
}

route('DELETE', '/api/sessions/:id', 'none', async ({ params }) => {
  const entity = getEntity(params.id)
  if (!entity) throw new HomeError(`没有这个会话：${params.id}`, 404, 'session_absent')
  if (entity.originated !== 'web' && entity.state === 'running') {
    throw new HomeError('外部会话正在运行，请在原终端操作', 409, 'session_busy')
  }
  if (entity.state === 'loading') throw new HomeError('会话正在装配，稍后再删', 409, 'session_loading')
  onBeforeDeleteHook?.(entity)
  if (!entity.filePath) {
    if (entity.originated === 'web') {
      return { id: entity.id, removed: [] }
    }
    throw new HomeError('会话还没有落盘文件', 409, 'session_memory_only')
  }
  const root =
    entity.origin.kind === 'home' ? join(entity.origin.homePath, 'sessions') : entity.origin.rootPath
  const result = (await deleteSessionFile({ path: entity.filePath, root })) as {
    removed?: string[]
    error?: [number, string]
  }
  if (result.error) throw new HomeError(result.error[1], result.error[0], 'delete_failed')
  removeEntity(entity.id)
  forgetWebOriginated(entity.id)
  return { id: entity.id, removed: result.removed ?? [] }
})
