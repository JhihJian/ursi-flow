import { createHash } from 'node:crypto'
import type http from 'node:http'
import { homedir } from 'node:os'
import type { Duplex } from 'node:stream'
import { AGY_BIN } from './config.ts'
import {
  endDetachedLocalSession,
  getAgySession,
  registerLocalSession,
  removeHeartbeatFile,
  removeLocalSession,
  resolveCwdUri,
  setSessionExitHook,
  tmuxSessionNameOf,
} from './live-sessions.ts'
import { getResourceEngine, shellQuote } from './remote.ts'

/**
 * RFC 6455 WebSocket 升级与帧编解码 + PTY 桥接。
 *
 * 1. 每个会话绑定确定性的 tmux 会话名 `agy-<id前12位>`，目录取自会话实体（远程是 ssh:// URI）。
 * 2. PTY 一律经 `@ursi/resource-engine.openPty` 打开：本机 file:// 与远程 ssh:// 同一条路径。
 *    命令包在 `sh -lc` 里，使 ~/.local/bin、/opt/homebrew/bin 进 PATH。
 * 3. 若该会话已在某个 tmux pane 中运行（用户从终端启动），直接 attach 那个 tmux 会话；
 *    否则 `tmux new-session -A -s agy-<shortId> -c <cwd> -- agy [--conversation <id>] ...`。
 * 4. 启动失败以 error 帧回给页面并移除登记，服务进程不退出。
 */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

let cachedTmuxAvailable: boolean | null = null

export async function isTmuxAvailable(): Promise<boolean> {
  if (cachedTmuxAvailable !== null) return cachedTmuxAvailable
  try {
    const res = await getResourceEngine().exec(`file://${homedir()}`, 'tmux', ['-V'], 5_000)
    cachedTmuxAvailable = res.exitCode === 0
  } catch {
    cachedTmuxAvailable = false
  }
  return cachedTmuxAvailable
}

/** 若某个活跃 agy 进程运行在 tmux pane（如 `%3`）中，反查它所属的 tmux session 名称。 */
export async function resolveTmuxSessionByPane(paneId: string | null): Promise<string | null> {
  if (!paneId || !(await isTmuxAvailable())) return null
  try {
    const res = await getResourceEngine().exec(
      `file://${homedir()}`,
      'tmux',
      ['list-panes', '-a', '-F', '#{pane_id}|#{session_name}'],
      5_000,
    )
    if (res.exitCode !== 0) return null
    for (const line of res.stdout.split('\n')) {
      const [id, sessionName] = line.trim().split('|')
      if (id === paneId && sessionName) return sessionName
    }
  } catch {
    // ignore
  }
  return null
}

export interface AgyTerminalLaunchSpec {
  sessionId: string
  isNew: boolean
  cwd: string
  cols: number
  rows: number
  model?: string | null
  mode?: string | null
  effort?: string | null
  initialPrompt?: string | null
}

export interface AgyTerminalLaunch {
  kind: 'local' | 'ssh'
  device: string | null
  /** 传给 resource-engine 的位置 URI，远程为 ssh://，本机为 file:// */
  locationUri: string
  /** PTY 里执行的命令（已包在登录 shell 内） */
  command: string[]
  tmuxSession: string | null
  /** 远程 tmux 会话名（本机 attach 外部会话时为其实际会话名） */
  cwd: string
}

/** 在登录 shell 里执行一段脚本，使 agy / tmux 按用户 PATH 解析。 */
function loginShell(script: string): string[] {
  return ['sh', '-lc', script]
}

/** 构造专职化的 agy CLI TUI 启动命令（本机与远程 ssh:// 同构）。 */
export function buildAgyTerminalCommand(spec: AgyTerminalLaunchSpec): AgyTerminalLaunch {
  const existing = getAgySession(spec.sessionId)
  const resolved = resolveCwdUri(spec.cwd || existing?.cwd || existing?.locationUri)

  const agyCmd: string[] = [AGY_BIN]
  const hasDiskConversation = Boolean(existing?.disk && existing.disk.stepCount > 0)

  if (!spec.isNew && hasDiskConversation) {
    agyCmd.push('--conversation', spec.sessionId)
  }
  if (spec.model?.trim()) {
    agyCmd.push('--model', spec.model.trim())
  }
  if (spec.mode?.trim()) {
    agyCmd.push('--mode', spec.mode.trim())
  }
  if (spec.effort?.trim()) {
    agyCmd.push('--effort', spec.effort.trim())
  }
  if (spec.initialPrompt?.trim()) {
    agyCmd.push('-i', spec.initialPrompt.trim())
  }
  const quotedAgy = agyCmd.map(shellQuote).join(' ')
  const quotedCwd = shellQuote(resolved.cwd)
  const tmuxSession = tmuxSessionNameOf(spec.sessionId)
  const paneTarget = existing?.telemetry.tmuxPane?.trim()

  // tmux 已有该会话（外部终端启动）就 attach 到它的实际会话名，否则新建受管会话
  const script = paneTarget
    ? `if command -v tmux >/dev/null 2>&1; then S=$(tmux list-panes -a -F '#{pane_id}|#{session_name}' 2>/dev/null | awk -F'|' -v p=${shellQuote(paneTarget)} '$1==p{print $2; exit}'); if [ -n "$S" ]; then exec tmux attach-session -t "$S"; fi; exec tmux new-session -A -s ${shellQuote(tmuxSession)} -c ${quotedCwd} -- ${quotedAgy}; else cd ${quotedCwd} && exec ${quotedAgy}; fi`
    : `if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ${shellQuote(tmuxSession)} -c ${quotedCwd} -- ${quotedAgy}; else cd ${quotedCwd} && exec ${quotedAgy}; fi`

  return {
    kind: resolved.kind,
    device: resolved.device,
    locationUri: resolved.locationUri,
    command: loginShell(script),
    tmuxSession,
    cwd: resolved.cwd,
  }
}

