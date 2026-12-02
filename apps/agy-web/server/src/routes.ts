import { randomUUID } from 'node:crypto'
import type http from 'node:http'
import path from 'node:path'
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
import { getAgyCliConfig } from './agy-config.ts'
import { getAgyUsage } from './agy-usage.ts'
import {
  detectHeartbeatPlugin,
  getAgySession,
  getCollectionCursor,
  getRemoteSyncStats,
  installHeartbeatPlugin,
  listAgySessions,
  listBrainArtifacts,
  listBrainArtifactsRemote,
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
import type { CollectionFrame } from './types.ts'

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

export function sendError(
  res: http.ServerResponse,
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): void {
  sendJson(res, status, {
    error: {
      code,
      message,
      ...(Object.keys(details).length > 0 ? { details } : {}),
    },
  })
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    total += buf.length
    if (total > BODY_LIMIT) {
      throw new AgyError(`请求体超过 ${BODY_LIMIT} 字节上限`, 413, 'payload_too_large')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {} as T
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new AgyError('请求体不是合法的 JSON', 400, 'bad_json')
  }
}

// ---------------------------------------------------------------------------
// SSE 集合流订阅管理
// ---------------------------------------------------------------------------

const sseClients = new Set<http.ServerResponse>()
let streamBound = false

function writeSseFrame(res: http.ServerResponse, frame: CollectionFrame): boolean {
  if (res.writableEnded || res.destroyed) {
    sseClients.delete(res)
    return false
  }
  try {
    res.write(`data: ${JSON.stringify(frame)}\n\n`)
    return true
  } catch {
    sseClients.delete(res)
    return false
  }
}

function ensureStreamBound(): void {
  if (streamBound) return
  streamBound = true
  onCollectionChange((change) => {
    if (sseClients.size === 0) return
    if (change.removed.length > 0) {
      for (const client of [...sseClients]) {
        writeSseFrame(client, {
          type: 'removed',
          revision: change.revision,
          ids: change.removed,
        })
      }
    }
    if (change.upserted.length > 0) {
      for (const client of [...sseClients]) {
        writeSseFrame(client, {
          type: 'upserted',
          revision: change.revision,
          sessions: change.upserted,
        })
      }
    }
  })
}

export function closeAllSseClients(): void {
  for (const client of sseClients) {
    try {
      client.end()
    } catch {
      // ignore
    }
  }
  sseClients.clear()
}

// ---------------------------------------------------------------------------
// API 请求分发器
// ---------------------------------------------------------------------------

export async function handleApiRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
): Promise<boolean> {
  if (pathname === '/healthz' || pathname === '/api/health') {
    const cap = taskCapacity()
    const [plugin, agyHomeExists, tmuxAvailable] = await Promise.all([
      detectHeartbeatPlugin(),
      getResourceEngine()
        .stat(`file://${AGY_HOME}`, [])
        .then(() => true, () => false),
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
      tasks: cap,
    })
    return true
  }

  if (!pathname.startsWith('/api/')) return false

  const method = req.method ?? 'GET'
  const url = new URL(req.url ?? '/', 'http://localhost')

  try {
    // 1. GET /api/sessions/events (SSE 活跃会话集合流)
    if (method === 'GET' && pathname === '/api/sessions/events') {
      ensureStreamBound()
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      const cursor = getCollectionCursor()
      const snapshot: CollectionFrame = {
        type: 'snapshot',
        epoch: cursor.epoch,
        revision: cursor.revision,
        reason: 'connected',
        heartbeatDetected: true,
        sessions: listAgySessions({ includeHistory: false }),
      }
      sseClients.add(res)
      writeSseFrame(res, snapshot)
      res.flushHeaders()

      const ping = setInterval(() => {
        writeSseFrame(res, { type: 'heartbeat', revision: getCollectionCursor().revision })
      }, 15_000)
      ping.unref?.()

      const cleanup = () => {
        clearInterval(ping)
        sseClients.delete(res)
      }
      req.on('close', cleanup)
      res.on('close', cleanup)
      return true
    }

    // 2. GET /api/sessions (活跃会话或含历史会话列表)
    if (method === 'GET' && pathname === '/api/sessions') {
      const includeHistory =
        url.searchParams.get('includeHistory') === '1' ||
        url.searchParams.get('includeHistory') === 'true'
      const cursor = getCollectionCursor()
      const since = Number(url.searchParams.get('since') ?? '')
      if (!includeHistory && Number.isFinite(since) && since === cursor.revision) {
        sendJson(res, 200, {
          ...cursor,
          notModified: true,
          heartbeatDetected: true,
        })
        return true
      }
      const sessions = listAgySessions({ includeHistory })
      sendJson(res, 200, {
        ...cursor,
        heartbeatDetected: true,
        sessions,
      })
      return true
    }

    // 3. POST /api/sessions (预建一个新 TUI 会话)
    if (method === 'POST' && pathname === '/api/sessions') {
      const body = await readJsonBody<{
        cwd?: string
        title?: string
        model?: string
        mode?: string
        effort?: string
        initialPrompt?: string
      }>(req)
      const resolved = resolveCwdUri(body.cwd)
      const id = randomUUID()
      const now = Date.now()
      registerLocalSession({
        id,
        kind: 'chat',
        cwd: resolved.kind === 'ssh' ? resolved.locationUri : resolved.cwd,
        title: body.title?.trim() || null,
        firstMessage: body.initialPrompt?.trim() || null,
        model: body.model?.trim() || null,
        mode: body.mode?.trim() || 'auto',
        effort: body.effort?.trim() || null,
        startedAt: now,
        updatedAt: now,
        pid: process.pid,
        status: 'idle',
      })
      const session = getAgySession(id)
      sendJson(res, 201, { session })
      return true
    }

    // 4. GET /api/sessions/:id (单个会话详情 + brain artifacts 列表)
    const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/)
    if (method === 'GET' && sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1])
      await syncAgySessions(AGY_HOME, { refreshSummaries: true })
      const session = getAgySession(id)
      if (!session) {
        throw new AgyError(`找不到会话：${id}`, 404, 'session_not_found')
      }
      let artifacts: Awaited<ReturnType<typeof listBrainArtifacts>>
      if (session.locationUri.startsWith('ssh://')) {
        const device = session.locationUri.slice('ssh://'.length).split('/')[0] ?? ''
        artifacts = device ? await listBrainArtifactsRemote(device, id) : []
      } else {
        artifacts = await listBrainArtifacts(AGY_HOME, id)
      }
      sendJson(res, 200, {
        session,
        artifacts,
      })
      return true
    }

    // 5. DELETE /api/sessions/:id (关闭受管 TUI 会话并移除本地登记；外部终端会话受保护，不杀外部进程)
    if (method === 'DELETE' && sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1])
      const existing = getAgySession(id)
      if (existing && existing.originated !== 'web') {
        sendJson(res, 200, {
          id,
          killedTmux: false,
          removed: false,
          externalProtected: true,
        })
        return true
      }
      abortAgySessionTask(id)
      let killedTmux = await killManagedTmuxSession(id)
      if (!killedTmux && existing?.locationUri.startsWith('ssh://')) {
        try {
          const res = await getResourceEngine().exec(
            existing.locationUri,
            'tmux',
            ['kill-session', '-t', existing.capabilities.tmuxSession ?? `agy-${id.slice(0, 12)}`],
            4_000,
          )
          killedTmux = res.exitCode === 0
        } catch {
          // ignore
        }
      }
      await removeHeartbeatFile(id)
      removeLocalSession(id)
      sendJson(res, 200, { id, killedTmux, removed: true })
      return true
    }

    // 6. POST /api/sessions/:id/abort (中止任务或受管会话)
    const abortMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/abort$/)
    if (method === 'POST' && abortMatch) {
      const id = decodeURIComponent(abortMatch[1])
      const taskAborted = abortAgySessionTask(id)
      const tmuxKilled = !taskAborted ? await killManagedTmuxSession(id) : false
      if (!taskAborted && !tmuxKilled) {
        throw new AgyError(`会话 ${id} 没有正在运行的本机任务或受管终端`, 409, 'session_not_local')
      }
      sendJson(res, 200, { id, aborted: true, taskAborted, tmuxKilled })
      return true
    }

    // 7. POST /api/session-tasks (发起无头 prompt() 一次性任务)
    if (method === 'POST' && pathname === '/api/session-tasks') {
      const body = await readJsonBody<StartAgyTaskOptions & { wait?: boolean }>(req)
      const wait = body.wait === true
      const { task, session } = await startAgySessionTask(body, wait)
      sendJson(res, wait ? 200 : 201, { task, session })
      return true
    }

    // 8. GET /api/session-tasks (无头任务列表)
    if (method === 'GET' && pathname === '/api/session-tasks') {
      sendJson(res, 200, {
        tasks: listAgyTasks(),
        capacity: taskCapacity(),
      })
      return true
    }

    // 9. GET /api/session-tasks/:id (查询单个无头任务)
    const taskMatch = pathname.match(/^\/api\/session-tasks\/([^/]+)$/)
    if (method === 'GET' && taskMatch) {
      const id = decodeURIComponent(taskMatch[1])
      const task = getAgyTask(id)
      if (!task) {
        throw new AgyError(`找不到无头任务：${id}`, 404, 'task_not_found')
      }
      sendJson(res, 200, { task, session: getAgySession(id) })
      return true
    }

    // 10. GET /api/config (读取 Agy CLI settings.json 与 `agy models` 可用模型列表)
    if (method === 'GET' && pathname === '/api/config') {
      const refresh =
        url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true'
      const config = await getAgyCliConfig({ refresh })
      sendJson(res, 200, config)
      return true
    }

    // 11. GET /api/usage (agy 账号额度；服务端缓存 5 分钟，?refresh=1 强制重读)
    if (method === 'GET' && pathname === '/api/usage') {
      const refresh =
        url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true'
      sendJson(res, 200, await getAgyUsage({ force: refresh }))
      return true
    }

    // 12. GET /api/plugin & POST /api/plugin/install (查询或安装 agy-session-heartbeat 插件)
    if (method === 'GET' && pathname === '/api/plugin') {
      sendJson(res, 200, await detectHeartbeatPlugin())
      return true
    }
    if (method === 'POST' && pathname === '/api/plugin/install') {
      const result = await installHeartbeatPlugin()
      sendJson(res, 200, result)
      return true
    }

    // 13. 公共实体与动作契约 (@ursi/entity)
    if (method === 'GET' && pathname === '/api/entity/meta') {
      const meta: EntityMeta = {
        app: 'agy',
        title: 'Agy',
        primaryObjectKind: 'session',
        objectKinds: [{ kind: 'session', label: 'Agy 会话' }],
        itemKinds: [{ kind: 'prompt', label: '单次问答' }],
      }
      sendJson(res, 200, meta)
      return true
    }

    if (method === 'GET' && pathname === '/api/entity/objects') {
      const statusParam = url.searchParams.getAll('status')
      const queryParam = (url.searchParams.get('query') ?? '').trim().toLowerCase()
      const locationParam = url.searchParams.get('locationUri') ?? ''
      const limit = Number(url.searchParams.get('limit') ?? '50')
      const sessions = listAgySessions({ includeHistory: true })
      const cards: EntityCard[] = []
      for (const s of sessions) {
        const status: ObjectStatus =
          s.state === 'running'
            ? 'in_progress'
            : s.state === 'idle' && !s.firstMessage
              ? 'pending'
              : 'completed'
        if (statusParam.length > 0 && !statusParam.includes(status)) continue
        if (locationParam && s.locationUri !== locationParam && s.cwd !== locationParam) continue
        const title = s.title || s.firstMessage || `Agy ${s.id.slice(0, 8)}`
        if (queryParam && !title.toLowerCase().includes(queryParam)) continue
        const startedAt = s.telemetry.startedAt
        const updatedAt = s.disk?.updatedAt ?? s.telemetry.startedAt
        cards.push({
          uri: buildEntityUri({ app: 'agy', entityType: 'object', kind: 'session', localId: s.id }),
          app: 'agy',
          entityType: 'object',
          kind: 'session',
          status,
          title,
          locationUri: s.locationUri || undefined,
          badges: [
            { label: s.state, tone: s.state === 'running' ? 'strong' : 'neutral' },
            ...(s.model?.modelId ? [{ label: s.model.modelId, tone: 'muted' as const }] : []),
          ],
          fields: s.projectName ? [{ key: 'project', label: '项目', value: s.projectName }] : undefined,
          createdAt: new Date(startedAt).toISOString(),
          updatedAt: new Date(updatedAt).toISOString(),
        })
        if (cards.length >= limit) break
      }
      sendJson(res, 200, cards)
      return true
    }

    if (method === 'POST' && pathname === '/api/entity/resolve') {
      const body = await readJsonBody<{ uris?: EntityUri[] }>(req)
      const uris = Array.isArray(body.uris) ? body.uris : []
      const cards: EntityCard[] = []
      const missing: EntityUri[] = []
      for (const rawUri of uris) {
        const parsed = tryParseEntityUri(rawUri)
        if (!parsed || parsed.app !== 'agy') {
          missing.push(rawUri)
          continue
        }
        if (parsed.entityType === 'object' && parsed.kind === 'session') {
          const s = getAgySession(parsed.localId)
          if (!s) {
            missing.push(rawUri)
            continue
          }
          const status: ObjectStatus =
            s.state === 'running'
              ? 'in_progress'
              : s.state === 'idle' && !s.firstMessage
                ? 'pending'
                : 'completed'
          cards.push({
            uri: parsed.uri,
            app: 'agy',
            entityType: 'object',
            kind: 'session',
            status,
            title: s.title || s.firstMessage || `Agy ${s.id.slice(0, 8)}`,
            locationUri: s.locationUri || undefined,
            badges: [{ label: s.state, tone: 'neutral' }],
            createdAt: new Date(s.telemetry.startedAt).toISOString(),
            updatedAt: new Date(s.disk?.updatedAt ?? s.telemetry.startedAt).toISOString(),
          })
          continue
        }
        if (parsed.entityType === 'item' && parsed.kind === 'prompt') {
          try {
            const { content } = await getResourceEngine().read(`file://${ITEMS_DIR}`, [`${parsed.localId}.json`])
            cards.push(JSON.parse(content) as EntityCard)
            continue
          } catch {
            // ignore
          }
          missing.push(rawUri)
          continue
        }
        missing.push(rawUri)
      }
      sendJson(res, 200, { cards, relations: [], missing })
      return true
    }

    if (method === 'POST' && pathname === '/api/entity/prompt') {
      const body = await readJsonBody<StartAgyTaskOptions & { caller?: string; wait?: boolean }>(req)
      if (!body.caller) {
        throw new AgyError('缺少 caller 实体 URI', 400, 'invalid_caller')
      }
      parseEntityUri(body.caller)
      const wait = body.wait !== false
      const { task, session } = await startAgySessionTask(body, wait)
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
      const engine = getResourceEngine()
      await ensureLocalDir(ITEMS_DIR)
      await engine.write(
        `file://${ITEMS_DIR}`,
        [`${localId}.json`],
        `${JSON.stringify(card, null, 2)}\n`,
        { overwrite: true },
      )
      sendJson(res, 200, {
        entity: uri,
        entityType: 'item',
        data: { sessionId: task.sessionId, answer },
      })
      return true
    }

    if (method === 'POST' && pathname === '/api/entity/spawn') {
      const body = await readJsonBody<{
        caller?: string
        cwd?: string
        title?: string
        model?: string
        initialPrompt?: string
      }>(req)
      if (!body.caller) {
        throw new AgyError('缺少 caller 实体 URI', 400, 'invalid_caller')
      }
      parseEntityUri(body.caller)
      const resolved = resolveCwdUri(body.cwd)
      const id = randomUUID()
      const now = Date.now()
      registerLocalSession({
        id,
        kind: 'chat',
        cwd: resolved.kind === 'ssh' ? resolved.locationUri : resolved.cwd,
        title: body.title?.trim() || null,
        firstMessage: body.initialPrompt?.trim() || null,
        model: body.model?.trim() || null,
        mode: 'auto',
        effort: null,
        startedAt: now,
        updatedAt: now,
        pid: process.pid,
        status: 'idle',
      })
      const uri = buildEntityUri({ app: 'agy', entityType: 'object', kind: 'session', localId: id })
      sendJson(res, 201, { entity: uri, entityType: 'object', data: { sessionId: id } })
      return true
    }

    sendError(res, 404, 'not_found', `未知 API：${method} ${pathname}`)
    return true
  } catch (err) {
    if (err instanceof AgyError) {
      sendError(res, err.status, err.code, err.message, err.details)
    } else {
      const message = err instanceof Error ? err.message : String(err)
      sendError(res, 500, 'internal', message)
    }
    return true
  }
}

// ---------------------------------------------------------------------------
// 静态页面托管
// ---------------------------------------------------------------------------

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

export function createStaticHandler(staticDir: string) {
  const staticRootUri = `file://${staticDir}`
  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    let pathname = '/'
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      res.writeHead(400).end('bad request')
      return
    }
    const rawSegments = pathname.split('/').filter((s) => s.length > 0 && s !== '.')
    if (rawSegments.some((s) => s === '..')) {
      res.writeHead(403).end('forbidden')
      return
    }
    const engine = getResourceEngine()
    let segments = rawSegments.length > 0 ? rawSegments : ['index.html']
    try {
      const info = await engine.stat(staticRootUri, segments)
      if (info.type === 'dir') segments = [...segments, 'index.html']
    } catch {
      segments = ['index.html']
    }
    try {
      const { data: content } = await engine.download(staticRootUri, segments)
      const ext = path.extname(segments[segments.length - 1] ?? '')
      res.writeHead(200, {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Content-Length': content.length,
        'Cache-Control': 'no-cache',
      })
      res.end(content)
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found')
    }
  }
}
