import http from 'node:http'
import { HOST, PORT, STATIC_DIR } from './config.ts'
import { ensureStateDir, statePaths } from './state.ts'
import { createApiHandler } from './http/router.ts'
import { createStaticHandler } from './http/static.ts'
import { sendJson } from './http/respond.ts'
import { defaultHomeIfValid } from './shared/pi-home.ts'
import { homes } from './config/registry.ts'
import { createSessionService } from './sessions/service.ts'
import { setChatTranscript, setSessionService } from './sessions/routes.ts'
import { chatTranscript, disposeAllChats } from './runtime/chat.ts'
import { startHeartbeatSync } from './runtime/live-sessions.ts'
import './config/routes.ts'
import './sessions/routes.ts'
import './runtime/routes.ts'

/**
 * pi-web 服务端：一个进程托管配置、活会话清单与对话运行时。
 *
 * 历史会话轨迹回看已迁至 review-web，本服务不再扫描 sessions/ 目录，
 * 会话实体表只由本进程运行时与跨进程心跳驱动。
 */

ensureStateDir()
const service = await createSessionService()
setSessionService(service)
// 轨迹接口在有本地运行时时以运行时的行文本为准：两域不互相 import，由这里接上。
setChatTranscript(chatTranscript)

const api = createApiHandler()
const serveStatic = createStaticHandler(STATIC_DIR)

/** 跨进程心跳的定期合流：会话清单只读，运行态由心跳定时同步。 */
const stopHeartbeatSync = startHeartbeatSync()

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const pathname = url.pathname

  if (pathname === '/healthz' || pathname === '/api/health') {
    sendJson(res, 200, {
      status: 'ok',
      defaultHome: defaultHomeIfValid(),
      writePolicy: 'trusted-lan',
      stateDir: statePaths().root,
      homes: homes.list().length,
    })
    return
  }

  void (async () => {
    const handled = await api(req, res, pathname)
    if (!handled) await serveStatic(req, res)
  })().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code: 'internal', message } }))
    }
  })
})

server.listen(PORT, HOST, () => {
  console.log(`pi-web 监听 ${HOST}:${PORT}`)
  console.log(`静态目录: ${STATIC_DIR}`)
  console.log(`状态目录: ${statePaths().root}`)
  console.log(`默认 pi home: ${defaultHomeIfValid() ?? '（默认位置没有找到 pi home）'}`)
})

let shuttingDown = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return
    shuttingDown = true
    // 顺序：先停心跳与 SSE 订阅者（否则 server.close() 会挂住），再释放对话。
    void (async () => {
      stopHeartbeatSync()
      await disposeAllChats()
      service.flush()
      server.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 1500).unref()
    })()
  })
}
