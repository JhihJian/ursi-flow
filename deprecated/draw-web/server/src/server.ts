import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createStaticHandler, sendError } from '@ursi/http-server'
import { createApiHandler } from './routes.ts'
import { createDrawStore, type DrawStore } from './store.ts'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))

export const HOST = process.env.DRAW_WEB_HOST ?? '0.0.0.0'
export const PORT = Number(process.env.DRAW_WEB_PORT ?? process.env.PORT ?? '8100')

/**
 * 静态产物走 web/dist；单独打开发布端口时才用得上，工作台里由 shell-web 组合。
 */
export const STATIC_DIR =
  process.env.DRAW_WEB_STATIC_DIR ?? path.resolve(MODULE_DIR, '../../web/dist')

/**
 * Excalidraw 的字体与素材就在 npm 包里，不参与构建。
 * 用 `import.meta.resolve` 按包名解析，不写死 node_modules 布局。
 */
function resolveAssetsDir(): string {
  try {
    const entry = import.meta.resolve('@excalidraw/excalidraw')
    return path.dirname(fileURLToPath(entry))
  } catch {
    return path.resolve(MODULE_DIR, '../../../node_modules/@excalidraw/excalidraw/dist/prod')
  }
}

export const ASSETS_DIR = process.env.DRAW_WEB_ASSETS_DIR ?? resolveAssetsDir()

export function createDrawServer(opts?: { store?: DrawStore; staticDir?: string; assetsDir?: string }) {
  const store = opts?.store ?? createDrawStore()
  const handleApi = createApiHandler({ store, assetsDir: opts?.assetsDir ?? ASSETS_DIR })
  const serveStatic = createStaticHandler(opts?.staticDir ?? STATIC_DIR)

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    void (async () => {
      const handled = await handleApi(req, res, url)
      if (!handled) await serveStatic(req, res)
    })().catch((error) => {
      if (!res.headersSent) {
        sendError(res, 500, 'internal', error instanceof Error ? error.message : String(error))
      }
    })
  })

  return { server, store }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { server, store } = createDrawServer()

  server.listen(PORT, HOST, () => {
    console.log(`draw-web 监听 ${HOST}:${PORT}`)
    console.log(`持久化库: ${store.dbPath}`)
    console.log(`静态目录: ${STATIC_DIR}`)
    console.log(`字体素材: ${ASSETS_DIR}`)
  })

  let shuttingDown = false
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (shuttingDown) return
      shuttingDown = true
      server.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 1200).unref()
    })
  }
}
