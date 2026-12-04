import { promises as fs } from 'node:fs'
import type http from 'node:http'
import path from 'node:path'

/** 常见静态产物的 MIME：走引擎读文件的托管实现也用它，别再抄一份。 */
export const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
}

export interface StaticOptions {
  /** 目录与缺失一律回退的文件，默认 `index.html`。 */
  index?: string
  /**
   * 构建产物目录名，其中的文件带一年不可变缓存；其余走 `no-cache`。
   * 默认 `assets`。设为 `null` 时全部 `no-cache`。
   */
  immutableDir?: string | null
}

/**
 * 静态产物：单页应用只需要一个入口，所以目录与缺失都回退到 `index.html`。
 *
 * 用 `open` 拿句柄再建流：先 `stat` 再 `createReadStream` 会在两次调用之间留下
 * 竞态，文件被删时流报错但响应头已经发出去了。
 */
export function createStaticHandler(root: string, options: StaticOptions = {}) {
  const staticDir = path.resolve(root)
  const index = options.index ?? 'index.html'
  const immutableDir = options.immutableDir === undefined ? 'assets' : options.immutableDir

  return async function serveStatic(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    let pathname: string
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      res.writeHead(400).end('bad request')
      return
    }

    const target = path.resolve(staticDir, `.${pathname}`)
    if (target !== staticDir && !target.startsWith(`${staticDir}${path.sep}`)) {
      res.writeHead(403).end('forbidden')
      return
    }

    let file = target
    try {
      const info = await fs.stat(file)
      if (info.isDirectory()) file = path.join(file, index)
    } catch {
      file = path.join(staticDir, index)
    }

    const ext = path.extname(file)
    let handle: fs.FileHandle | null = null
    try {
      handle = await fs.open(file, 'r')
      const info = await handle.stat()
      if (!info.isFile()) {
        await handle.close().catch(() => undefined)
        handle = null
        throw new Error('not a file')
      }
      const stream = handle.createReadStream()
      handle = null
      stream.on('error', () => {
        if (!res.destroyed) res.destroy()
      })
      res.once('close', () => {
        if (!stream.destroyed) stream.destroy()
      })
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control':
          immutableDir && file.includes(`${path.sep}${immutableDir}${path.sep}`)
            ? 'public, max-age=31536000, immutable'
            : 'no-cache',
      })
      if (req.method === 'HEAD') {
        stream.destroy()
        res.end()
        return
      }
      stream.pipe(res)
    } catch {
      if (handle) await handle.close().catch(() => undefined)
      if (!res.headersSent) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found')
      } else if (!res.destroyed) {
        res.destroy()
      }
    }
  }
}
