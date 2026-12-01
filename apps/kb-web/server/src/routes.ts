import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
  type EntityUri,
  type ObjectStatus,
} from '@ursi/entity'
import { DEFAULT_STATE_DIR, resolveLocalKbHome, type KbConfigStore } from './config.ts'
import { KbRepoError, type KbRepository } from './git-repo.ts'
import { createKbPrService, type KbPrService } from './pr-service.ts'
import type { KbLintIssue } from './types.ts'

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

export function createApiHandler(deps: {
  configStore: KbConfigStore
  repo: KbRepository
  prService?: KbPrService
}) {
  const { configStore, repo } = deps
  const prService = deps.prService ?? createKbPrService({ repo })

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
      // 1. 健康检查
      if (pathname === '/api/health' && method === 'GET') {
        const { kbHome, rootDir } = configStore.get()
        const headSha = await repo.getHeadSha(rootDir)
        sendJson(res, 200, { ok: true, kbHome, headSha })
        return true
      }

      // 2. 知识库目录配置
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
        if (typeof body.cloneUrl === 'string' && body.cloneUrl.trim()) {
          const preview = resolveLocalKbHome(body.kbHome)
          if (!preview.ok) {
            sendError(res, 400, 'bad_request', preview.message)
            return true
          }
          await repo.cloneFromRemote(body.cloneUrl, preview.rootDir)
        }
        const saved = configStore.set(body.kbHome)
        if (!saved.ok) {
          sendError(res, 400, 'bad_request', saved.message)
          return true
        }
        const headSha = await repo.getHeadSha(saved.rootDir)
        sendJson(res, 200, {
          kbHome: saved.kbHome,
          rootDir: saved.rootDir,
          headSha,
        })
        return true
      }

      // 2.5 Git 远端状态、绑定与拉取同步
      if (pathname === '/api/git/remote' && method === 'GET') {
        const { rootDir } = configStore.get()
        const [gitInfo, ghStatus] = await Promise.all([
          repo.getGitRemoteInfo(rootDir),
          prService.checkGhStatus(rootDir),
        ])
        sendJson(res, 200, { ...gitInfo, ...ghStatus })
        return true
      }

      if (pathname === '/api/git/remote' && method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body.remoteUrl !== 'string' || !body.remoteUrl.trim()) {
          sendError(res, 400, 'bad_request', '缺少字符串字段 remoteUrl')
          return true
        }
        const { rootDir } = configStore.get()
        const bound = await repo.bindRemote(rootDir, body.remoteUrl)
        sendJson(res, 200, { ok: true, ...bound })
        return true
      }

      if (pathname === '/api/git/pull' && method === 'POST') {
        const { rootDir } = configStore.get()
        const pulled = await repo.pullMain(rootDir)
        sendJson(res, 200, { ok: true, ...pulled })
        return true
      }

      // 3. Router Agent 只读检索接口（严格只读 Git HEAD）
      if (pathname === '/api/search' && method === 'GET') {
        const { rootDir } = configStore.get()
        const q = searchParams.get('q') ?? ''
        const rawLimit = Number(searchParams.get('limit') ?? '6')
        const limit = Number.isFinite(rawLimit) ? rawLimit : 6
        const result = await repo.searchSnippets(rootDir, q, limit)
        sendJson(res, 200, result)
        return true
      }

      // 3.5 公共实体与结果留痕接口 (@ursi/entity)
      const itemsDir = path.join(DEFAULT_STATE_DIR, 'items')
      if (pathname === '/api/entity/meta' && method === 'GET') {
        const meta: EntityMeta = {
          app: 'kb',
          title: '知识库',
          primaryObjectKind: 'proposal',
          objectKinds: [{ kind: 'proposal', label: '待审变更' }],
          itemKinds: [{ kind: 'query', label: '知识检索' }],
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
        const prs = await prService.listOpenPrs(rootDir).catch(() => ({ available: false, prs: [], error: '' }))
        const cards: EntityCard[] = []
        for (const pr of prs.prs) {
          const status: ObjectStatus = 'pending'
          if (statusParam.length > 0 && !statusParam.includes(status)) continue
          if (locationParam && kbHome !== locationParam) continue
          if (queryParam && !pr.title.toLowerCase().includes(queryParam)) continue
          cards.push({
            uri: buildEntityUri({ app: 'kb', entityType: 'object', kind: 'proposal', localId: String(pr.number) }),
            app: 'kb',
            entityType: 'object',
            kind: 'proposal',
            status,
            title: `PR #${pr.number}: ${pr.title}`,
            locationUri: kbHome,
            badges: [{ label: 'OPEN', tone: 'neutral' }],
            fields: [
              { key: 'branch', label: '分支', value: pr.headRefName, format: 'mono' },
              { key: 'author', label: '作者', value: pr.author },
            ],
            createdAt: pr.updatedAt,
            updatedAt: pr.updatedAt,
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
        const prCache = new Map<string, EntityCard>()

        const needProposals = uris.some((u) => tryParseEntityUri(u)?.kind === 'proposal')
        if (needProposals) {
          const prs = await prService.listOpenPrs(rootDir).catch(() => ({ available: false, prs: [], error: '' }))
          for (const pr of prs.prs) {
            const uri = buildEntityUri({ app: 'kb', entityType: 'object', kind: 'proposal', localId: String(pr.number) })
            prCache.set(uri, {
              uri,
              app: 'kb',
              entityType: 'object',
              kind: 'proposal',
              status: 'pending',
              title: `PR #${pr.number}: ${pr.title}`,
              locationUri: kbHome,
              badges: [{ label: 'OPEN', tone: 'neutral' }],
              createdAt: pr.updatedAt,
              updatedAt: pr.updatedAt,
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
            const hit = prCache.get(parsed.uri)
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
                // fallthrough to missing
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
        const result = await repo.searchSnippets(rootDir, q, limit)

        const localId = `kbq_${randomUUID().slice(0, 8)}`
        const uri = buildEntityUri({ app: 'kb', entityType: 'item', kind: 'query', localId })
        const now = new Date().toISOString()
        const snippetTitles = result.snippets.map((s) => `- ${s.title} (${s.path})`).join('\n')
        const card: EntityCard = {
          uri,
          app: 'kb',
          entityType: 'item',
          kind: 'query',
          title: `知识检索: ${q || '(空)'}`,
          locationUri: kbHome,
          fields: [
            { key: 'query', label: '查询词', value: q || '-' },
            { key: 'hits', label: '命中数', value: String(result.snippets.length), format: 'mono' },
          ],
          excerpt: {
            format: 'list',
            content: snippetTitles || '未命中任何知识片段',
          },
          createdAt: now,
          updatedAt: now,
        }
        mkdirSync(itemsDir, { recursive: true })
        writeFileSync(path.join(itemsDir, `${localId}.json`), `${JSON.stringify(card, null, 2)}\n`, 'utf8')
        sendJson(res, 200, { entity: uri, entityType: 'item', data: result })
        return true
      }

      if (pathname === '/api/catalog' && method === 'GET') {
        const { rootDir } = configStore.get()
        const rawTags = searchParams.getAll('tag')
        const tags: string[] = []
        for (const t of rawTags) {
          for (const piece of t.split(',')) {
            if (piece.trim()) tags.push(piece.trim())
          }
        }
        const rawKind = searchParams.get('kind')
        if (rawKind && rawKind !== 'card' && rawKind !== 'article') {
          sendError(res, 400, 'bad_request', '查询参数 kind 仅支持 card 或 article')
          return true
        }
        const kind = rawKind === 'card' || rawKind === 'article' ? rawKind : undefined
        const match = searchParams.get('match') === 'all' ? 'all' : 'any'
        const prefix = searchParams.get('prefix') ?? undefined
        const q = searchParams.get('q') ?? undefined

        const result = await repo.queryCatalog(rootDir, { kind, tags, match, prefix, q })
        sendJson(res, 200, result)
        return true
      }

      if (pathname === '/api/docs' && method === 'GET') {
        const { rootDir } = configStore.get()
        const specs: string[] = []
        // 单独的 ?path=... 参数不按逗号拆，允许章节标题包含逗号；?paths=a.md,b.md 支持逗号分隔批量读取
        for (const single of searchParams.getAll('path')) {
          if (single.trim()) specs.push(single.trim())
        }
        for (const batch of searchParams.getAll('paths')) {
          for (const piece of batch.split(',')) {
            if (piece.trim()) specs.push(piece.trim())
          }
        }
        if (specs.length === 0) {
          sendError(res, 400, 'bad_request', '请通过 paths 或 path 参数指定至少一个文档路径（支持 path.md#章节名）')
          return true
        }
        const result = await repo.readHeadDocs(rootDir, specs)
        sendJson(res, 200, result)
        return true
      }

      // 4. 工作台聚合概览（HEAD 正式词条 + Working Tree 待审变更）
      if (pathname === '/api/overview' && method === 'GET') {
        const { kbHome, rootDir } = configStore.get()
        const overview = await repo.getOverview(kbHome, rootDir)
        sendJson(res, 200, overview)
        return true
      }

      // 5. 单词条详情读取 / 写入 / 删除
      if (pathname === '/api/entry' && method === 'GET') {
        const relPath = searchParams.get('path') ?? ''
        if (!relPath) {
          sendError(res, 400, 'bad_request', '缺少查询参数 path')
          return true
        }
        const { rootDir } = configStore.get()
        const detail = await repo.getEntryDetail(rootDir, relPath)
        sendJson(res, 200, detail)
        return true
      }

      if (pathname === '/api/entry' && method === 'PUT') {
        const body = await readJsonBody(req)
        if (typeof body.path !== 'string' || typeof body.content !== 'string') {
          sendError(res, 400, 'bad_request', '请求体需包含字符串字段 path 与 content')
          return true
        }
        const { rootDir } = configStore.get()
        const detail = await repo.writeEntry(rootDir, body.path, body.content, {
          commit: body.commit === true,
          message: typeof body.message === 'string' ? body.message : undefined,
        })
        sendJson(res, 200, detail)
        return true
      }

      if (pathname === '/api/entry' && method === 'DELETE') {
        const relPath = searchParams.get('path') ?? ''
        if (!relPath) {
          sendError(res, 400, 'bad_request', '缺少查询参数 path')
          return true
        }
        const commit = searchParams.get('commit') === 'true'
        const { rootDir } = configStore.get()
        const result = await repo.deleteEntry(rootDir, relPath, { commit })
        sendJson(res, 200, result)
        return true
      }

      // 6. 变更把关动作：Approve 入库 / Discard 丢弃
      if (pathname === '/api/changes/approve' && method === 'POST') {
        const body = await readJsonBody(req)
        const paths: string[] = []
        if (typeof body.path === 'string' && body.path.trim()) {
          paths.push(body.path.trim())
        }
        if (Array.isArray(body.paths)) {
          for (const p of body.paths) {
            if (typeof p === 'string' && p.trim()) paths.push(p.trim())
          }
        }
        const { rootDir } = configStore.get()
        const result = await repo.approveChanges(
          rootDir,
          paths,
          typeof body.message === 'string' ? body.message : undefined,
        )
        sendJson(res, 200, result)
        return true
      }

      if (pathname === '/api/changes/discard' && method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body.path !== 'string' || !body.path.trim()) {
          sendError(res, 400, 'bad_request', '缺少字符串字段 path')
          return true
        }
        const { rootDir } = configStore.get()
        const result = await repo.discardChanges(rootDir, body.path)
        sendJson(res, 200, result)
        return true
      }

      // 7. GitHub PR 列表、详情评审、worktree 返工准备与合并/关闭
      if (pathname === '/api/prs' && method === 'GET') {
        const { rootDir } = configStore.get()
        const result = await prService.listOpenPrs(rootDir)
        sendJson(res, 200, result)
        return true
      }

      const prDetailMatch = /^\/api\/prs\/(\d+)$/.exec(pathname)
      if (prDetailMatch && method === 'GET') {
        const { rootDir } = configStore.get()
        const detail = await prService.getPrDetail(rootDir, Number(prDetailMatch[1]))
        sendJson(res, 200, detail)
        return true
      }

      const prActionMatch = /^\/api\/prs\/(\d+)\/(merge|close|worktree)$/.exec(pathname)
      if (prActionMatch) {
        const prNumber = Number(prActionMatch[1])
        const action = prActionMatch[2]
        const { rootDir } = configStore.get()
        if (action === 'merge' && method === 'POST') {
          const result = await prService.mergePr(rootDir, prNumber)
          sendJson(res, 200, result)
          return true
        }
        if (action === 'close' && method === 'POST') {
          const result = await prService.closePr(rootDir, prNumber)
          sendJson(res, 200, result)
          return true
        }
        if (action === 'worktree' && method === 'POST') {
          const result = await prService.preparePrWorktree(rootDir, prNumber)
          sendJson(res, 200, result)
          return true
        }
        if (action === 'worktree' && method === 'DELETE') {
          await prService.cleanupPrWorktree(rootDir, prNumber)
          sendJson(res, 200, { ok: true, prNumber })
          return true
        }
      }

      sendError(res, 404, 'not_found', `未找到接口: ${method} ${pathname}`)
      return true
    } catch (err) {
      if (err instanceof KbRepoError) {
        sendError(res, err.status, err.code, err.message, err.issues)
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
