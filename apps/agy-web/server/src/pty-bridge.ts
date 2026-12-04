import { createHash } from 'node:crypto'
import type http from 'node:http'
import { homedir } from 'node:os'
import type { Duplex } from 'node:stream'
import { AGY_BIN } from './config.ts'
import {
  endDetachedLocalSession,
  getAgySession,
  registerLocalSession,
  releaseLocalSessionPty,
  removeHeartbeatFile,
  removeLocalSession,
  resolveCwdUri,
  retainLocalSessionPty,
  setSessionExitHook,
  tmuxSessionNameOf,
} from './live-sessions.ts'
import { getResourceEngine, shellQuote } from './remote.ts'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
let cachedTmuxAvailable: boolean | null = null

async function runTmux(args: string[], cwdUri = `file://${homedir()}`): Promise<boolean> {
  try {
    return (await getResourceEngine().exec(cwdUri, 'tmux', args, 5_000)).exitCode === 0
  } catch {
    return false
  }
}

export async function isTmuxAvailable(): Promise<boolean> {
  return (cachedTmuxAvailable ??= await runTmux(['-V']))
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
  locationUri: string
  command: string[]
  tmuxSession: string | null
  cwd: string
}

/** 构造 PTY 环境变量：在 macOS launchd / 非交互 SSH 缺失 UTF-8 locale 时兜底补上 en_US.UTF-8。 */
export function buildPtyEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  }
  const locale = baseEnv.LC_ALL || baseEnv.LC_CTYPE || baseEnv.LANG || ''
  if (!/utf-?8/i.test(locale)) {
    env.LANG = 'en_US.UTF-8'
    env.LC_CTYPE = 'en_US.UTF-8'
  }
  return env
}

/** 构造专职化的 agy CLI TUI 启动命令（本机与远程 ssh:// 同构）。 */
export function buildAgyTerminalCommand(spec: AgyTerminalLaunchSpec): AgyTerminalLaunch {
  const existing = getAgySession(spec.sessionId)
  const resolved = resolveCwdUri(spec.cwd || existing?.cwd || existing?.locationUri)
  const agyCmd: string[] = [AGY_BIN]
  if (!spec.isNew && existing?.disk && existing.disk.stepCount > 0) agyCmd.push('--conversation', spec.sessionId)
  if (spec.model?.trim()) agyCmd.push('--model', spec.model.trim())
  if (spec.mode?.trim()) agyCmd.push('--mode', spec.mode.trim())
  if (spec.effort?.trim()) agyCmd.push('--effort', spec.effort.trim())
  if (spec.initialPrompt?.trim()) agyCmd.push('-i', spec.initialPrompt.trim())

  const quotedAgy = agyCmd.map(shellQuote).join(' ')
  const quotedCwd = shellQuote(resolved.cwd)
  const tmuxSession = tmuxSessionNameOf(spec.sessionId)
  const paneTarget = existing?.telemetry.tmuxPane?.trim()
  const quotedTmux = shellQuote(tmuxSession)
  const tmuxOpts = (target: string) =>
    `tmux -u set-option -t ${target} mouse on; tmux -u set-option -t ${target} set-clipboard on; tmux -u set-option -t ${target} allow-passthrough on 2>/dev/null`
  const fallbackNew = `tmux -u has-session -t ${quotedTmux} 2>/dev/null || tmux -u new-session -d -s ${quotedTmux} -c ${quotedCwd} -- ${quotedAgy}; ${tmuxOpts(quotedTmux)}; exec tmux -u attach-session -t ${quotedTmux}`
  const attachBranch = paneTarget
    ? `S=$(tmux list-panes -a -F '#{pane_id}|#{session_name}' 2>/dev/null | awk -F'|' -v p=${shellQuote(paneTarget)} '$1==p{print $2; exit}'); if [ -n "$S" ]; then ${tmuxOpts('"$S"')}; exec tmux -u attach-session -t "$S"; fi; `
    : ''
  const script = `if command -v tmux >/dev/null 2>&1; then ${attachBranch}${fallbackNew}; else cd ${quotedCwd} && exec ${quotedAgy}; fi`

  return {
    kind: resolved.kind,
    device: resolved.device,
    locationUri: resolved.locationUri,
    command: ['sh', '-lc', script],
    tmuxSession,
    cwd: resolved.cwd,
  }
}

