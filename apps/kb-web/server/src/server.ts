import http from 'node:http'
import {
  createKbConfigStore,
  HOST,
  PORT,
  STATIC_DIR,
  type KbConfigStore,
} from './config.ts'
import { KbRepository } from './git-repo.ts'
import { createKbPrService, type GhRunner, type KbPrService } from './pr-service.ts'
import { createApiHandler, createStaticHandler, sendError } from './routes.ts'

export function createKbServer(opts?: {
  configStore?: KbConfigStore
  repo?: KbRepository
  prService?: KbPrService
  ghRunner?: GhRunner
  staticDir?: string
}) {
  const configStore = opts?.configStore ?? createKbConfigStore()
  const repo = opts?.repo ?? new KbRepository()
  const prService = opts?.prService ?? createKbPrService({ repo, gh: opts?.ghRunner })
  const handleApi = createApiHandler({ configStore, repo, prService })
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

  return { server, configStore, repo }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { server, configStore, repo } = createKbServer()
  const { kbHome, rootDir } = configStore.get()

  void repo.ensureRepo(rootDir).then(() => {
    server.listen(PORT, HOST, () => {
      console.log(`kb-web 监听 ${HOST}:${PORT}`)
      console.log(`KB_HOME: ${kbHome} (${rootDir})`)
      console.log(`静态目录: ${STATIC_DIR}`)
    })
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
