import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import type http from 'node:http'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { homes } from '../config/registry.ts'
import { defaultHomeIfValid, HomeError } from '../shared/pi-home.ts'
import {
  detachRuntime,
  getEntity,
  markWebOriginated,
  syncRuntime,
} from '../sessions/registry.ts'
import { detectPlugin } from './live-sessions.ts'
import { getResourceEngine, resolvePiCwdUri, resolveRemotePiHome, shellQuote } from './remote.ts'

/**
 * RFC 6455 WebSocket 升级与帧编解码 + PTY 桥接。
 *
 * 1. 每个会话绑定确定性的 tmux 会话名 `pi-<id前12位>`，目录取自会话实体（远程是 ssh:// URI）。
 * 2. PTY 一律经 `@ursi/resource-engine.openPty` 打开：本机 file:// 与远程 ssh:// 同一条路径。
 *    命令包在 `sh -lc` 里，使 ~/.local/bin、/opt/homebrew/bin 进 PATH。
 * 3. 若该会话已在某个 tmux pane 中运行（通过心跳 `tmuxPane` 反查），直接 attach 那个 tmux 会话；
 *    否则 `tmux new-session -A -s pi-<shortId> -c <cwd> -- env PI_CODING_AGENT_DIR=<home> pi ...`。
 * 4. 启动失败以 error 帧回给页面并撤登记，服务进程不退出。
 */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const PI_BIN = process.env.PI_BIN?.trim() || 'pi'
const REPO_EXTENSION_PATH = fileURLToPath(
  new URL('../../extension/pi-session-heartbeat.ts', import.meta.url),
)

let cachedTmuxAvailable: boolean | null = null

export function isTmuxAvailable(): boolean {
  if (cachedTmuxAvailable !== null) return cachedTmuxAvailable
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    cachedTmuxAvailable = true
  } catch {
    cachedTmuxAvailable = false
  }
  return cachedTmuxAvailable
}

export function tmuxSessionNameOf(sessionId: string): string {
  const clean = sessionId.replace(/[^a-zA-Z0-9_-]/g, '')
  return `pi-${clean.slice(0, 12) || 'session'}`
}

export function tuiInstanceIdOf(sessionId: string): string {
  return `tui:${sessionId}`
}

