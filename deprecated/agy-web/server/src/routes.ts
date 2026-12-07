import { randomUUID } from 'node:crypto'
import type http from 'node:http'
import {
  buildEntityUri,
  parseEntityUri,
  tryParseEntityUri,
  type EntityCard,
  type EntityMeta,
  type EntityUri,
  type ObjectStatus,
} from '@ursi/entity'
import { AGY_BIN, AGY_HOME, AgyError, BODY_LIMIT, FS_WEB_URL, ITEMS_DIR } from './config.ts'
import { getAgyUsage } from './agy-usage.ts'
import {
  detectHeartbeatPlugin,
  getAgySession,
  getCollectionCursor,
  getRemoteSyncStats,
  installHeartbeatPlugin,
  listAgySessions,
  listSessionArtifacts,
  onCollectionChange,
  registerLocalSession,
  removeHeartbeatFile,
  removeLocalSession,
  resolveCwdUri,
  syncAgySessions,
} from './live-sessions.ts'
import { ensureLocalDir, getResourceEngine, isRemoteEnabled } from './remote.ts'
import { isTmuxAvailable, killManagedTmuxSession } from './pty-bridge.ts'
import {
  abortAgySessionTask,
  getAgyTask,
  listAgyTasks,
  startAgySessionTask,
  taskCapacity,
  type StartAgyTaskOptions,
} from './task-runner.ts'
import { readJsonBody as readJsonShared, sendError, sendJson } from '@ursi/http-server'
import type { AgySessionEntity, CollectionFrame } from './types.ts'

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  try {
    return await readJsonShared<T>(req, BODY_LIMIT)
  } catch (error) {
    if (error instanceof SyntaxError) throw new AgyError('请求体不是合法的 JSON', 400, 'bad_json')
    throw new AgyError((error as Error).message, 413, 'payload_too_large')
  }
}

// ---------------------------------------------------------------------------
// SSE 集合流订阅管理
// ---------------------------------------------------------------------------

const sseClients = new Set<http.ServerResponse>()
let streamBound = false

function writeSseFrame(res: http.ServerResponse, frame: CollectionFrame): boolean {
  if (res.writableEnded || res.destroyed) { sseClients.delete(res); return false }
  try { res.write(`data: ${JSON.stringify(frame)}\n\n`); return true } catch { sseClients.delete(res); return false }
}

function ensureStreamBound(): void {
  if (streamBound) return
  streamBound = true
  onCollectionChange((change) => {
    if (sseClients.size === 0) return
    const frames: CollectionFrame[] = []
    if (change.removed.length > 0) frames.push({ type: 'removed', revision: change.revision, ids: change.removed })
    if (change.upserted.length > 0) frames.push({ type: 'upserted', revision: change.revision, sessions: change.upserted })
    for (const frame of frames) for (const client of [...sseClients]) writeSseFrame(client, frame)
  })
}

export function closeAllSseClients(): void {
  for (const client of sseClients) try { client.end() } catch { /* ignore */ }
  sseClients.clear()
}

// ---------------------------------------------------------------------------
// 共享映射与路由表
// ---------------------------------------------------------------------------

const sessionStatus = (s: AgySessionEntity): ObjectStatus =>
  s.state === 'running' ? 'in_progress' : s.state === 'idle' && !s.firstMessage ? 'pending' : 'completed'

function toSessionCard(s: AgySessionEntity, uri?: EntityUri): EntityCard {
  return {
    uri: uri ?? buildEntityUri({ app: 'agy', entityType: 'object', kind: 'session', localId: s.id }),
    app: 'agy',
    entityType: 'object',
    kind: 'session',
    status: sessionStatus(s),
    title: s.title || s.firstMessage || `Agy ${s.id.slice(0, 8)}`,
    locationUri: s.locationUri || undefined,
    badges: [
      { label: s.state, tone: s.state === 'running' ? 'strong' : 'neutral' },
      ...(s.model?.modelId ? [{ label: s.model.modelId, tone: 'muted' as const }] : []),
    ],
    fields: s.projectName ? [{ key: 'project', label: '项目', value: s.projectName }] : undefined,
    createdAt: new Date(s.telemetry.startedAt).toISOString(),
    updatedAt: new Date(s.disk?.updatedAt ?? s.telemetry.startedAt).toISOString(),
  }
}

