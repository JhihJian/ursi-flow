import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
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
import { DEFAULT_STATE_DIR, type KbConfigStore } from './config.ts'
import { KbRepoError, type KbRepository } from './git-repo.ts'
import type { KbDraftAction, KbDraftPayload, KbLintIssue } from './types.ts'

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
  issues?: KbLintIssue[],
): void {
  sendJson(res, status, {
    error: {
      code,
      message,
      ...(issues ? { issues } : {}),
    },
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
      throw new KbRepoError(400, 'bad_request', '请求体超过 2MB 上限')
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
    throw new KbRepoError(400, 'bad_request', '请求体不是合法的 JSON 对象')
  }
}

const VALID_DRAFT_ACTIONS = new Set<KbDraftAction>([
  'create_knowledge',
  'create_twin',
  'update_card',
  'evolve_structure',
])

function normalizeDraftPayload(body: Record<string, unknown>): KbDraftPayload {
  const action = body.action as KbDraftAction
  if (!VALID_DRAFT_ACTIONS.has(action)) {
    throw new KbRepoError(
      400,
      'bad_request',
      '缺少或不支持的草稿动作类型（支持 create_knowledge / create_twin / update_card / evolve_structure）',
    )
  }
  const toStringList = (val: unknown): string[] | undefined => {
    if (!Array.isArray(val)) return undefined
    return val
      .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
      .filter(Boolean)
  }

  return {
    action,
    targetId: typeof body.targetId === 'string' ? body.targetId : undefined,
    mainId: typeof body.mainId === 'string' ? body.mainId : undefined,
    title: typeof body.title === 'string' ? body.title : undefined,
    cues: toStringList(body.cues),
    refs: toStringList(body.refs),
    content: typeof body.content === 'string' ? body.content : undefined,
    placements: Array.isArray(body.placements)
      ? body.placements.map((p) => {
          const item = (p ?? {}) as Record<string, unknown>
          return {
            structureId: typeof item.structureId === 'string' ? item.structureId : '',
            portName: typeof item.portName === 'string' ? item.portName : '',
            reason: typeof item.reason === 'string' ? item.reason : '',
          }
        })
      : undefined,
    ports: Array.isArray(body.ports)
      ? body.ports.map((p) => {
          const port = (p ?? {}) as Record<string, unknown>
          const entries = Array.isArray(port.entries) ? port.entries : []
          return {
            name: typeof port.name === 'string' ? port.name : '',
            entries: entries.map((e) => {
              const entry = (e ?? {}) as Record<string, unknown>
              return {
                targetId: typeof entry.targetId === 'string' ? entry.targetId : '',
                reason: typeof entry.reason === 'string' ? entry.reason : '',
              }
            }),
          }
        })
      : undefined,
    structures: Array.isArray(body.structures)
      ? body.structures.map((s) => {
          const st = (s ?? {}) as Record<string, unknown>
          const ports = Array.isArray(st.ports) ? st.ports : []
          return {
            id: typeof st.id === 'string' ? st.id : undefined,
            tempRef: typeof st.tempRef === 'string' ? st.tempRef : undefined,
            title: typeof st.title === 'string' ? st.title : '',
            cues: toStringList(st.cues),
            content: typeof st.content === 'string' ? st.content : '',
            ports: ports.map((p) => {
              const port = (p ?? {}) as Record<string, unknown>
              const entries = Array.isArray(port.entries) ? port.entries : []
              return {
                name: typeof port.name === 'string' ? port.name : '',
                entries: entries.map((e) => {
                  const entry = (e ?? {}) as Record<string, unknown>
                  return {
                    targetId: typeof entry.targetId === 'string' ? entry.targetId : '',
                    reason: typeof entry.reason === 'string' ? entry.reason : '',
                  }
                }),
              }
            }),
          }
        })
      : undefined,
    note: typeof body.note === 'string' ? body.note : undefined,
  }
}

export function createApiHandler(deps: {
  configStore: KbConfigStore
  repo: KbRepository
  stateDir?: string
}) {
  const { configStore, repo } = deps
  const stateDir = deps.stateDir ?? DEFAULT_STATE_DIR
  const itemsDir = path.join(stateDir, 'items')

  return async function handleApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const { pathname, searchParams } = url
    if (pathname !== '/api' && !pathname.startsWith('/api/')) {
      return false
    }

    const method = req.method ?? 'GET'

    try {
      // 1. 健康检查与目录配置
      if (pathname === '/api/health' && method === 'GET') {
        const { kbHome, rootDir } = configStore.get()
        const headSha = await repo.getHeadSha(rootDir)
        sendJson(res, 200, { ok: true, kbHome, headSha })
        return true
      }

      if (pathname === '/api/config' && method === 'GET') {
        const { kbHome, rootDir } = configStore.get()
        const headSha = await repo.getHeadSha(rootDir)
        sendJson(res, 200, { kbHome, rootDir, headSha })
        return true
      }

      if (pathname === '/api/config' && method === 'PUT') {
        const body = await readJsonBody(req)
        if (typeof body.kbHome !== 'string') {
          sendError(res, 400, 'bad_request', '缺少字符串字段 kbHome')
          return true
        }
        const updated = configStore.set(body.kbHome)
        if (!updated.ok) {
          sendError(res, 400, 'bad_request', updated.message)
          return true
        }
        await repo.ensureRepo(updated.rootDir, {
          bootstrapBaseline: body.bootstrapBaseline !== false,
        })
        const headSha = await repo.getHeadSha(updated.rootDir)
        sendJson(res, 200, {
          kbHome: updated.kbHome,
          rootDir: updated.rootDir,
          headSha,
        })
        return true
      }

      // 2. 只读基线检索与森林导航（严格只读 Git HEAD）
      if (pathname === '/api/search' && method === 'GET') {
        const { rootDir } = configStore.get()
        const q = searchParams.get('q') ?? ''
        const rawLimit = Number(searchParams.get('limit') ?? '6')
        const limit = Number.isFinite(rawLimit) ? rawLimit : 6
        const result = await repo.search(rootDir, q, limit)
        sendJson(res, 200, result)
        return true
      }

      if (pathname === '/api/forest' && method === 'GET') {
        const { rootDir } = configStore.get()
        const result = await repo.getForest(rootDir)
        sendJson(res, 200, result)
        return true
      }

      if (pathname === '/api/cards' && method === 'GET') {
        const { rootDir } = configStore.get()
        const rawKind = searchParams.get('kind')
        if (rawKind && rawKind !== 'knowledge' && rawKind !== 'structure') {
          sendError(res, 400, 'bad_request', '参数 kind 仅支持 knowledge 或 structure')
          return true
        }
        const kind = rawKind === 'knowledge' || rawKind === 'structure' ? rawKind : undefined
        const q = searchParams.get('q') ?? undefined
        const sort = searchParams.get('sort') === 'cited' ? 'cited' : 'id'
        const result = await repo.listCards(rootDir, { kind, q, sort })
        sendJson(res, 200, result)
        return true
      }

      const cardMatch = /^\/api\/cards\/([^/]+)$/.exec(pathname)
      if (cardMatch) {
        const cardId = decodeURIComponent(cardMatch[1]!)
        const { rootDir } = configStore.get()
        if (method === 'GET') {
          const detail = await repo.getCardDetail(rootDir, cardId)
          sendJson(res, 200, detail)
          return true
        }
        if (method === 'DELETE') {
          const deleted = await repo.deleteCard(rootDir, cardId)
          sendJson(res, 200, deleted)
          return true
        }
      }

      // 3. 工作台全局概览与单轨草稿把关接口
      if (pathname === '/api/overview' && method === 'GET') {
        const { kbHome, rootDir } = configStore.get()
        const overview = await repo.getOverview(rootDir, kbHome)
        sendJson(res, 200, overview)
        return true
      }

      if (pathname === '/api/drafts' && method === 'POST') {
        const body = await readJsonBody(req)
        const payload = normalizeDraftPayload(body)
        const { rootDir } = configStore.get()
        const draft = await repo.createDraft(rootDir, payload)
        sendJson(res, 201, { draft })
        return true
      }

      const draftApproveMatch = /^\/api\/drafts\/([^/]+)\/approve$/.exec(pathname)
      if (draftApproveMatch && method === 'POST') {
        const draftId = decodeURIComponent(draftApproveMatch[1]!)
        const body = await readJsonBody(req)
        const { rootDir } = configStore.get()
        const result = await repo.approveDraft(
          rootDir,
          draftId,
          typeof body.message === 'string' ? body.message : undefined,
        )
        sendJson(res, 200, result)
        return true
      }

      const draftMatch = /^\/api\/drafts\/([^/]+)$/.exec(pathname)
      if (draftMatch) {
        const draftId = decodeURIComponent(draftMatch[1]!)
        const { rootDir } = configStore.get()
        if (method === 'GET') {
          const draft = await repo.getDraft(rootDir, draftId)
          sendJson(res, 200, { draft })
          return true
        }
        if (method === 'PUT') {
          const body = await readJsonBody(req)
          const payload = normalizeDraftPayload(body)
          const draft = await repo.updateDraft(rootDir, draftId, payload)
          sendJson(res, 200, { draft })
          return true
        }
        if (method === 'DELETE') {
          const result = await repo.discardDraft(rootDir, draftId)
          sendJson(res, 200, result)
          return true
        }
      }

      // 4. 公共实体契约 (@ursi/entity)
      if (pathname === '/api/entity/meta' && method === 'GET') {
        const meta: EntityMeta = {
          app: 'kb',
          title: '知识库',
          primaryObjectKind: 'proposal',
          objectKinds: [{ kind: 'proposal', label: '待入盒草稿' }],
          itemKinds: [{ kind: 'query', label: '卡片检索' }],
        }
        sendJson(res, 200, meta)
        return true
      }

      if (pathname === '/api/entity/objects' && method === 'GET') {
        const { kbHome, rootDir } = configStore.get()
        const statusParam = searchParams.getAll('status')
        const queryParam = (searchParams.get('query') ?? '').trim().toLowerCase()
        const locationParam = searchParams.get('locationUri') ?? ''
        const limit = Number(searchParams.get('limit') ?? '50')

        const overview = await repo.getOverview(rootDir, kbHome)
        const cards: EntityCard[] = []
        for (const draft of overview.drafts) {
          const status: ObjectStatus = 'pending'
          if (statusParam.length > 0 && !statusParam.includes(status)) continue
          if (locationParam && kbHome !== locationParam) continue
          if (queryParam && !draft.summaryTitle.toLowerCase().includes(queryParam)) continue
          cards.push({
            uri: buildEntityUri({
              app: 'kb',
              entityType: 'object',
              kind: 'proposal',
              localId: draft.draftId,
            }),
            app: 'kb',
            entityType: 'object',
            kind: 'proposal',
            status,
            title: draft.summaryTitle,
            locationUri: kbHome,
            badges: [
              {
                label: draft.lintIssues.length === 0 ? '门禁通过' : `${draft.lintIssues.length} 项待修`,
                tone: 'neutral',
              },
            ],
            fields: [
              { key: 'action', label: '动作', value: draft.payload.action, format: 'mono' },
            ],
            createdAt: draft.createdAt,
            updatedAt: draft.updatedAt,
          })
          if (cards.length >= limit) break
        }
        sendJson(res, 200, cards)
        return true
      }

      if (pathname === '/api/entity/resolve' && method === 'POST') {
        const body = (await readJsonBody(req)) as { uris?: EntityUri[] }
        const uris = Array.isArray(body.uris) ? body.uris : []
        const { kbHome, rootDir } = configStore.get()
        const cards: EntityCard[] = []
        const missing: EntityUri[] = []

        const needProposals = uris.some((u) => tryParseEntityUri(u)?.kind === 'proposal')
        const draftMap = new Map<string, EntityCard>()
        if (needProposals) {
          const overview = await repo.getOverview(rootDir, kbHome)
          for (const draft of overview.drafts) {
            const uri = buildEntityUri({
              app: 'kb',
              entityType: 'object',
              kind: 'proposal',
              localId: draft.draftId,
            })
            draftMap.set(uri, {
              uri,
              app: 'kb',
              entityType: 'object',
              kind: 'proposal',
              status: 'pending',
              title: draft.summaryTitle,
              locationUri: kbHome,
              badges: [
                {
                  label: draft.lintIssues.length === 0 ? '门禁通过' : `${draft.lintIssues.length} 项待修`,
                  tone: 'neutral',
                },
              ],
              createdAt: draft.createdAt,
              updatedAt: draft.updatedAt,
            })
          }
        }

        for (const rawUri of uris) {
          const parsed = tryParseEntityUri(rawUri)
          if (!parsed || parsed.app !== 'kb') {
            missing.push(rawUri)
            continue
          }
          if (parsed.entityType === 'object' && parsed.kind === 'proposal') {
            const hit = draftMap.get(parsed.uri)
            if (hit) cards.push(hit)
            else missing.push(rawUri)
            continue
          }
          if (parsed.entityType === 'item' && parsed.kind === 'query') {
            const itemFile = path.join(itemsDir, `${parsed.localId}.json`)
            if (existsSync(itemFile)) {
              try {
                const card = JSON.parse(readFileSync(itemFile, 'utf8')) as EntityCard
                cards.push(card)
                continue
              } catch {
                // ignore broken snapshot
              }
            }
            missing.push(rawUri)
            continue
          }
          missing.push(rawUri)
        }
        sendJson(res, 200, { cards, relations: [], missing })
        return true
      }

      if (pathname === '/api/entity/query' && method === 'POST') {
        const body = (await readJsonBody(req)) as {
          caller?: string
          query?: string
          limit?: number
        }
        if (!body.caller) {
          sendError(res, 400, 'invalid_caller', '缺少 caller 实体 URI')
          return true
        }
        parseEntityUri(body.caller)
        const { kbHome, rootDir } = configStore.get()
        const q = String(body.query ?? '')
        const rawLimit = Number(body.limit ?? 6)
        const limit = Number.isFinite(rawLimit) ? rawLimit : 6
        const result = await repo.search(rootDir, q, limit)

        const localId = `kbq_${randomUUID().slice(0, 8)}`
        const uri = buildEntityUri({ app: 'kb', entityType: 'item', kind: 'query', localId })
        const now = new Date().toISOString()
        const snippetTitles = result.snippets
          .map((s) => `- [${s.id}] ${s.title} (${s.filename})`)
          .join('\n')

        const card: EntityCard = {
          uri,
          app: 'kb',
          entityType: 'item',
          kind: 'query',
          title: `卡片检索: ${q || '(全览)'}`,
          locationUri: kbHome,
          fields: [
            { key: 'query', label: '查询词', value: q || '-' },
            { key: 'hits', label: '命中组数', value: String(result.snippets.length), format: 'mono' },
          ],
          excerpt: {
            format: 'list',
            content: snippetTitles || '未命中任何卡片',
          },
          createdAt: now,
          updatedAt: now,
        }
        mkdirSync(itemsDir, { recursive: true })
        writeFileSync(path.join(itemsDir, `${localId}.json`), `${JSON.stringify(card, null, 2)}\n`, 'utf8')
        sendJson(res, 200, { entity: uri, entityType: 'item', data: result })
        return true
      }

      sendError(res, 404, 'not_found', `未找到接口: ${method} ${pathname}`)
      return true
    } catch (err) {
      if (err instanceof KbRepoError) {
        sendError(res, err.status, err.code, err.message, err.issues)
        return true
      }
      sendError(res, 500, 'internal', err instanceof Error ? err.message : String(err))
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
