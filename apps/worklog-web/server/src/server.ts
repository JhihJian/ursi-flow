import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStaticHandler, sendError, sendJson } from '@ursi/http-server'
import {
  checkAllWorklogs,
  getWorklogDetail,
  listWorklogs,
  readWorklogFile,
  resolveDefaultWorklogDir,
} from './core/store.ts'

export interface WorklogServerOptions {
  rootDir?: string
  staticDir?: string
}

function safeDecode(segment: string): string | null {
  try {
    return decodeURIComponent(segment)
  } catch {
    return null
  }
}

export function createWorklogServer(options: WorklogServerOptions = {}): http.Server {
  const rootDir = options.rootDir ?? resolveDefaultWorklogDir()
  const staticHandler = options.staticDir
    ? createStaticHandler(options.staticDir)
    : null

  return http.createServer((req, res) => {
    const method = req.method ?? 'GET'
    const rawUrl = req.url ?? '/'
    const parsedUrl = new URL(rawUrl, 'http://localhost')
    const pathname = parsedUrl.pathname

    if (method === 'GET' && pathname === '/api/health') {
      const report = checkAllWorklogs(rootDir)
      sendJson(res, 200, {
        ok: true,
        dir: rootDir,
        count: report.totalDirs,
        errorCount: report.errorCount,
        warningCount: report.warningCount,
      })
      return
    }

    if (method === 'GET' && pathname === '/api/check') {
      const report = checkAllWorklogs(rootDir)
      sendJson(res, 200, report)
      return
    }

    if (method === 'GET' && pathname === '/api/worklogs') {
      const items = listWorklogs(rootDir, {
        q: parsedUrl.searchParams.get('q') ?? undefined,
        project: parsedUrl.searchParams.get('project') ?? undefined,
        status: parsedUrl.searchParams.get('status') ?? undefined,
        date: parsedUrl.searchParams.get('date') ?? undefined,
      })
      const projects = Array.from(
        new Set(
          listWorklogs(rootDir)
            .map((item) => item.project)
            .filter((p): p is string => Boolean(p)),
        ),
      ).sort()
      sendJson(res, 200, { dir: rootDir, items, projects })
      return
    }

    const fileMatch = /^\/api\/worklogs\/([^/]+)\/file$/.exec(pathname)
    if (method === 'GET' && fileMatch) {
      const id = safeDecode(fileMatch[1])
      const relPath = parsedUrl.searchParams.get('path')
      if (!id || !relPath) {
        sendError(res, 400, 'BAD_REQUEST', '缺少工作项 id 或 path 参数')
        return
      }
      const file = readWorklogFile(rootDir, id, relPath)
      if (!file) {
        sendError(res, 404, 'NOT_FOUND', `未找到 Markdown 文件：${relPath}`)
        return
      }
      sendJson(res, 200, file)
      return
    }

    const detailMatch = /^\/api\/worklogs\/([^/]+)$/.exec(pathname)
    if (method === 'GET' && detailMatch) {
      const id = safeDecode(detailMatch[1])
      if (!id) {
        sendError(res, 400, 'BAD_REQUEST', '非法工作项 id')
        return
      }
      const detail = getWorklogDetail(rootDir, id)
      if (!detail) {
        sendError(res, 404, 'NOT_FOUND', `未找到工作项：${id}`)
        return
      }
      sendJson(res, 200, detail)
      return
    }

    if (pathname.startsWith('/api/')) {
      sendError(res, 404, 'NOT_FOUND', `未知接口：${method} ${pathname}`)
      return
    }

    if (staticHandler) {
      void staticHandler(req, res)
      return
    }

    sendError(res, 404, 'NOT_FOUND', 'Not Found')
  })
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const host = process.env.WORKLOG_WEB_HOST?.trim() || '0.0.0.0'
  const port = Number(process.env.WORKLOG_WEB_PORT || '8102')
  const defaultStatic = fileURLToPath(new URL('../../web/dist', import.meta.url))
  const staticDir = process.env.WORKLOG_WEB_STATIC_DIR?.trim() || defaultStatic
  const rootDir = resolveDefaultWorklogDir()

  const server = createWorklogServer({ rootDir, staticDir })
  server.listen(port, host, () => {
    console.log(`[worklog-web] listening on http://${host}:${port} (dir=${rootDir})`)
  })
}