/** 关闭指定会话对应的受管 tmux 会话（`agy-<shortId>`），绝不误杀用户外部自己的 tmux 窗格。 */
export async function killManagedTmuxSession(
  sessionId: string,
  _tmuxPane?: string | null,
): Promise<boolean> {
  if (!(await isTmuxAvailable())) return false
  const tmuxSession = tmuxSessionNameOf(sessionId)
  try {
    const res = await getResourceEngine().exec(
      `file://${homedir()}`,
      'tmux',
      ['kill-session', '-t', tmuxSession],
      5_000,
    )
    return res.exitCode === 0
  } catch {
    return false
  }
}

// 当检测到受管 agy 进程退出时，自动清理对应的受管 tmux 会话（不影响外部自己的终端/tmux）
setSessionExitHook(({ sessionId, wasManagedWeb }) => {
  if (wasManagedWeb) {
    void killManagedTmuxSession(sessionId)
  }
})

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
        // 超过 16MB 异常帧直接丢弃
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
  close: (code?: number) => void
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

export function handleTerminalUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
): void {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/terminal$/)
  const secKey = req.headers['sec-websocket-key']

  if (!match || typeof secKey !== 'string' || !secKey) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }

  const sessionId = decodeURIComponent(match[1])
  const isNew = url.searchParams.get('new') === '1'
  const cols = clampDim(Number(url.searchParams.get('cols') ?? '100'), 100)
  const rows = clampDim(Number(url.searchParams.get('rows') ?? '30'), 30)
  const requestedCwd = url.searchParams.get('cwd')
  const model = url.searchParams.get('model')
  const mode = url.searchParams.get('mode')
  const effort = url.searchParams.get('effort')
  const initialPrompt = url.searchParams.get('prompt')

  let launch: AgyTerminalLaunch
  try {
    launch = buildAgyTerminalCommand({
      sessionId,
      isNew,
      cwd: requestedCwd ?? '',
      cols,
      rows,
      model,
      mode,
      effort,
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
  const existing = getAgySession(sessionId)

  registerLocalSession({
    id: sessionId,
    kind: 'chat',
    cwd: launch.locationUri,
    title: existing?.title ?? null,
    firstMessage: initialPrompt ?? existing?.firstMessage ?? null,
    model: model ?? null,
    mode: mode ?? null,
    effort: effort ?? null,
    startedAt: existing?.telemetry.startedAt ?? Date.now(),
    updatedAt: Date.now(),
    pid: process.pid,
    status: 'idle',
  })

  ws.sendText({
    type: 'meta',
    sessionId,
    tmuxSession: launch.tmuxSession,
    cwd: launch.locationUri,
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
            // 页面还连着：是用户在 TUI 里退出了 agy，收掉受管 tmux 会话与登记
            void killManagedTmuxSession(sessionId)
            removeHeartbeatFile(sessionId)
            removeLocalSession(sessionId)
          } else {
            // 页面已断开只是关了标签页：agy 若已拿到锁就在 tmux 里继续跑，登记保留供回来时关闭；
            // 从未拿到锁就结束，说明 agy 根本没起来（目录不被信任、未登录等），撤掉这个空登记
            endDetachedLocalSession(sessionId)
          }
          ws.sendText({
            type: 'closed',
            message: `Antigravity TUI 会话已结束 (exit code ${ev.exitCode ?? 0})`,
          })
          ws.close()
          return
        }
        if (ev.kind === 'error') {
          ws.sendText({ type: 'error', message: ev.error ?? 'PTY 异常' })
          removeLocalSession(sessionId)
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
        message: `启动 ${launch.kind === 'ssh' ? `远程设备 ${launch.device} 上的 ` : ''}Antigravity TUI 失败：${msg}`,
      })
      removeLocalSession(sessionId)
      ws.close()
    })
}
