import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { readJsonBody, sendError, sendJson } from '@ursi/http-server'
import { DrawStoreError, type DrawStore } from './store.ts'

/** 场景 JSON 上限：一张带若干图片的画布能到几 MB，留到 32MB。 */
const SCENE_LIMIT = 32 * 1024 * 1024
/** 其余写请求（改名、建集合）很小，800KB 足够。 */
const META_LIMIT = 800 * 1024

async function readBody(
  req: IncomingMessage,
  limit: number,
): Promise<Record<string, unknown>> {
  try {
    return await readJsonBody<Record<string, unknown>>(req, limit)
  } catch (error) {
    throw error instanceof SyntaxError
      ? new DrawStoreError(400, 'bad_request', '请求体不是合法的 JSON 对象')
      : new DrawStoreError(413, 'bad_request', `请求体超过 ${Math.round(limit / 1024)}KB 上限`)
  }
}

function str(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new DrawStoreError(400, 'bad_request', `${field} 必须是字符串`)
  return value
}

function num(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new DrawStoreError(400, 'bad_request', `${field} 必须是数字`)
  }
  return Math.max(0, Math.trunc(value))
}

/**
 * 字体与素材：Excalidraw 运行时按 `fonts/<family>/<file>.woff2` 相对路径取文件，
 * 这些文件在 npm 包里，不经过构建，直接按路径从包目录读出去。
 * 只在 `/api/fonts/` 下暴露，且拒绝 `..`，不引入通用静态目录。
 */
function createAssetHandler(assetsDir: string) {
  const root = path.resolve(assetsDir)
  return async function serveAsset(
    req: IncomingMessage,
    res: ServerResponse,
    relative: string,
  ): Promise<boolean> {
    const target = path.resolve(root, `.${relative}`)
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      sendError(res, 403, 'forbidden', '路径越界')
      return true
    }
    let info
    try {
      info = await stat(target)
    } catch {
      return false
    }
    if (!info.isFile()) return false
    res.writeHead(200, {
      'Content-Type': target.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'public, max-age=31536000, immutable',
    })
    if (req.method === 'HEAD') {
      res.end()
      return true
    }
    const stream = createReadStream(target)
    stream.on('error', () => res.destroy())
    res.once('close', () => stream.destroy())
    stream.pipe(res)
    return true
  }
}

export function createApiHandler(deps: { store: DrawStore; assetsDir: string }) {
  const { store } = deps
  const serveAsset = createAssetHandler(deps.assetsDir)

  return async function handleApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const { pathname } = url
    if (pathname !== '/api' && !pathname.startsWith('/api/')) return false
    const method = req.method ?? 'GET'

    try {
      if (pathname === '/api/health' && method === 'GET') {
        sendJson(res, 200, { ok: true, dbPath: store.dbPath })
        return true
      }

      // 字体与素材：/api/fonts/fonts/Virgil/Virgil-Regular.woff2
      if (pathname.startsWith('/api/fonts/') && (method === 'GET' || method === 'HEAD')) {
        const relative = decodeURIComponent(pathname.slice('/api/fonts'.length))
        if (await serveAsset(req, res, relative)) return true
        sendError(res, 404, 'not_found', `素材不存在：${relative}`)
        return true
      }

      if (pathname === '/api/collections' && method === 'GET') {
        sendJson(res, 200, { collections: store.listCollections() })
        return true
      }

      if (pathname === '/api/collections' && method === 'POST') {
        const body = await readBody(req, META_LIMIT)
        sendJson(res, 201, store.createCollection(str(body.name, 'name'), str(body.description ?? '', 'description')))
        return true
      }

      const collectionMatch = /^\/api\/collections\/([^/]+)$/.exec(pathname)
      if (collectionMatch) {
        const id = decodeURIComponent(collectionMatch[1]!)
        if (method === 'PATCH') {
          const body = await readBody(req, META_LIMIT)
          sendJson(res, 200, store.updateCollection(id, {
            name: body.name === undefined ? undefined : str(body.name, 'name'),
            description:
              body.description === undefined ? undefined : str(body.description, 'description'),
          }))
          return true
        }
        if (method === 'DELETE') {
          const cascade = url.searchParams.get('cascade') === '1'
          store.deleteCollection(id, cascade)
          sendJson(res, 200, { ok: true })
          return true
        }
      }

      if (pathname === '/api/boards' && method === 'GET') {
        const collectionId = url.searchParams.get('collectionId') ?? undefined
        sendJson(res, 200, { boards: store.listBoards(collectionId) })
        return true
      }

      if (pathname === '/api/boards' && method === 'POST') {
        const body = await readBody(req, SCENE_LIMIT)
        const board = store.createBoard({
          collectionId: str(body.collectionId, 'collectionId'),
          title: str(body.title, 'title'),
          scene: str(body.scene ?? '{}', 'scene'),
          elementCount: num(body.elementCount, 'elementCount', 0),
        })
        sendJson(res, 201, board)
        return true
      }

      const boardMatch = /^\/api\/boards\/([^/]+)$/.exec(pathname)
      if (boardMatch) {
        const id = decodeURIComponent(boardMatch[1]!)
        if (method === 'GET') {
          const board = store.getBoard(id)
          if (!board) throw new DrawStoreError(404, 'not_found', `画布 ${id} 不存在`)
          sendJson(res, 200, board)
          return true
        }
        if (method === 'PATCH') {
          const body = await readBody(req, SCENE_LIMIT)
          sendJson(res, 200, store.updateBoard(id, {
            title: body.title === undefined ? undefined : str(body.title, 'title'),
            collectionId:
              body.collectionId === undefined
                ? undefined
                : str(body.collectionId, 'collectionId'),
            scene: body.scene === undefined ? undefined : str(body.scene, 'scene'),
            elementCount:
              body.elementCount === undefined
                ? undefined
                : num(body.elementCount, 'elementCount', 0),
          }))
          return true
        }
        if (method === 'DELETE') {
          store.deleteBoard(id)
          sendJson(res, 200, { ok: true })
          return true
        }
      }

      sendError(res, 404, 'not_found', `没有这个接口：${method} ${pathname}`)
      return true
    } catch (error) {
      if (error instanceof DrawStoreError) {
        sendError(res, error.status, error.code, error.message)
        return true
      }
      sendError(res, 500, 'internal', error instanceof Error ? error.message : String(error))
      return true
    }
  }
}