/** 关闭指定会话对应的受管 tmux 会话（`agy-<shortId>`），支持本机与远程 `ssh://`。 */
export async function killManagedTmuxSession(
  sessionId: string,
  _tmuxPane?: string | null,
  locationUri?: string | null,
): Promise<boolean> {
  return runTmux(['kill-session', '-t', tmuxSessionNameOf(sessionId)], locationUri || `file://${homedir()}`)
}

setSessionExitHook(({ sessionId, wasManagedWeb, locationUri }) => {
  if (wasManagedWeb) void killManagedTmuxSession(sessionId, null, locationUri)
})

// ---------------------------------------------------------------------------
// RFC 6455 WebSocket 编解码器
// ---------------------------------------------------------------------------

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  const header =
    len < 126
      ? Buffer.from([0x80 | opcode, len])
      : len < 65536
        ? (() => { const b = Buffer.allocUnsafe(4); b[0] = 0x80 | opcode; b[1] = 126; b.writeUInt16BE(len, 2); return b })()
        : (() => { const b = Buffer.allocUnsafe(10); b[0] = 0x80 | opcode; b[1] = 127; b.writeBigUInt64BE(BigInt(len), 2); return b })()
  return Buffer.concat([header, payload])
}

export const encodeWsText = (text: string): Buffer => encodeWsFrame(0x01, Buffer.from(text, 'utf8'))
export const encodeWsBinary = (data: Buffer): Buffer => encodeWsFrame(0x02, data)

export interface DecodedWsFrame { opcode: number; payload: Buffer }

export function decodeWsFrames(buffer: Buffer): { frames: DecodedWsFrame[]; remainder: Buffer } {
  const frames: DecodedWsFrame[] = []
  let offset = 0
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f
    const masked = (buffer[offset + 1] & 0x80) !== 0
    let payloadLen = buffer[offset + 1] & 0x7f
    let headerLen = 2
    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break
      payloadLen = buffer.readUInt16BE(offset + 2)
      headerLen = 4
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break
      const bigLen = buffer.readBigUInt64BE(offset + 2)
      if (bigLen > BigInt(16 * 1024 * 1024)) return { frames, remainder: Buffer.alloc(0) }
      payloadLen = Number(bigLen)
      headerLen = 10
    }
    const maskLen = masked ? 4 : 0
    const total = headerLen + maskLen + payloadLen
    if (offset + total > buffer.length) break
    const payload = Buffer.from(buffer.subarray(offset + headerLen + maskLen, offset + total))
    if (masked) {
      const mask = buffer.subarray(offset + headerLen, offset + headerLen + 4)
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3]
    }
    frames.push({ opcode, payload })
    offset += total
  }
  return { frames, remainder: buffer.subarray(offset) }
}

const clampDim = (v: number, fb: number) => (Number.isFinite(v) ? Math.max(2, Math.min(500, Math.floor(v))) : fb)

