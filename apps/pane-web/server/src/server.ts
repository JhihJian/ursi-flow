import http from 'node:http'
import { createStaticHandler, sendError } from '@ursi/http-server'
import { HOST, PORT, STATIC_DIR } from './config.ts'
import { isTmuxAvailable, terminalRelay } from './pty-bridge.ts'
import { shutdownResourceEngine } from './remote.ts'
import { closeAllSseClients, handleApiRequest } from './routes.ts'
import { startPaneHubSync } from './session-hub.ts'

export function createPaneServer() {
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
        sendError(res, 500, 'internal', err instanceof Error ? err.message : String(err))
      }
    })
  })

  server.on('upgrade', terminalRelay)
  return server
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const stopSync = startPaneHubSync()
  const server = createPaneServer()

  server.listen(PORT, HOST, async () => {
    console.log(`pane-web 监听 ${HOST}:${PORT}`)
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
