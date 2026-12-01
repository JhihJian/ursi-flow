import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  buildEntityUri,
  parseEntityUri,
  tryParseEntityUri,
  type EntityCard,
  type EntityMeta,
  type EntityRelation,
  type EntityUri,
  type ObjectStatus,
} from '@ursi/entity'
import { RouterStoreError, type RouterStateStore } from './store.ts'
import type { RouterPresetRule, RouterTicket, RouterTicketStage } from './types.ts'

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

const VALID_STAGES = new Set<RouterTicketStage>([
  'plan_review',
  'running',
  'result_review',
  'closed',
])

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  sendJson(res, status, {
    error: { code, message },
  })
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  const maxBytes = 2 * 1024 * 1024
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new RouterStoreError(400, 'bad_request', '请求体超过 2MB 上限')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON 根必须是对象')
    }
    return parsed as Record<string, unknown>
  } catch {
    throw new RouterStoreError(400, 'bad_request', '请求体不是合法的 JSON 对象')
  }
}

export function createApiHandler(deps: { store: RouterStateStore }) {
  const { store } = deps

  return async function handleApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const { pathname } = url
    if (pathname !== '/api' && !pathname.startsWith('/api/')) {
      return false
    }

    const method = req.method ?? 'GET'

    try {
      if (pathname === '/api/health' && method === 'GET') {
        const snap = store.getSnapshot()
        sendJson(res, 200, {
          ok: true,
          stateFile: store.stateFile,
          ticketCount: snap.tickets.length,
          ruleCount: snap.rules.length,
        })
        return true
      }

      if (pathname === '/api/overview' && method === 'GET') {
        sendJson(res, 200, store.getSnapshot())
        return true
      }

      if (pathname === '/api/tickets' && method === 'GET') {
        sendJson(res, 200, { tickets: store.listTickets() })
        return true
      }

      if (pathname === '/api/tickets' && method === 'POST') {
        const body = await readJsonBody(req)
        const payload = (body.ticket ?? body) as Partial<RouterTicket>
        if (!payload || typeof payload.title !== 'string' || !payload.title.trim()) {
          sendError(res, 400, 'bad_request', '工单必须包含非空字符串 title')
          return true
        }
        if (typeof payload.brief !== 'string') {
          sendError(res, 400, 'bad_request', '工单必须包含字符串字段 brief')
          return true
        }
        const now = new Date().toISOString()
        const id =
          typeof payload.id === 'string' && payload.id.trim()
            ? payload.id.trim()
            : `rtk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
        const stage =
          typeof payload.stage === 'string' && VALID_STAGES.has(payload.stage as RouterTicketStage)
            ? (payload.stage as RouterTicketStage)
            : 'plan_review'

        const ticket: RouterTicket = {
          id,
          title: payload.title.trim(),
          brief: payload.brief,
          tags: Array.isArray(payload.tags)
            ? payload.tags.filter((t): t is string => typeof t === 'string')
            : [],
          source: typeof payload.source === 'string' && payload.source.trim() ? payload.source.trim() : 'manual',
          stage,
          resolution:
            payload.resolution === 'delivered' || payload.resolution === 'rejected'
              ? payload.resolution
              : null,
          resolutionReason:
            typeof payload.resolutionReason === 'string' ? payload.resolutionReason : null,
          references: Array.isArray(payload.references) ? payload.references : [],
          planMarkdown:
            typeof payload.planMarkdown === 'string' ? payload.planMarkdown : '',
          executorId:
            typeof payload.executorId === 'string' && payload.executorId.trim()
              ? payload.executorId.trim()
              : 'default',
          executorOptions:
            payload.executorOptions &&
            typeof payload.executorOptions === 'object' &&
            !Array.isArray(payload.executorOptions)
              ? payload.executorOptions
              : {},
          runId: typeof payload.runId === 'string' ? payload.runId : null,
          output: typeof payload.output === 'string' ? payload.output : '',
          diff: typeof payload.diff === 'string' ? payload.diff : '',
          annotations: Array.isArray(payload.annotations) ? payload.annotations : [],
          revisionCount: typeof payload.revisionCount === 'number' ? payload.revisionCount : 0,
          timeline: Array.isArray(payload.timeline) ? payload.timeline : [],
          createdAt: typeof payload.createdAt === 'string' ? payload.createdAt : now,
          updatedAt: now,
        }
        const saved = store.upsertTicket(ticket)
        sendJson(res, 200, { ticket: saved })
        return true
      }

      const ticketMatch = /^\/api\/tickets\/([^/]+)$/.exec(pathname)
      if (ticketMatch) {
        const ticketId = decodeURIComponent(ticketMatch[1]!)
        if (method === 'GET') {
          const ticket = store.getTicket(ticketId)
          if (!ticket) {
            sendError(res, 404, 'not_found', `未找到工单: ${ticketId}`)
            return true
          }
          sendJson(res, 200, { ticket })
          return true
        }
        if (method === 'PUT' || method === 'PATCH') {
          const body = await readJsonBody(req)
          const partial = (body.ticket ?? body) as Partial<RouterTicket>
          const updated = store.patchTicket(ticketId, partial)
          sendJson(res, 200, { ticket: updated })
          return true
        }
        if (method === 'DELETE') {
          const ok = store.deleteTicket(ticketId)
          if (!ok) {
            sendError(res, 404, 'not_found', `未找到工单: ${ticketId}`)
            return true
          }
          sendJson(res, 200, { ok: true, deletedId: ticketId })
          return true
        }
      }

      if (pathname === '/api/rules' && method === 'GET') {
        sendJson(res, 200, { rules: store.listRules() })
        return true
      }

      if (pathname === '/api/rules' && method === 'PUT') {
        const body = await readJsonBody(req)
        if (!Array.isArray(body.rules)) {
          sendError(res, 400, 'bad_request', '请求体需包含数组字段 rules')
          return true
        }
        const rules = store.saveRules(body.rules as RouterPresetRule[])
        sendJson(res, 200, { rules })
        return true
      }

      // 公共实体与关系接口 (@ursi/entity)
      const stageToStatus = (stage: RouterTicketStage): ObjectStatus => {
        if (stage === 'plan_review') return 'pending'
        if (stage === 'closed') return 'completed'
        return 'in_progress'
      }

      const ticketToCard = (t: RouterTicket): EntityCard => ({
        uri: buildEntityUri({ app: 'router', entityType: 'object', kind: 'ticket', localId: t.id }),
        app: 'router',
        entityType: 'object',
        kind: 'ticket',
        status: stageToStatus(t.stage),
        title: t.title,
        badges: [
          { label: t.stage, tone: t.stage === 'running' ? 'strong' : 'neutral' },
          ...(t.resolution ? [{ label: t.resolution, tone: 'muted' as const }] : []),
        ],
        fields: [
          { key: 'executor', label: '执行器', value: t.executorId, format: 'mono' },
          { key: 'revisions', label: '返工', value: String(t.revisionCount), format: 'mono' },
        ],
        excerpt: t.brief ? { format: 'text', content: t.brief.slice(0, 300) } : undefined,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      })

      if (pathname === '/api/entity/meta' && method === 'GET') {
        const meta: EntityMeta = {
          app: 'router',
          title: '把关路由',
          primaryObjectKind: 'ticket',
          objectKinds: [{ kind: 'ticket', label: '把关工单' }],
          itemKinds: [],
        }
        sendJson(res, 200, meta)
        return true
      }

      if (pathname === '/api/entity/objects' && method === 'GET') {
        const statusParam = url.searchParams.getAll('status')
        const queryParam = (url.searchParams.get('query') ?? '').trim().toLowerCase()
        const limit = Number(url.searchParams.get('limit') ?? '50')
        const cards: EntityCard[] = []
        for (const t of store.listTickets()) {
          const card = ticketToCard(t)
          if (statusParam.length > 0 && card.entityType === 'object' && !statusParam.includes(card.status)) {
            continue
          }
          if (queryParam && !t.title.toLowerCase().includes(queryParam) && !t.brief.toLowerCase().includes(queryParam)) {
            continue
          }
          cards.push(card)
          if (cards.length >= limit) break
        }
        sendJson(res, 200, cards)
        return true
      }

      if (pathname === '/api/entity/resolve' && method === 'POST') {
        const body = await readJsonBody(req)
        const uris = Array.isArray(body.uris) ? (body.uris as EntityUri[]) : []
        const uriSet = new Set(uris)
        const cards: EntityCard[] = []
        const missing: EntityUri[] = []
        for (const rawUri of uris) {
          const parsed = tryParseEntityUri(rawUri)
          if (!parsed || parsed.app !== 'router' || parsed.entityType !== 'object' || parsed.kind !== 'ticket') {
            missing.push(rawUri)
            continue
          }
          const t = store.getTicket(parsed.localId)
          if (t) cards.push(ticketToCard(t))
          else missing.push(rawUri)
        }
        const relations = store
          .listRelations()
          .filter((rel) => uriSet.has(rel.from) || uriSet.has(rel.to))
        sendJson(res, 200, { cards, relations, missing })
        return true
      }

      if (pathname === '/api/entity/relations' && method === 'POST') {
        const body = await readJsonBody(req)
        const from = parseEntityUri(String(body.from ?? '')).uri
        const to = parseEntityUri(String(body.to ?? '')).uri
        const verb = String(body.verb ?? '').trim() || 'relates'
        const createdAt = typeof body.createdAt === 'string' ? body.createdAt : new Date().toISOString()
        const saved = store.addRelation({ from, to, verb, createdAt })
        sendJson(res, 201, { relation: saved })
        return true
      }

      if (pathname === '/api/entity/submit' && method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body.caller !== 'string' || !body.caller) {
          sendError(res, 400, 'invalid_caller', '缺少 caller 实体 URI')
          return true
        }
        parseEntityUri(body.caller)
        const title = String(body.title ?? '').trim()
        if (!title) {
          sendError(res, 400, 'bad_request', 'title 不能为空')
          return true
        }
        const id = `tkt_${randomUUID().slice(0, 8)}`
        const now = new Date().toISOString()
        const ticket: RouterTicket = {
          id,
          title,
          brief: typeof body.brief === 'string' ? body.brief : title,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          source: typeof body.source === 'string' ? body.source : 'entity',
          stage: 'plan_review',
          resolution: null,
          resolutionReason: null,
          references: [],
          planMarkdown: '',
          executorId: 'default',
          executorOptions: {},
          runId: null,
          output: '',
          diff: '',
          annotations: [],
          revisionCount: 0,
          timeline: [{ id: randomUUID().slice(0, 8), at: now, stage: 'plan_review', actor: 'router', summary: '收到提交，进入 Plan 把关' }],
          createdAt: now,
          updatedAt: now,
        }
        store.upsertTicket(ticket)
        const uri = buildEntityUri({ app: 'router', entityType: 'object', kind: 'ticket', localId: id })
        sendJson(res, 201, { entity: uri, entityType: 'object', data: { ticketId: id } })
        return true
      }

      sendError(res, 404, 'not_found', `未找到接口: ${method} ${pathname}`)
      return true
    } catch (err) {
      if (err instanceof RouterStoreError) {
        sendError(res, err.status, err.code, err.message)
        return true
      }
      sendError(
        res,
        500,
        'internal',
        err instanceof Error ? err.message : String(err),
      )
      return true
    }
  }
}

export function createStaticHandler(staticDir: string) {
  const resolvedRoot = path.resolve(staticDir)
  return async function serveStatic(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendError(res, 405, 'bad_request', '仅支持 GET / HEAD')
      return
    }
    if (!existsSync(resolvedRoot)) {
      sendError(res, 404, 'not_found', '前端静态产物尚未构建')
      return
    }

    const url = new URL(req.url ?? '/', 'http://localhost')
    const decoded = decodeURIComponent(url.pathname)
    const candidate = path.resolve(resolvedRoot, `.${decoded}`)
    if (candidate !== resolvedRoot && !candidate.startsWith(`${resolvedRoot}${path.sep}`)) {
      sendError(res, 403, 'bad_request', '禁止越界访问')
      return
    }

    let targetFile = candidate
    try {
      const st = await stat(targetFile)
      if (st.isDirectory()) {
        targetFile = path.join(targetFile, 'index.html')
      }
      const fileStat = await stat(targetFile)
      if (!fileStat.isFile()) {
        sendError(res, 404, 'not_found', '静态资源不存在')
        return
      }
      const ext = path.extname(targetFile).toLowerCase()
      const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream'
      const content = await readFile(targetFile)
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': content.length,
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      res.end(content)
    } catch {
      const fallback = path.join(resolvedRoot, 'index.html')
      if (existsSync(fallback)) {
        const html = await readFile(fallback)
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': html.length,
          'Cache-Control': 'no-store',
        })
        if (req.method === 'HEAD') {
          res.end()
          return
        }
        res.end(html)
        return
      }
      sendError(res, 404, 'not_found', '未找到请求的资源')
    }
  }
}
