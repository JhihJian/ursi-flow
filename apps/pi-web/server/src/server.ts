import http from 'node:http'
import { HOST, PORT, STATIC_DIR } from './config.ts'
import { ensureStateDir, statePaths } from './state.ts'
import { createApiHandler } from './http/router.ts'
import { createStaticHandler } from './http/static.ts'
import { sendJson } from './http/respond.ts'
import { defaultHomeIfValid } from './shared/pi-home.ts'
import { homes } from './config/registry.ts'
import { createSessionService } from './sessions/service.ts'
import { detachRuntime } from './sessions/registry.ts'
import { setBeforeDeleteHook, setSessionService } from './sessions/routes.ts'
import {
  handleTerminalUpgrade,
  isTmuxAvailable,
  killManagedTmuxSessionWhere,
  removeHeartbeatFile,
  tuiInstanceIdOf,
} from './runtime/pty-bridge.ts'
import { startHeartbeatSync } from './runtime/live-sessions.ts'
import './config/routes.ts'
import './sessions/routes.ts'
import './runtime/routes.ts'
import './runtime/entity-routes.ts'

/**
 * pi-web 服务端：一个进程托管配置、活会话清单与原生 pi CLI TUI 终端桥接。
 */

ensureStateDir()
const service = await createSessionService()
setSessionService(service)
setBeforeDeleteHook((entity) => {
  if (entity.originated === 'web') {
    // 钩子是同步的，远程 tmux 杀不掉也照删登记；PTY 退出时还会再收一次
    void killManagedTmuxSessionWhere(entity.id, entity.cwd).catch(() => false)
    const homePath = entity.origin.kind === 'home' ? entity.origin.homePath : null
    removeHeartbeatFile(homePath, entity.id)
    detachRuntime(entity.id, tuiInstanceIdOf(entity.id))
  }
})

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
      tmuxAvailable: isTmuxAvailable(),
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

server.on('upgrade', (req, socket, head) => {
  handleTerminalUpgrade(req, socket, head).catch((err) => {
    if (socket.destroyed) return
    socket.write('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n')
    socket.destroy()
    console.warn(`[pi-web] 终端升级失败：${err instanceof Error ? err.message : String(err)}`)
  })
})

server.listen(PORT, HOST, () => {
  console.log(`pi-web 监听 ${HOST}:${PORT}`)
  console.log(`静态目录: ${STATIC_DIR}`)
  console.log(`状态目录: ${statePaths().root}`)
  console.log(`tmux 可用: ${isTmuxAvailable()}`)
  console.log(`默认 pi home: ${defaultHomeIfValid() ?? '（默认位置没有找到 pi home）'}`)
})

let shuttingDown = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return
    shuttingDown = true
    void (async () => {
      stopHeartbeatSync()
      service.flush()
      server.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 1500).unref()
    })()
  })
}
