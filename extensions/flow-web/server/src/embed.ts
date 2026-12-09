import { readFile } from 'node:fs/promises'
import type http from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertAllowedExternalPath,
  assertValidRunId,
  ExternalPathError,
  readExternalRun,
} from './external.ts'
import {
  buildTrajectoryIndex,
  readTrajectoryRange,
  resolvePiTrajectoryFile,
} from './trajectory.ts'

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

const DEFAULT_STATIC_DIR = fileURLToPath(new URL('../web-dist', import.meta.url))

export interface FlowWebEmbedOptions {
  allowedRoots: readonly string[]
  staticDir?: string
}

/**
 * 供外部宿主（如 report-agent-web）挂载的轻量级 HTTP 处理器：
 * 提供 /api/external/* 与 flow-web 静态前端，无状态、只读。
 */
export function createFlowWebEmbedHandler(options: FlowWebEmbedOptions) {
  const allowedRoots = [...options.allowedRoots].filter(Boolean)
  const staticDir = resolve(options.staticDir ?? DEFAULT_STATIC_DIR)

  return async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    relativePathname: string,
  ): Promise<boolean> {
    const method = req.method ?? 'GET'
    const url = new URL(req.url ?? '/', 'http://internal')
    const pathname = relativePathname.startsWith('/') ? relativePathname : `/${relativePathname}`

    if (pathname.startsWith('/api/external/')) {
      if (method !== 'GET') {
        sendJson(res, 405, { error: { code: 'invalid', message: '不支持的方法' } })
        return true
      }
      try {
        const rawRuntimeDir = url.searchParams.get('runtimeDir') ?? ''
        const rawRunId = url.searchParams.get('runId') ?? ''
        const rawSessionDir = url.searchParams.get('sessionDir') ?? ''
        const rawLogDir = url.searchParams.get('logDir') ?? ''
        const rawFlowFile = url.searchParams.get('flowFile') ?? ''

        const runId = assertValidRunId(rawRunId)
        const runtimeDir = rawRuntimeDir
          ? await assertAllowedExternalPath(rawRuntimeDir, allowedRoots)
          : ''
        const sessionDir = rawSessionDir
          ? await assertAllowedExternalPath(rawSessionDir, allowedRoots)
          : undefined
        const logDir = rawLogDir
          ? await assertAllowedExternalPath(rawLogDir, allowedRoots)
          : undefined
        const flowFile = rawFlowFile
          ? await assertAllowedExternalPath(rawFlowFile, allowedRoots)
          : undefined

        if (pathname === '/api/external/run') {
          if (!runtimeDir) {
            sendJson(res, 400, { error: { code: 'invalid', message: '缺少 runtimeDir' } })
            return true
          }
          const payload = await readExternalRun({ runtimeDir, runId, flowFile, sessionDir, logDir })
          if (!payload) {
            sendJson(res, 404, { error: { code: 'not_found', message: `外部运行不存在：${runId}` } })
            return true
          }
          sendJson(res, 200, payload)
          return true
        }

        if (pathname === '/api/external/trajectory/index' || pathname === '/api/external/trajectory/range') {
          const stepId = url.searchParams.get('stepId') ?? ''
          const sessionId = url.searchParams.get('sessionId') ?? undefined
          if (!stepId && !sessionId) {
            sendJson(res, 400, { error: { code: 'invalid', message: '缺少 stepId 或 sessionId' } })
            return true
          }
          const resolved = await resolvePiTrajectoryFile({ runId, stepId, sessionId, sessionDir, logDir })
          if (!resolved) {
            sendJson(res, 404, { error: { code: 'not_found', message: `未找到会话轨迹：${stepId || sessionId}` } })
            return true
          }
          if (pathname === '/api/external/trajectory/index') {
            const index = await buildTrajectoryIndex(resolved.filePath, resolved.sessionId, resolved.source)
            sendJson(res, 200, index)
            return true
          }
          const start = Number(url.searchParams.get('start') ?? '0')
          const end = Number(url.searchParams.get('end') ?? '0')
          const range = await readTrajectoryRange(resolved.filePath, start, end)
          if ('outOfRange' in range) {
            res.writeHead(416, { 'Content-Range': `bytes */${range.total}`, 'Cache-Control': 'no-store' })
            res.end()
            return true
          }
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(range.data.length),
            'X-Content-Range': `bytes ${range.start}-${range.end}/${range.total}`,
            'Cache-Control': 'no-store',
          })
          res.end(range.data)
          return true
        }

        sendJson(res, 404, { error: { code: 'not_found', message: '接口不存在' } })
        return true
      } catch (error) {
        if (error instanceof ExternalPathError) {
          sendJson(res, error.status, { error: { code: 'invalid', message: error.message } })
          return true
        }
        sendJson(res, 500, { error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } })
        return true
      }
    }

    if (method !== 'GET') return false
    const assetName = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
    if (!assetName || assetName.includes('..') || assetName.includes('\\') || assetName.includes('\0')) {
      return false
    }
    const target = resolve(join(staticDir, assetName))
    if (target !== staticDir && !target.startsWith(`${staticDir}${sep}`)) {
      return false
    }
    const content = await readFile(target).catch(() => null)
    if (!content) return false
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[extname(assetName)] ?? 'application/octet-stream',
      'Cache-Control': assetName === 'index.html' ? 'no-store' : 'public, max-age=31536000, immutable',
    })
    res.end(content)
    return true
  }
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = Buffer.from(JSON.stringify(data), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}
