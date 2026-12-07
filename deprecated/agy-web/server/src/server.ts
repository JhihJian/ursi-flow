import http from 'node:http'
import { AGY_HOME, HOST, PORT, STATIC_DIR } from './config.ts'
import { startLiveSessionSync } from './live-sessions.ts'
import { shutdownResourceEngine } from './remote.ts'
import { isTmuxAvailable, terminalRelay } from './pty-bridge.ts'
import { createStaticHandler, sendError } from '@ursi/http-server'
import { closeAllSseClients, handleApiRequest } from './routes.ts'

export function createAgyServer() {
  const serveStatic = createStaticHandler(STATIC_DIR)
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    void (async () => {
      const handled = await handleApiRequest(req, res, url.pathname)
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

  server.on('upgrade', terminalRelay)

  return server
}

// 直接作为主入口启动时监听端口
if (import.meta.url === `file://${process.argv[1]}`) {
  const stopSync = startLiveSessionSync()
  const server = createAgyServer()

  server.listen(PORT, HOST, async () => {
    console.log(`agy-web 监听 ${HOST}:${PORT}`)
    console.log(`AGY_HOME: ${AGY_HOME}`)
    console.log(`tmux 可用: ${await isTmuxAvailable()}`)
    console.log(`静态目录: ${STATIC_DIR}`)
  })

  let shuttingDown = false
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (shuttingDown) return
      shuttingDown = true
      void (async () => {
        stopSync()
        closeAllSseClients()
        await shutdownResourceEngine()
        server.close(() => process.exit(0))
        setTimeout(() => process.exit(0), 1200).unref()
      })()
    })
  }
}
