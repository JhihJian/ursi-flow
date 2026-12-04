import http from 'node:http'
import { createStaticHandler, sendError } from '@ursi/http-server'
import { createApiHandler } from './routes.ts'
import {
  createRouterStateStore,
  HOST,
  PORT,
  STATIC_DIR,
  type RouterStateStore,
} from './store.ts'

export function createRouterServer(opts?: {
  store?: RouterStateStore
  staticDir?: string
}) {
  const store = opts?.store ?? createRouterStateStore()
  const handleApi = createApiHandler({ store })
  const serveStatic = createStaticHandler(opts?.staticDir ?? STATIC_DIR)

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    void (async () => {
      const handled = await handleApi(req, res, url)
      if (!handled) {
        await serveStatic(req, res)
      }
    })().catch((err) => {
      if (!res.headersSent) {
        sendError(
          res,
          500,
          'internal',
          err instanceof Error ? err.message : String(err),
        )
      }
    })
  })

  return { server, store }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { server, store } = createRouterServer()

  server.listen(PORT, HOST, () => {
    console.log(`router-web 监听 ${HOST}:${PORT}`)
    console.log(`持久化文件: ${store.stateFile}`)
    console.log(`静态目录: ${STATIC_DIR}`)
  })

  let shuttingDown = false
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (shuttingDown) return
      shuttingDown = true
      server.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 1200).unref()
    })
  }
}