/** 若某个活跃 pi 进程运行在 tmux pane（如 `%3`）中，反查它所属的 tmux session 名称。 */
export function resolveTmuxSessionByPane(paneId: string | null): string | null {
  if (!paneId || !isTmuxAvailable()) return null
  try {
    const out = execFileSync(
      'tmux',
      ['list-panes', '-a', '-F', '#{pane_id}|#{session_name}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
    for (const line of out.split('\n')) {
      const [id, sessionName] = line.trim().split('|')
      if (id === paneId && sessionName) return sessionName
    }
  } catch {
    // ignore
  }
  return null
}

/** 关闭指定会话对应的受管 tmux 会话（`pi-<shortId>`），绝不误杀用户外部自己的 tmux 窗格。 */
export function killManagedTmuxSession(sessionId: string): boolean {
  if (!isTmuxAvailable()) return false
  const tmuxSession = tmuxSessionNameOf(sessionId)
  try {
    execFileSync('tmux', ['kill-session', '-t', tmuxSession], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** 清理本会话在 pi home 下的心跳残留文件。 */
export function removeHeartbeatFile(homePath: string | null, sessionId: string): void {
  if (!homePath) return
  try {
    rmSync(join(homePath, 'state', 'running-sessions', `${sessionId}.json`), { force: true })
  } catch {
    // ignore
  }
}

export interface PiTerminalLaunchSpec {
  sessionId: string
  isNew: boolean
  home?: string | null
  cwd: string
  cols: number
  rows: number
  model?: string | null
  thinkingLevel?: string | null
  initialPrompt?: string | null
}

function resolveHomePath(requestedHome?: string | null, entityHome?: string | null): string {
  if (entityHome) return entityHome
  if (requestedHome?.trim()) {
    const raw = requestedHome.trim()
    const match = homes.list().find((h) => h.id === raw || h.path === raw)
    if (match) return match.path
    return raw
  }
  const def = defaultHomeIfValid() ?? homes.list().find((h) => h.valid)?.path
  if (!def) {
    throw new HomeError('未找到可用的 pi home，请先在配置页登记或初始化一个 pi home', 400, 'home_missing')
  }
  return def
}

export interface PiTerminalLaunch {
  kind: 'local' | 'ssh'
  device: string | null
  /** 传给 resource-engine 的位置 URI，远程为 ssh://，本机为 file:// */
  locationUri: string
  /** PTY 里执行的命令（已包在登录 shell 内） */
  command: string[]
  tmuxSession: string | null
  cwd: string
  /** pi 在哪台机器上跑就用哪台机器的 home：远程是设备上的路径，不是本机的 */
  homePath: string
}

/**
 * 构造专职化的 pi CLI TUI 启动命令（本机与远程 ssh:// 同构，都包在登录 shell 里）。
 * 远程目录时 pi home 取设备上的 `~/.pi/agent`，本机登记的 home 对远程没有意义。
 */
export async function buildPiTerminalCommand(spec: PiTerminalLaunchSpec): Promise<PiTerminalLaunch> {
  const existing = getEntity(spec.sessionId)
  const entityHome = existing?.origin.kind === 'home' ? existing.origin.homePath : null
  const resolved = resolvePiCwdUri(spec.cwd || existing?.cwd || '')
  const cwd = resolved.cwd
  if (resolved.kind === 'local' && !existsSync(cwd)) {
    throw new HomeError(`工作目录不存在：${cwd}`, 409, 'cwd_missing', { cwd })
  }
  const homePath =
    resolved.kind === 'ssh' ? await resolveRemotePiHome(resolved.device!) : resolveHomePath(spec.home, entityHome)

  const piCmd: string[] = [PI_BIN]
  if (resolved.kind === 'local' && !spec.isNew && existing?.filePath && existsSync(existing.filePath)) {
    piCmd.push('--session', existing.filePath)
  } else {
    piCmd.push('--session-id', spec.sessionId)
    piCmd.push('--session-dir', join(homePath, 'sessions'))
  }
  if (spec.model?.trim()) {
    piCmd.push('--model', spec.model.trim())
  }
  if (spec.thinkingLevel?.trim()) {
    piCmd.push('--thinking', spec.thinkingLevel.trim())
  }
  // 若该 pi home 未安装心跳扩展，则通过 -e 临时注入仓库内置心跳扩展以保证遥测可用（只对本机 home 有效）
  if (resolved.kind === 'local' && !detectPlugin(homePath) && existsSync(REPO_EXTENSION_PATH)) {
    piCmd.push('-e', REPO_EXTENSION_PATH)
  }
  if (spec.initialPrompt?.trim()) {
    piCmd.push('--', spec.initialPrompt.trim())
  }

  const quotedPi = ['env', `PI_CODING_AGENT_DIR=${homePath}`, ...piCmd].map(shellQuote).join(' ')
  const quotedCwd = shellQuote(cwd)
  const tmuxSession = tmuxSessionNameOf(spec.sessionId)
  const paneTarget = existing?.telemetry.tmuxPane?.trim()

  if (resolved.kind === 'local') {
    if (!isTmuxAvailable()) {
      return {
        kind: 'local',
        device: null,
        locationUri: resolved.locationUri,
        command: ['env', `PI_CODING_AGENT_DIR=${homePath}`, ...piCmd],
        tmuxSession: null,
        cwd,
        homePath,
      }
    }
    // 本机已有该会话的 tmux pane 就直接 attach 它的实际会话名，不经登录 shell
    const activePaneSession = resolveTmuxSessionByPane(paneTarget ?? null)
    if (activePaneSession) {
      return {
        kind: 'local',
        device: null,
        locationUri: resolved.locationUri,
        command: ['tmux', 'attach-session', '-t', activePaneSession],
        tmuxSession: activePaneSession,
        cwd,
        homePath,
      }
    }
  }

  // 远程：tmux 已有该会话（外部终端启动）就 attach 到它的实际会话名，否则新建受管会话
  const script = paneTarget
    ? `if command -v tmux >/dev/null 2>&1; then S=$(tmux list-panes -a -F '#{pane_id}|#{session_name}' 2>/dev/null | awk -F'|' -v p=${shellQuote(paneTarget)} '$1==p{print $2; exit}'); if [ -n "$S" ]; then exec tmux attach-session -t "$S"; fi; exec tmux new-session -A -s ${shellQuote(tmuxSession)} -c ${quotedCwd} -- ${quotedPi}; else cd ${quotedCwd} && exec ${quotedPi}; fi`
    : `if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ${shellQuote(tmuxSession)} -c ${quotedCwd} -- ${quotedPi}; else cd ${quotedCwd} && exec ${quotedPi}; fi`

  return {
    kind: resolved.kind,
    device: resolved.device,
    locationUri: resolved.locationUri,
    command: ['sh', '-lc', script],
    tmuxSession,
    cwd,
    homePath,
  }
}

/** 关掉会话对应的受管 tmux 会话：本机直接杀，远程设备上的经资源引擎执行。 */
export async function killManagedTmuxSessionWhere(
  sessionId: string,
  locationUri: string | null | undefined,
): Promise<boolean> {
  const tmuxSession = tmuxSessionNameOf(sessionId)
  if (locationUri?.startsWith('ssh://')) {
    try {
      const res = await getResourceEngine().exec(locationUri, [], 'tmux', ['kill-session', '-t', tmuxSession], 4_000)
      return res.exitCode === 0
    } catch {
      return false
    }
  }
  return killManagedTmuxSession(sessionId)
}

// ---------------------------------------------------------------------------
// RFC 6455 WebSocket 编解码器
// ---------------------------------------------------------------------------

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | opcode
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

export function encodeWsText(text: string): Buffer {
  return encodeWsFrame(0x01, Buffer.from(text, 'utf8'))
}

export function encodeWsBinary(data: Buffer): Buffer {
  return encodeWsFrame(0x02, data)
}

export interface DecodedWsFrame {
  opcode: number
  payload: Buffer
}

export function decodeWsFrames(buffer: Buffer): {
  frames: DecodedWsFrame[]
  remainder: Buffer
} {
  const frames: DecodedWsFrame[] = []
  let offset = 0

  while (offset + 2 <= buffer.length) {
    const byte0 = buffer[offset]
    const byte1 = buffer[offset + 1]
    const opcode = byte0 & 0x0f
    const masked = (byte1 & 0x80) !== 0
    let payloadLen = byte1 & 0x7f
    let headerLen = 2

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break
      payloadLen = buffer.readUInt16BE(offset + 2)
      headerLen = 4
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break
      const bigLen = buffer.readBigUInt64BE(offset + 2)
      if (bigLen > BigInt(16 * 1024 * 1024)) {
        return { frames, remainder: Buffer.alloc(0) }
      }
      payloadLen = Number(bigLen)
      headerLen = 10
    }

    const maskLen = masked ? 4 : 0
    const totalFrameLen = headerLen + maskLen + payloadLen
    if (offset + totalFrameLen > buffer.length) break

    const payloadStart = offset + headerLen + maskLen
    const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + payloadLen))

    if (masked) {
      const maskKey = buffer.subarray(offset + headerLen, offset + headerLen + 4)
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] ^= maskKey[i & 3]
      }
    }

    frames.push({ opcode, payload })
    offset += totalFrameLen
  }

  return {
    frames,
    remainder: buffer.subarray(offset),
  }
}