function registerChat(opts: { cwd?: string; title?: string; model?: string; mode?: string; effort?: string; initialPrompt?: string }): string {
  const resolved = resolveCwdUri(opts.cwd)
  const id = randomUUID()
  const now = Date.now()
  registerLocalSession({
    id,
    kind: 'chat',
    cwd: resolved.kind === 'ssh' ? resolved.locationUri : resolved.cwd,
    title: opts.title?.trim() || null,
    firstMessage: opts.initialPrompt?.trim() || null,
    model: opts.model?.trim() || null,
    mode: opts.mode?.trim() || 'auto',
    effort: opts.effort?.trim() || null,
    startedAt: now,
    updatedAt: now,
    pid: process.pid,
    status: 'idle',
  })
  return id
}

interface RouteCtx {
  req: http.IncomingMessage
  res: http.ServerResponse
  url: URL
  params: string[]
}

const isRefresh = (url: URL) => url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true'
const isTruthy = (url: URL, key: string) => url.searchParams.get(key) === '1' || url.searchParams.get(key) === 'true'

const ROUTES: Array<[string, string | RegExp, (ctx: RouteCtx) => Promise<void> | void]> = [
  ['GET', '/api/sessions/events', ({ req, res }) => {
    ensureStreamBound()
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    const cursor = getCollectionCursor()
    sseClients.add(res)
    writeSseFrame(res, { type: 'snapshot', epoch: cursor.epoch, revision: cursor.revision, reason: 'connected', heartbeatDetected: true, sessions: listAgySessions({ includeHistory: false }) })
    res.flushHeaders()
    const ping = setInterval(() => writeSseFrame(res, { type: 'heartbeat', revision: getCollectionCursor().revision }), 15_000)
    ping.unref?.()
    const cleanup = () => { clearInterval(ping); sseClients.delete(res) }
    req.on('close', cleanup)
    res.on('close', cleanup)
  }],
  ['GET', '/api/sessions', ({ res, url }) => {
    const includeHistory = isTruthy(url, 'includeHistory')
    const cursor = getCollectionCursor()
    const since = Number(url.searchParams.get('since') ?? '')
    if (!includeHistory && Number.isFinite(since) && since === cursor.revision) {
      return sendJson(res, 200, { ...cursor, notModified: true, heartbeatDetected: true })
    }
    sendJson(res, 200, { ...cursor, heartbeatDetected: true, sessions: listAgySessions({ includeHistory }) })
  }],
  ['POST', '/api/sessions', async ({ req, res }) => {
    const body = await readJsonBody<{ cwd?: string; title?: string; model?: string; mode?: string; effort?: string; initialPrompt?: string }>(req)
    sendJson(res, 201, { session: getAgySession(registerChat(body)) })
  }],
  ['GET', /^\/api\/sessions\/([^/]+)$/, async ({ res, params }) => {
    const id = decodeURIComponent(params[0])
    await syncAgySessions(AGY_HOME, { refreshSummaries: true })
    const session = getAgySession(id)
    if (!session) throw new AgyError(`找不到会话：${id}`, 404, 'session_not_found')
    sendJson(res, 200, { session, artifacts: await listSessionArtifacts(session) })
  }],
  ['DELETE', /^\/api\/sessions\/([^/]+)$/, async ({ res, params }) => {
    const id = decodeURIComponent(params[0])
    const existing = getAgySession(id)
    if (existing && existing.originated !== 'web') {
      return sendJson(res, 200, { id, killedTmux: false, removed: false, externalProtected: true })
    }
    abortAgySessionTask(id)
    const killedTmux = await killManagedTmuxSession(id, null, existing?.locationUri)
    await removeHeartbeatFile(id, existing?.locationUri)
    removeLocalSession(id)
    sendJson(res, 200, { id, killedTmux, removed: true })
  }],
  ['POST', /^\/api\/sessions\/([^/]+)\/abort$/, async ({ res, params }) => {
    const id = decodeURIComponent(params[0])
    const taskAborted = abortAgySessionTask(id)
    const tmuxKilled = !taskAborted ? await killManagedTmuxSession(id, null, getAgySession(id)?.locationUri) : false
    if (!taskAborted && !tmuxKilled) throw new AgyError(`会话 ${id} 没有正在运行的本机任务或受管终端`, 409, 'session_not_local')
    sendJson(res, 200, { id, aborted: true, taskAborted, tmuxKilled })
  }],
  ['POST', '/api/session-tasks', async ({ req, res }) => {
    const body = await readJsonBody<StartAgyTaskOptions & { wait?: boolean }>(req)
    const wait = body.wait === true
    const { task, session } = await startAgySessionTask(body, wait)
    sendJson(res, wait ? 200 : 201, { task, session })
  }],
  ['GET', '/api/session-tasks', ({ res }) => sendJson(res, 200, { tasks: listAgyTasks(), capacity: taskCapacity() })],
  ['GET', /^\/api\/session-tasks\/([^/]+)$/, ({ res, params }) => {
    const id = decodeURIComponent(params[0])
    const task = getAgyTask(id)
    if (!task) throw new AgyError(`找不到无头任务：${id}`, 404, 'task_not_found')
    sendJson(res, 200, { task, session: getAgySession(id) })
  }],
  ['GET', '/api/usage', async ({ res, url }) => sendJson(res, 200, await getAgyUsage({ force: isRefresh(url) }))],
  ['GET', '/api/plugin', async ({ res }) => sendJson(res, 200, await detectHeartbeatPlugin())],
  ['POST', '/api/plugin/install', async ({ res }) => sendJson(res, 200, await installHeartbeatPlugin())],
  ['GET', '/api/entity/meta', ({ res }) => {
    const meta: EntityMeta = {
      app: 'agy',
      title: 'Agy',
      primaryObjectKind: 'session',
      objectKinds: [{ kind: 'session', label: 'Agy 会话' }],
      itemKinds: [{ kind: 'prompt', label: '单次问答' }],
    }
    sendJson(res, 200, meta)
  }],
  ['GET', '/api/entity/objects', ({ res, url }) => {
    const statuses = url.searchParams.getAll('status')
    const query = (url.searchParams.get('query') ?? '').trim().toLowerCase()
    const location = url.searchParams.get('locationUri') ?? ''
    const limit = Number(url.searchParams.get('limit') ?? '50')
    const cards: EntityCard[] = []
    for (const s of listAgySessions({ includeHistory: true })) {
      if (statuses.length > 0 && !statuses.includes(sessionStatus(s))) continue
      if (location && s.locationUri !== location && s.cwd !== location) continue
      const card = toSessionCard(s)
      if (query && !card.title.toLowerCase().includes(query)) continue
      cards.push(card)
      if (cards.length >= limit) break
    }
    sendJson(res, 200, cards)
  }],
  ['POST', '/api/entity/resolve', async ({ req, res }) => {
    const body = await readJsonBody<{ uris?: EntityUri[] }>(req)
    const cards: EntityCard[] = []
    const missing: EntityUri[] = []
    for (const rawUri of Array.isArray(body.uris) ? body.uris : []) {
      const parsed = tryParseEntityUri(rawUri)
      if (!parsed || parsed.app !== 'agy') { missing.push(rawUri); continue }
      if (parsed.entityType === 'object' && parsed.kind === 'session') {
        const s = getAgySession(parsed.localId)
        if (s) cards.push(toSessionCard(s, parsed.uri))
        else missing.push(rawUri)
      } else if (parsed.entityType === 'item' && parsed.kind === 'prompt') {
        try {
          cards.push(JSON.parse((await getResourceEngine().read(`file://${ITEMS_DIR}`, [`${parsed.localId}.json`])).content) as EntityCard)
        } catch {
          missing.push(rawUri)
        }
      } else {
        missing.push(rawUri)
      }
    }
    sendJson(res, 200, { cards, relations: [], missing })
  }],
  ['POST', '/api/entity/prompt', async ({ req, res }) => {
    const body = await readJsonBody<StartAgyTaskOptions & { caller?: string; wait?: boolean }>(req)
    if (!body.caller) throw new AgyError('缺少 caller 实体 URI', 400, 'invalid_caller')
    parseEntityUri(body.caller)
    const { task, session } = await startAgySessionTask(body, body.wait !== false)
    const localId = `prm_${task.sessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12)}`
    const uri = buildEntityUri({ app: 'agy', entityType: 'item', kind: 'prompt', localId })
    const now = new Date().toISOString()
    const answer = task.answer ?? ''
    const card: EntityCard = {
      uri,
      app: 'agy',
      entityType: 'item',
      kind: 'prompt',
      title: `Agy 问答: ${body.instruct.slice(0, 48)}`,
      locationUri: session?.locationUri || undefined,
      badges: body.model ? [{ label: body.model, tone: 'muted' }] : undefined,
      fields: [{ key: 'sessionId', label: '会话', value: task.sessionId, format: 'mono' }],
      excerpt: { format: 'markdown', content: answer || '(无输出)' },
      createdAt: now,
      updatedAt: now,
    }
    await ensureLocalDir(ITEMS_DIR)
    await getResourceEngine().write(`file://${ITEMS_DIR}`, [`${localId}.json`], `${JSON.stringify(card, null, 2)}\n`, { overwrite: true })
    sendJson(res, 200, { entity: uri, entityType: 'item', data: { sessionId: task.sessionId, answer } })
  }],
  ['POST', '/api/entity/spawn', async ({ req, res }) => {
    const body = await readJsonBody<{ caller?: string; cwd?: string; title?: string; model?: string; initialPrompt?: string }>(req)
    if (!body.caller) throw new AgyError('缺少 caller 实体 URI', 400, 'invalid_caller')
    parseEntityUri(body.caller)
    const id = registerChat({ ...body, mode: 'auto' })
    sendJson(res, 201, { entity: buildEntityUri({ app: 'agy', entityType: 'object', kind: 'session', localId: id }), entityType: 'object', data: { sessionId: id } })
  }],
]

