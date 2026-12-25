import type http from 'node:http'
import type { Duplex } from 'node:stream'
import type { PtyEvent, PtyHandle, ResourceEngine } from '@ursi/resource-engine'
import { parseControlFrame, type TerminalSize } from '@ursi/terminal-channel'
import {
  acceptWebSocket,
  decodeWsFrames,
  encodeWsFrame,
  OPCODE,
  readSecWebSocketKey,
  readSize,
  rejectUpgrade,
  type WsConnection,
} from './websocket.ts'

/**
 * 一条 PTY ↔ WebSocket 中继。
 *
 * 这个模块只做三件事：握手、把客户端控制帧转成 PTY 操作、把 PTY 输出转成二进制帧。
 * 启动命令怎么拼、会话身份叫什么、进程退出后要清什么，全由调用方通过 `launch` 与
 * `hooks` 决定：那是各 Agent 自己的业务，正是它们不可共享的部分。
 */

/** 单帧输入上限，与通道契约的分片大小一致。 */
const MAX_INPUT_BYTES = 65_536
const DEFAULT_PING_INTERVAL_MS = 5_000
const DEFAULT_PONG_TIMEOUT_MS = 10_000

export interface PtyLaunchSpec<TData = unknown> {
  /** PTY 工作目录的位置 URI（`file://` 或 `ssh://`）。 */
  locationUri: string
  /** 命令与参数，形如 `['sh', '-lc', script]`。 */
  command: string[]
  env?: Record<string, string>
  /** 握手时回给页面的 meta 帧；省略表示不回。 */
  meta?: Record<string, unknown> | null
  /**
   * 调用方在 launch 阶段算出的业务上下文（home 路径、会话文件、启动流等）。
   * 中继只把它原样带进后续回调，不解释内容。
   */
  data: TData
}

export interface PtyRelayHooks<TData = unknown> {
  /**
   * 建连时解析启动参数。抛错按握手失败处理，错误文案直接回给页面。
   * 这里可以 await（例如远程 home 要走一次 ssh），期间对端可能已断开。
   */
  launch: (context: PtyRelayContext<undefined>) => Promise<PtyLaunchSpec<TData>> | PtyLaunchSpec<TData>
  /** PTY 拿到句柄后回调，调用方在这里登记运行态。 */
  onOpen?: (context: PtyRelayContext<TData>, handle: PtyHandle) => void
  /** 用户在终端里正常退出（页面还在看）。 */
  onExit?: (context: PtyRelayContext<TData>, exitCode: number | undefined) => void
  /** 页面已经断开后才退出：调用方据此决定是否结束受管会话。 */
  onDetachedExit?: (context: PtyRelayContext<TData>, exitCode: number | undefined) => void
  /** PTY 层报错。 */
  onError?: (context: PtyRelayContext<TData>, message: string) => void
  /** 页面断开（无论 PTY 是否已起）。 */
  onDetach?: (context: PtyRelayContext<TData>) => void
}

export interface PtyRelayContext<TData = unknown> {
  /** 从路径里解析出来的会话标识（路由的 `:id` 段，已 decode）。 */
  sessionId: string
  /** 握手时的尺寸，PTY 就按它创建。 */
  size: TerminalSize
  /** 完整请求 URL，供 `launch` 读业务参数。 */
  url: URL
  /** 已建好的 WS 连接，`launch` 可以在启动前先回一帧。 */
  ws: WsConnection
  /**
   * `launch` 交出的业务上下文。`launch` 自己的入参里没有它（那时还没算出来），
   * 其余回调里一定有。
   */
  data: TData
}

export interface PtyRelayHeartbeatOptions {
  /** 服务端发送 WS Ping 的间隔（默认 5000ms）。 */
  intervalMs?: number
  /** 未收到客户端 Pong 或任意数据帧的超时阈值（默认 10000ms）。 */
  timeoutMs?: number
}

export interface PtyRelayOptions<TData = unknown> {
  engine: () => ResourceEngine
  hooks: PtyRelayHooks<TData>
  /** 心跳保活配置；传 `false` 关闭，默认每 5s 发 Ping、10s 无响应断开半开连接。 */
  heartbeat?: PtyRelayHeartbeatOptions | false
}

/** 从路径里取会话标识：`pathPattern` 里的 `:id` 段。 */
export function matchSessionId(pathname: string, pathPattern: RegExp): string | null {
  const match = pathname.match(pathPattern)
  return match ? decodeURIComponent(match[1]) : null
}