function clampDim(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(2, Math.min(500, Math.floor(value)))
}

interface WsClient {
  sendText: (obj: unknown) => void
  sendBinary: (data: Buffer) => void
  close: () => void
}

/** 完成 RFC 6455 握手后给 socket 套一层收发工具。 */
function acceptWebSocket(socket: Duplex, secKey: string): WsClient {
  const acceptKey = createHash('sha1').update(secKey + WS_GUID).digest('base64')
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '\r\n',
    ].join('\r\n'),
  )
  const send = (frame: Buffer) => {
    if (socket.destroyed || !socket.writable) return
    try {
      socket.write(frame)
    } catch {
      // ignore
    }
  }
  return {
    sendText: (obj) => send(encodeWsText(JSON.stringify(obj))),
    sendBinary: (data) => send(encodeWsBinary(data)),
    close: () => {
      if (socket.destroyed) return
      try {
        socket.end(encodeWsFrame(0x08, Buffer.alloc(0)))
      } catch {
        socket.destroy()
      }
    },
  }
}

export async function handleTerminalUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/terminal$/)
  const secKey = req.headers['sec-websocket-key']

  if (!match || typeof secKey !== 'string' || !secKey) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  // 解析远程 home 要走一次 ssh，期间对端可能已断开
  const alive = () => !socket.destroyed && socket.writable

  const sessionId = decodeURIComponent(match[1])
  const isNew = url.searchParams.get('new') === '1'
  const cols = clampDim(Number(url.searchParams.get('cols') ?? '100'), 100)
  const rows = clampDim(Number(url.searchParams.get('rows') ?? '30'), 30)
  const requestedCwd = url.searchParams.get('cwd')
  const requestedHome = url.searchParams.get('home')
  const model = url.searchParams.get('model')
  const thinkingLevel = url.searchParams.get('thinkingLevel')
  const initialPrompt = url.searchParams.get('prompt')

  let launch: PiTerminalLaunch
  try {
    launch = await buildPiTerminalCommand({
      sessionId,
      isNew,
      home: requestedHome,
      cwd: requestedCwd ?? '',
      cols,
      rows,
      model,
      thinkingLevel,
      initialPrompt,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    socket.write(
      `HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${message}`,
    )
    socket.destroy()
    return
  }

  const ws = acceptWebSocket(socket, secKey)
  const existing = getEntity(sessionId)
  if (!existing || existing.originated === 'web' || isNew) {
    markWebOriginated(sessionId)
  }
  syncRuntime({
    sessionId,
    instanceId: tuiInstanceIdOf(sessionId),
    homePath: launch.homePath,
    kind: 'chat',
    filePath: existing?.filePath ?? null,
    cwd: launch.locationUri,
    title: existing?.title ?? null,
    firstMessage: initialPrompt ?? existing?.firstMessage ?? null,
    toState: 'ready',
    ...(model ? { model: { provider: '', modelId: model, thinkingLevel: thinkingLevel ?? '' } } : {}),
  })

  ws.sendText({
    type: 'meta',
    sessionId,
    tmuxSession: launch.tmuxSession,
    cwd: launch.locationUri,
    homePath: launch.homePath,
  })

  let clientDetached = false
  let ptyHandle: { write: (d: Buffer | string) => void; resize: (c: number, r: number) => void; close: () => void } | null = null
  let incomingBuf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)

  const processIncoming = (chunk: Buffer) => {
    incomingBuf = incomingBuf.length > 0 ? Buffer.concat([incomingBuf, chunk]) : chunk
    const { frames, remainder } = decodeWsFrames(incomingBuf)
    incomingBuf = remainder

    for (const frame of frames) {
      if (frame.opcode === 0x08) {
        clientDetached = true
        ptyHandle?.close()
        ws.close()
        return
      }
      if (frame.opcode === 0x09) {
        if (!socket.destroyed && socket.writable) {
          try {
            socket.write(encodeWsFrame(0x0a, frame.payload))
          } catch {
            // ignore
          }
        }
        continue
      }
      if (frame.opcode === 0x01 || frame.opcode === 0x02) {
        try {
          const parsed = JSON.parse(frame.payload.toString('utf8')) as {
            type?: string
            data?: string
            cols?: number
            rows?: number
          }
          if (parsed.type === 'input' && typeof parsed.data === 'string' && parsed.data.length <= 65536) {
            ptyHandle?.write(parsed.data)
          } else if (parsed.type === 'resize') {
            ptyHandle?.resize(
              clampDim(Number(parsed.cols ?? cols), cols),
              clampDim(Number(parsed.rows ?? rows), rows),
            )
          }
        } catch {
          // ignore
        }
      }
    }
  }

  const cleanup = () => {
    clientDetached = true
    ptyHandle?.close()
  }
  socket.on('close', cleanup)
  socket.on('error', cleanup)

  void getResourceEngine()
    .openPty(
      launch.locationUri,
      [],
      {
        command: launch.command[0],
        args: launch.command.slice(1),
        cols,
        rows,
        env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      },
      (ev) => {
        if (ev.kind === 'data' && ev.data) {
          ws.sendBinary(ev.data)
          return
        }
        if (ev.kind === 'exit') {
          if (!clientDetached) {
            // 用户在 TUI 内退出 pi：收掉受管 tmux 会话、心跳残留与运行时登记
            void killManagedTmuxSessionWhere(sessionId, launch.locationUri)
            removeHeartbeatFile(launch.homePath, sessionId)
            detachRuntime(sessionId, tuiInstanceIdOf(sessionId))
          }
          ws.sendText({
            type: 'closed',
            message: `${launch.kind === 'ssh' ? '远程 ' : ''}Pi TUI 会话已结束 (exit code ${ev.exitCode ?? 0})`,
          })
          ws.close()
          return
        }
        if (ev.kind === 'error') {
          ws.sendText({ type: 'error', message: ev.error ?? 'PTY 异常' })
          detachRuntime(sessionId, tuiInstanceIdOf(sessionId))
          ws.close()
        }
      },
    )
    .then((handle) => {
      if (clientDetached || socket.destroyed) {
        handle.close()
        return
      }
      ptyHandle = handle
      if (incomingBuf.length > 0) processIncoming(Buffer.alloc(0))
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      ws.sendText({
        type: 'error',
        message: `启动${launch.kind === 'ssh' ? `远程设备 ${launch.device} 上的 ` : ''} Pi TUI 失败：${msg}`,
      })
      detachRuntime(sessionId, tuiInstanceIdOf(sessionId))
      ws.close()
    })
}