export async function handleApiRequest(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean> {
  if (pathname === '/healthz' || pathname === '/api/health') {
    const [plugin, agyHomeExists, tmuxAvailable] = await Promise.all([
      detectHeartbeatPlugin(),
      getResourceEngine().stat(`file://${AGY_HOME}`, []).then(() => true, () => false),
      isTmuxAvailable(),
    ])
    sendJson(res, 200, {
      status: 'ok',
      agyHome: AGY_HOME,
      agyHomeExists,
      agyBin: AGY_BIN,
      tmuxAvailable,
      fsWebApi: FS_WEB_URL,
      remoteEnabled: isRemoteEnabled(),
      remoteSync: getRemoteSyncStats(),
      heartbeatPlugin: plugin,
      activeSessions: listAgySessions({ includeHistory: false }).length,
      tasks: taskCapacity(),
    })
    return true
  }
  if (!pathname.startsWith('/api/')) return false

  const method = req.method ?? 'GET'
  const url = new URL(req.url ?? '/', 'http://localhost')
  try {
    for (const [m, pattern, handler] of ROUTES) {
      if (m !== method) continue
      if (typeof pattern === 'string') {
        if (pathname === pattern) { await handler({ req, res, url, params: [] }); return true }
      } else {
        const match = pathname.match(pattern)
        if (match) { await handler({ req, res, url, params: match.slice(1) }); return true }
      }
    }
    sendError(res, 404, 'not_found', `未知 API：${method} ${pathname}`)
  } catch (err) {
    if (err instanceof AgyError) sendError(res, err.status, err.code, err.message, err.details)
    else sendError(res, 500, 'internal', err instanceof Error ? err.message : String(err))
  }
  return true
}