function acceptWebSocket(socket: Duplex, secKey: string) {
  const acceptKey = createHash('sha1').update(secKey + WS_GUID).digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey}\r\n\r\n`)
  const send = (frame: Buffer) => {
    if (!socket.destroyed && socket.writable) try { socket.write(frame) } catch { /* ignore */ }
  }
  return {
    send,
    sendText: (obj: unknown) => send(encodeWsText(JSON.stringify(obj))),
    sendBinary: (data: Buffer) => send(encodeWsBinary(data)),
    close: () => {
      if (socket.destroyed) return
      try { socket.end(encodeWsFrame(0x08, Buffer.alloc(0))) } catch { socket.destroy() }
    },
  }
}

export function handleTerminalUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/terminal$/)
  const secKey = req.headers['sec-websocket-key']
  if (!match || typeof secKey !== 'string' || !secKey) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }

  const sessionId = decodeURIComponent(match[1])
  const cols = clampDim(Number(url.searchParams.get('cols') ?? '100'), 100)
  const rows = clampDim(Number(url.searchParams.get('rows') ?? '30'), 30)
  const q = (k: string) => url.searchParams.get(k)

  let launch: AgyTerminalLaunch
  try {
    launch = buildAgyTerminalCommand({
      sessionId,
      isNew: q('new') === '1',
      cwd: q('cwd') ?? '',
      cols,
      rows,
      model: q('model'),
      mode: q('mode'),
      effort: q('effort'),
      initialPrompt: q('prompt'),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    socket.write(`HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${msg}`)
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
    firstMessage: q('prompt') ?? existing?.firstMessage ?? null,
    model: q('model'),
    mode: q('mode'),
    effort: q('effort'),
    startedAt: existing?.telemetry.startedAt ?? Date.now(),
    updatedAt: Date.now(),
    pid: process.pid,
    status: 'idle',
  })
  retainLocalSessionPty(sessionId)
  ws.sendText({ type: 'meta', sessionId, tmuxSession: launch.tmuxSession, cwd: launch.locationUri })

  let clientDetached = false
  let ptyReleased = false
  const releasePty = () => {
    if (ptyReleased) return
    ptyReleased = true
    releaseLocalSessionPty(sessionId)
  }
  let ptyHandle: { write: (d: Buffer | string) => void; resize: (c: number, r: number) => void; close: () => void } | null = null
  let incomingBuf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)

  const processIncoming = (chunk: Buffer) => {
    incomingBuf = incomingBuf.length > 0 ? Buffer.concat([incomingBuf, chunk]) : chunk
    const { frames, remainder } = decodeWsFrames(incomingBuf)
    incomingBuf = remainder
    for (const frame of frames) {
      if (frame.opcode === 0x08) {
        clientDetached = true
        releasePty()
        ptyHandle?.close()
        ws.close()
        return
      }
      if (frame.opcode === 0x09) {
        ws.send(encodeWsFrame(0x0a, frame.payload))
        continue
      }
      if (frame.opcode === 0x01 || frame.opcode === 0x02) {
        try {
          const msg = JSON.parse(frame.payload.toString('utf8')) as { type?: string; data?: string; cols?: number; rows?: number }
          if (msg.type === 'input' && typeof msg.data === 'string' && msg.data.length <= 65536) {
            ptyHandle?.write(msg.data)
          } else if (msg.type === 'resize') {
            ptyHandle?.resize(clampDim(Number(msg.cols ?? cols), cols), clampDim(Number(msg.rows ?? rows), rows))
          }
        } catch { /* ignore */ }
      }
    }
  }

  const cleanup = () => {
    clientDetached = true
    releasePty()
    ptyHandle?.close()
  }
  socket.on('data', processIncoming)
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
        env: buildPtyEnv(),
      },
      (ev) => {
        if (ev.kind === 'data' && ev.data) return ws.sendBinary(ev.data)
        if (ev.kind === 'exit') {
          releasePty()
          if (!clientDetached) {
            void killManagedTmuxSession(sessionId, null, launch.locationUri)
            void removeHeartbeatFile(sessionId, launch.locationUri)
            removeLocalSession(sessionId)
          } else {
            endDetachedLocalSession(sessionId)
          }
          ws.sendText({ type: 'closed', message: `Antigravity TUI 会话已结束 (exit code ${ev.exitCode ?? 0})` })
          ws.close()
        } else if (ev.kind === 'error') {
          releasePty()
          ws.sendText({ type: 'error', message: ev.error ?? 'PTY 异常' })
          removeLocalSession(sessionId)
          ws.close()
        }
      },
    )
    .then((handle) => {
      if (clientDetached || socket.destroyed) {
        releasePty()
        return handle.close()
      }
      ptyHandle = handle
      if (incomingBuf.length > 0) processIncoming(Buffer.alloc(0))
    })
    .catch((err) => {
      releasePty()
      const msg = err instanceof Error ? err.message : String(err)
      ws.sendText({
        type: 'error',
        message: `启动 ${launch.kind === 'ssh' ? `远程设备 ${launch.device} 上的 ` : ''}Antigravity TUI 失败：${msg}`,
      })
      removeLocalSession(sessionId)
      ws.close()
    })
}
