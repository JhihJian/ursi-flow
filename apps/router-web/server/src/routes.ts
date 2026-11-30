import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { RouterStoreError, type RouterStateStore } from './store.ts'
import type { RouterPresetRule, RouterTicket } from './types.ts'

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
        if (!payload || typeof payload.rawTitle !== 'string' || !payload.rawTitle.trim()) {
          sendError(res, 400, 'bad_request', '工单必须包含非空字符串 rawTitle')
          return true
        }
        const now = new Date().toISOString()
        const id =
          typeof payload.id === 'string' && payload.id.trim()
            ? payload.id.trim()
            : `rtk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
        const ticket: RouterTicket = {
          id,
          source: typeof payload.source === 'string' ? payload.source : 'manual',
          todoTaskId: typeof payload.todoTaskId === 'string' ? payload.todoTaskId : null,
          triggerSourceId:
            typeof payload.triggerSourceId === 'string' ? payload.triggerSourceId : null,
          rawTitle: payload.rawTitle.trim(),
          rawLog: typeof payload.rawLog === 'string' ? payload.rawLog : '',
          tags: Array.isArray(payload.tags)
            ? payload.tags.filter((t): t is string => typeof t === 'string')
            : [],
          priority:
            payload.priority === 'high' ||
            payload.priority === 'medium' ||
            payload.priority === 'low'
              ? payload.priority
              : 'medium',
          projectId: typeof payload.projectId === 'string' ? payload.projectId : null,
          projectName: typeof payload.projectName === 'string' ? payload.projectName : null,
          locationUri: typeof payload.locationUri === 'string' ? payload.locationUri : null,
          stage: payload.stage ?? 'awaiting_mandate',
          autoDispatch: Boolean(payload.autoDispatch),
          searchQuery: typeof payload.searchQuery === 'string' ? payload.searchQuery : '',
          kbHeadSha: typeof payload.kbHeadSha === 'string' ? payload.kbHeadSha : null,
          kbSnippets: Array.isArray(payload.kbSnippets) ? payload.kbSnippets : [],
          mandateMarkdown:
            typeof payload.mandateMarkdown === 'string' ? payload.mandateMarkdown : '',
          executor: payload.executor ?? {
            target: 'agy',
            cwd: '/data/dev/ursi-flow',
          },
          outputReport: typeof payload.outputReport === 'string' ? payload.outputReport : '',
          outputDiff: typeof payload.outputDiff === 'string' ? payload.outputDiff : '',
          annotations: Array.isArray(payload.annotations) ? payload.annotations : [],
          blockedReason: typeof payload.blockedReason === 'string' ? payload.blockedReason : null,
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
            sendError(res, 404, 'not_found', `未找到路由工单: ${ticketId}`)
            return true
          }
          sendJson(res, 200, { ticket })
          return true
        }
        if (method === 'PUT') {
          const body = await readJsonBody(req)
          const partial = (body.ticket ?? body) as Partial<RouterTicket>
          const updated = store.patchTicket(ticketId, partial)
          sendJson(res, 200, { ticket: updated })
          return true
        }
        if (method === 'DELETE') {
          const ok = store.deleteTicket(ticketId)
          if (!ok) {
            sendError(res, 404, 'not_found', `未找到路由工单: ${ticketId}`)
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
      if (!fileStat.isFile()) throw new Error('not file')
    } catch {
      targetFile = path.join(resolvedRoot, 'index.html')
      if (!existsSync(targetFile)) {
        sendError(res, 404, 'not_found', 'index.html 不存在')
        return
      }
    }

    const ext = path.extname(targetFile).toLowerCase()
    const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream'
    const buf = await readFile(targetFile)
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': buf.length,
    })
    if (req.method === 'HEAD') {
      res.end()
    } else {
      res.end(buf)
    }
  }
}