/**
 * 建一条中继。返回的函数直接接到 `server.on('upgrade')` 上。
 *
 * `pathPattern` 必须只有一个捕获组，且就是会话标识。
 */
export function createPtyRelay<TData = unknown>(
  pathPattern: RegExp,
  options: PtyRelayOptions<TData>,
): (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void {
  // 泛型只服务于调用方的类型检查：中继拿到的是同一份对象，原样传给回调。
  const relayOptions = options as unknown as PtyRelayOptions<never>
  return (req, socket, head) => {
    void run(req, socket, head, pathPattern, relayOptions)
  }
}

export type PtyResizeMode = 'auto' | 'mirror' | 'claim'

interface SessionResizeState {
  owner: symbol | null
  connections: Set<symbol>
}

const sessionResizeStates = new Map<string, SessionResizeState>()

function readResizeMode(searchParams: URLSearchParams): PtyResizeMode {
  const raw = searchParams.get('resizeMode')?.trim().toLowerCase()
  if (raw === 'mirror' || raw === 'claim') return raw
  return 'auto'
}

function registerResizeConnection(
  sessionId: string,
  connId: symbol,
  mode: PtyResizeMode,
): SessionResizeState {
  let state = sessionResizeStates.get(sessionId)
  if (!state) {
    state = { owner: null, connections: new Set() }
    sessionResizeStates.set(sessionId, state)
  }
  state.connections.add(connId)
  if (mode === 'claim' || (mode === 'auto' && state.owner === null)) {
    state.owner = connId
  }
  return state
}

function canResizeConnection(sessionId: string, connId: symbol, mode: PtyResizeMode): boolean {
  if (mode === 'mirror') return false
  const state = sessionResizeStates.get(sessionId)
  if (!state) return true
  if (mode === 'claim') {
    state.owner = connId
    return true
  }
  if (state.owner === null || state.owner === connId) {
    state.owner = connId
    return true
  }
  return false
}

function unregisterResizeConnection(sessionId: string, connId: symbol): void {
  const state = sessionResizeStates.get(sessionId)
  if (!state) return
  state.connections.delete(connId)
  if (state.owner === connId) {
    state.owner = null
  }
  if (state.connections.size === 0) {
    sessionResizeStates.delete(sessionId)
  }
}

async function run(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  pathPattern: RegExp,
  options: PtyRelayOptions<never>,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const sessionId = matchSessionId(url.pathname, pathPattern)
  const secKey = readSecWebSocketKey(req.headers as Record<string, unknown>)
  if (!sessionId || !secKey) {
    rejectUpgrade(socket, 400, 'Bad Request')
    return
  }

  const size = readSize(url.searchParams)
  const resizeMode = readResizeMode(url.searchParams)
  const connId = Symbol('pty-relay-conn')
  registerResizeConnection(sessionId, connId, resizeMode)
  const ws = acceptWebSocket(socket, secKey)

  const launchContext: PtyRelayContext<undefined> = { sessionId, size, url, ws, data: undefined }

  let detached = false
  let serverClosing = false
  let detachNotified = false
  let context: PtyRelayContext<never> | null = null
  let handle: PtyHandle | null = null
  let incoming = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
  let lastSeenAt = Date.now()
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null

  const stopHeartbeat = (): void => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  const closeHandle = (): void => {
    stopHeartbeat()
    unregisterResizeConnection(sessionId, connId)
    try {
      handle?.close()
    } catch {
      // 已经退出时 close 可能抛错。
    }
    handle = null
  }

  const notifyDetach = (): void => {
    if (!context || detachNotified) return
    detachNotified = true
    options.hooks.onDetach?.(context)
  }

  const markDetached = (): void => {
    if (serverClosing) return
    detached = true
    closeHandle()
    notifyDetach()
  }

  if (options.heartbeat !== false) {
    const intervalMs = Math.max(200, options.heartbeat?.intervalMs ?? DEFAULT_PING_INTERVAL_MS)
    const timeoutMs = Math.max(intervalMs, options.heartbeat?.timeoutMs ?? DEFAULT_PONG_TIMEOUT_MS)
    heartbeatTimer = setInterval(() => {
      if (detached || serverClosing || socket.destroyed) {
        stopHeartbeat()
        return
      }
      if (Date.now() - lastSeenAt > timeoutMs) {
        markDetached()
        socket.destroy(new Error('WebSocket heartbeat timeout'))
        return
      }
      ws.sendPing()
    }, intervalMs)
    heartbeatTimer.unref?.()
  }

  const processIncoming = (chunk: Buffer): void => {
    incoming = incoming.length > 0 ? Buffer.concat([incoming, chunk]) : chunk
    const { frames, remainder } = decodeWsFrames(incoming)
    incoming = remainder
    for (const frame of frames) {
      lastSeenAt = Date.now()
      if (frame.opcode === OPCODE.close) {
        markDetached()
        ws.close()
        return
      }
      if (frame.opcode === OPCODE.pong) {
        continue
      }
      if (frame.opcode === OPCODE.ping) {
        if (!socket.destroyed && socket.writable) {
          try {
            socket.write(encodeWsFrame(OPCODE.pong, frame.payload))
          } catch {
            // 对端已断。
          }
        }
        continue
      }
      if (frame.opcode !== OPCODE.text && frame.opcode !== OPCODE.binary) continue
      const control = parseControlFrame(frame.payload.toString('utf8'))
      if (!control) continue
      if (control.type === 'input') {
        if (control.data.length <= MAX_INPUT_BYTES) handle?.write(control.data)
        continue
      }
      if (!canResizeConnection(sessionId, connId, resizeMode)) continue
      handle?.resize(
        Math.max(2, Math.min(500, control.cols)),
        Math.max(2, Math.min(500, control.rows)),
      )
    }
  }

  const cleanup = (): void => {
    if (serverClosing) return
    markDetached()
  }
  socket.on('close', cleanup)
  socket.on('error', cleanup)
  socket.on('data', processIncoming)

  let launchSpec: PtyLaunchSpec<never>
  try {
    launchSpec = await options.hooks.launch(launchContext)
  } catch (error) {
    stopHeartbeat()
    unregisterResizeConnection(sessionId, connId)
    serverClosing = true
    ws.sendText({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    ws.close()
    return
  }

  if (launchSpec.meta) ws.sendText(launchSpec.meta)

  const activeContext: PtyRelayContext<never> = { ...launchContext, data: launchSpec.data }
  context = activeContext
  if (detached || socket.destroyed) {
    notifyDetach()
    closeHandle()
    return
  }
  const onPtyEvent = (event: PtyEvent): void => {
    if (event.kind === 'data' && event.data) {
      ws.sendBinary(event.data)
      return
    }
    if (event.kind === 'exit') {
      stopHeartbeat()
      if (detached) options.hooks.onDetachedExit?.(activeContext, event.exitCode)
      else options.hooks.onExit?.(activeContext, event.exitCode)
      serverClosing = true
      ws.sendText({ type: 'closed', message: `终端会话已结束 (exit code ${event.exitCode ?? 0})` })
      ws.close()
      return
    }
    if (event.kind === 'error') {
      stopHeartbeat()
      options.hooks.onError?.(activeContext, event.error ?? 'PTY 异常')
      serverClosing = true
      ws.sendText({ type: 'error', message: event.error ?? 'PTY 异常' })
      ws.close()
    }
  }

  try {
    const canInitialResize = canResizeConnection(sessionId, connId, resizeMode)
    handle = await options.engine().openPty(
      launchSpec.locationUri,
      {
        command: launchSpec.command[0],
        args: launchSpec.command.slice(1),
        cols: canInitialResize ? size.cols : 120,
        rows: canInitialResize ? size.rows : 36,
        env: launchSpec.env,
      },
      onPtyEvent,
    )
  } catch (error) {
    stopHeartbeat()
    unregisterResizeConnection(sessionId, connId)
    options.hooks.onError?.(activeContext, error instanceof Error ? error.message : String(error))
    serverClosing = true
    ws.sendText({
      type: 'error',
      message: `启动终端失败：${error instanceof Error ? error.message : String(error)}`,
    })
    ws.close()
    return
  }

  if (detached || socket.destroyed) {
    if (socket.destroyed) markDetached()
    closeHandle()
    return
  }
  options.hooks.onOpen?.(activeContext, handle)
  socket.resume()
  // 握手带过来的字节（head）可能已经包含完整帧，补处理一次。
  if (incoming.length > 0) processIncoming(Buffer.alloc(0))
}
