import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import type http from 'node:http'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { homes } from '../config/registry.ts'
import { defaultHomeIfValid, HomeError } from '../shared/pi-home.ts'
import { localPathOf } from '../shared/locate.ts'
import {
  detachRuntime,
  getEntity,
  markWebOriginated,
  syncRuntime,
} from '../sessions/registry.ts'
import { detectPlugin } from './live-sessions.ts'
import { getResourceEngine, resolvePiCwdUri, shellQuote } from './remote.ts'

/**
 * 零外部依赖的 RFC 6455 WebSocket 升级与帧编解码 + 本机 PTY (python3 pty + tmux) 桥接。
 *
 * 参考 agy-web 的专职化 TUI 封装：
 * 1. 每个 sessionId 绑定确定性的本机 tmux 会话 `pi-<id前12位>`。
 * 2. 若该会话已在某个 tmux pane 中运行（通过心跳 `tmuxPane` 反查），直接 attach 到
 *    该进程所在的 tmux 会话；否则执行：
 *    `tmux new-session -A -s pi-<shortId> -c <cwd> -- env PI_CODING_AGENT_DIR=<home> pi ...`
 * 3. 通过内置 python3 `pty.openpty()` 提供真正的内核 PTY（支持 TIOCSWINSZ 动态
 *    resize 与 SIGWINCH），与前端 xterm.js 的 `{type:"input"}` / `{type:"resize"}`
 *    及二进制输出帧完全兼容。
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

function resolveLocalCwd(rawCwd?: string | null, fallbackCwd?: string | null): string {
  const candidate = rawCwd?.trim() || fallbackCwd?.trim() || process.cwd()
  const cwd = localPathOf(candidate, 'invalid_cwd')
  if (!existsSync(cwd)) {
    throw new HomeError(`工作目录不存在：${cwd}`, 409, 'cwd_missing', { cwd })
  }
  return cwd
}

/** 构造专职化的 pi CLI TUI 启动命令参数（支持本机与远程 ssh:// + tmux 持久化包装）。 */
export function buildPiTerminalCommand(spec: PiTerminalLaunchSpec): {
  kind: 'local' | 'ssh'
  device: string | null
  locationUri: string
  command: string[]
  tmuxSession: string | null
  cwd: string
  homePath: string
} {
  const existing = getEntity(spec.sessionId)
  const entityHome = existing?.origin.kind === 'home' ? existing.origin.homePath : null
  const homePath = resolveHomePath(spec.home, entityHome)
  const rawCwd = spec.cwd || existing?.cwd || ''

  if (rawCwd.startsWith('ssh://')) {
    const resolved = resolvePiCwdUri(rawCwd)
    const piCmd: string[] = [PI_BIN, '--session-id', spec.sessionId]
    if (spec.model?.trim()) {
      piCmd.push('--model', spec.model.trim())
    }
    if (spec.thinkingLevel?.trim()) {
      piCmd.push('--thinking', spec.thinkingLevel.trim())
    }
    if (spec.initialPrompt?.trim()) {
      piCmd.push('--', spec.initialPrompt.trim())
    }
    const tmuxSession = tmuxSessionNameOf(spec.sessionId)
    const quotedPi = piCmd.map(shellQuote).join(' ')
    const paneTarget = existing?.telemetry.tmuxPane?.trim()
    const remoteScript = paneTarget
      ? `if command -v tmux >/dev/null 2>&1; then S=$(tmux list-panes -a -F '#{pane_id}|#{session_name}' 2>/dev/null | awk -F'|' -v p=${shellQuote(paneTarget)} '$1==p{print $2; exit}'); if [ -n "$S" ]; then exec tmux attach-session -t "$S"; fi; exec tmux new-session -A -s ${shellQuote(tmuxSession)} -c ${shellQuote(resolved.cwd)} -- ${quotedPi}; else cd ${shellQuote(resolved.cwd)} && exec ${quotedPi}; fi`
      : `if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ${shellQuote(tmuxSession)} -c ${shellQuote(resolved.cwd)} -- ${quotedPi}; else cd ${shellQuote(resolved.cwd)} && exec ${quotedPi}; fi`
    return {
      kind: 'ssh',
      device: resolved.device,
      locationUri: resolved.locationUri,
      command: ['sh', '-lc', remoteScript],
      tmuxSession,
      cwd: resolved.cwd,
      homePath,
    }
  }

  const cwd = resolveLocalCwd(spec.cwd, existing?.cwd)
  const locationUri = resolvePiCwdUri(cwd).locationUri

  const piCmd: string[] = [PI_BIN]
  if (!spec.isNew && existing?.filePath && existsSync(existing.filePath)) {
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

  // 若该 pi home 未安装心跳扩展，则通过 -e 临时注入仓库内置心跳扩展以保证遥测可用
  if (!detectPlugin(homePath) && existsSync(REPO_EXTENSION_PATH)) {
    piCmd.push('-e', REPO_EXTENSION_PATH)
  }

  if (spec.initialPrompt?.trim()) {
    piCmd.push('--', spec.initialPrompt.trim())
  }

  if (!isTmuxAvailable()) {
    return {
      kind: 'local',
      device: null,
      locationUri,
      command: piCmd,
      tmuxSession: null,
      cwd,
      homePath,
    }
  }

  // 若该会话已经在某个 tmux pane 中运行，直接 attach
  const activePane = existing?.telemetry.tmuxPane ?? null
  const activePaneSession = resolveTmuxSessionByPane(activePane)
  if (activePaneSession) {
    return {
      kind: 'local',
      device: null,
      locationUri,
      command: ['tmux', 'attach-session', '-t', activePaneSession],
      tmuxSession: activePaneSession,
      cwd,
      homePath,
    }
  }

  const tmuxSession = tmuxSessionNameOf(spec.sessionId)
  return {
    kind: 'local',
    device: null,
    locationUri,
    command: [
      'tmux',
      'new-session',
      '-A',
      '-s',
      tmuxSession,
      '-c',
      cwd,
      '--',
      'env',
      `PI_CODING_AGENT_DIR=${homePath}`,
      ...piCmd,
    ],
    tmuxSession,
    cwd,
    homePath,
  }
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

const PYTHON_PTY_SCRIPT = `
import os, sys, pty, select, struct, fcntl, termios, json, signal

cols = int(sys.argv[1])
rows = int(sys.argv[2])
cwd = sys.argv[3]
cmd = sys.argv[4:]

master, slave = pty.openpty()

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except Exception:
        pass

set_winsize(master, rows, cols)

pid = os.fork()
if pid == 0:
    os.close(master)
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    os.dup2(slave, 0)
    os.dup2(slave, 1)
    os.dup2(slave, 2)
    if slave > 2:
        os.close(slave)
    try:
        os.chdir(cwd)
    except Exception:
        pass
    env = os.environ.copy()
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    os.execvpe(cmd[0], cmd, env)
    os._exit(1)

os.close(slave)
ctrl_fd = 3
ctrl_buf = b""

try:
    while True:
        fds = [0, master, ctrl_fd]
        rlist, _, _ = select.select(fds, [], [])
        if master in rlist:
            try:
                data = os.read(master, 16384)
            except OSError:
                break
            if not data:
                break
            os.write(1, data)
        if 0 in rlist:
            try:
                data = os.read(0, 16384)
            except OSError:
                data = b""
            if not data:
                break
            os.write(master, data)
        if ctrl_fd in rlist:
            try:
                chunk = os.read(ctrl_fd, 4096)
            except OSError:
                chunk = b""
            if chunk:
                ctrl_buf += chunk
                while b"\\n" in ctrl_buf:
                    line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                    try:
                        msg = json.loads(line.decode("utf-8"))
                        c = max(2, min(500, int(msg.get("cols", cols))))
                        r = max(2, min(500, int(msg.get("rows", rows))))
                        set_winsize(master, r, c)
                        os.kill(pid, signal.SIGWINCH)
                    except Exception:
                        pass
finally:
    try:
        os.close(master)
    except Exception:
        pass
    try:
        os.kill(pid, signal.SIGTERM)
    except Exception:
        pass
    _, status = os.waitpid(pid, 0)
    code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1
    sys.exit(code)
`.trim()

function clampDim(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(2, Math.min(500, Math.floor(value)))
}

const activePtys = new Set<{ child: ChildProcess; socket: Duplex }>()

export function disposeAllTerminals(): void {
  for (const item of [...activePtys]) {
    try {
      item.child.kill('SIGTERM')
    } catch {
      // ignore
    }
    try {
      if (!item.socket.destroyed) item.socket.destroy()
    } catch {
      // ignore
    }
  }
  activePtys.clear()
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
  const requestedHome = url.searchParams.get('home')
  const model = url.searchParams.get('model')
  const thinkingLevel = url.searchParams.get('thinkingLevel')
  const initialPrompt = url.searchParams.get('prompt')

  let launch: ReturnType<typeof buildPiTerminalCommand>
  try {
    launch = buildPiTerminalCommand({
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

  if (launch.kind === 'ssh') {
    const sendSafe = (frame: Buffer) => {
      if (!socket.destroyed && socket.writable) {
        try {
          socket.write(frame)
        } catch {
          // ignore
        }
      }
    }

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

    sendSafe(
      encodeWsText(
        JSON.stringify({
          type: 'meta',
          sessionId,
          tmuxSession: launch.tmuxSession,
          cwd: launch.locationUri,
          homePath: launch.homePath,
        }),
      ),
    )

    let clientDetached = false
    let ptyHandle: { write: (d: Buffer | string) => void; resize: (c: number, r: number) => void; close: () => void } | null = null
    let incomingBuf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)

    const processIncoming = (chunk: Buffer) => {
      incomingBuf = incomingBuf.length > 0 ? Buffer.concat([incomingBuf, chunk]) : chunk
      const { frames, remainder } = decodeWsFrames(incomingBuf)
      incomingBuf = remainder

      for (const frame of frames) {
        if (frame.opcode === 0x08) {
          clientDetached = true
          ptyHandle?.close()
          socket.end(encodeWsFrame(0x08, Buffer.alloc(0)))
          return
        }
        if (frame.opcode === 0x09) {
          sendSafe(encodeWsFrame(0x0a, frame.payload))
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
              const c = clampDim(Number(parsed.cols ?? cols), cols)
              const r = clampDim(Number(parsed.rows ?? rows), rows)
              ptyHandle?.resize(c, r)
            }
          } catch {
            // ignore
          }
        }
      }
    }

    socket.on('data', processIncoming)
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
            sendSafe(encodeWsBinary(ev.data))
          } else if (ev.kind === 'exit') {
            if (!clientDetached && launch.tmuxSession) {
              void getResourceEngine()
                .exec(launch.locationUri, [], 'tmux', ['kill-session', '-t', launch.tmuxSession], 4_000)
                .catch(() => {})
              detachRuntime(sessionId, tuiInstanceIdOf(sessionId))
            }
            sendSafe(
              encodeWsText(
                JSON.stringify({
                  type: 'closed',
                  message: `远程 Pi TUI 会话已结束 (exit code ${ev.exitCode ?? 0})`,
                }),
              ),
            )
            if (!socket.destroyed) {
              try {
                socket.end(encodeWsFrame(0x08, Buffer.alloc(0)))
              } catch {
                socket.destroy()
              }
            }
          } else if (ev.kind === 'error') {
            sendSafe(encodeWsText(JSON.stringify({ type: 'error', message: ev.error ?? 'PTY 异常' })))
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
        sendSafe(encodeWsText(JSON.stringify({ type: 'error', message: `启动远程 PTY 失败: ${msg}` })))
        socket.end(encodeWsFrame(0x08, Buffer.alloc(0)))
      })
    return
  }

  let ptyChild: ChildProcess | null = null
  try {
    ptyChild = spawn(
      'python3',
      ['-c', PYTHON_PTY_SCRIPT, String(cols), String(rows), launch.cwd, ...launch.command],
      {
        cwd: launch.cwd,
        env: { ...process.env, PI_CODING_AGENT_DIR: launch.homePath },
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      },
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    socket.write(encodeWsText(JSON.stringify({ type: 'error', message: `启动 PTY 失败: ${msg}` })))
    socket.end(encodeWsFrame(0x08, Buffer.alloc(0)))
    return
  }

  const entry = { child: ptyChild, socket }
  activePtys.add(entry)
  const ctrlStream = ptyChild.stdio[3] as NodeJS.WritableStream | null

  // 登记本地活跃会话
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
    cwd: launch.cwd,
    title: existing?.title ?? null,
    firstMessage: initialPrompt ?? existing?.firstMessage ?? null,
    toState: 'ready',
    ...(model ? { model: { provider: '', modelId: model, thinkingLevel: thinkingLevel ?? '' } } : {}),
  })

  const sendSafe = (frame: Buffer) => {
    if (!socket.destroyed && socket.writable) {
      try {
        socket.write(frame)
      } catch {
        // ignore
      }
    }
  }

  sendSafe(
    encodeWsText(
      JSON.stringify({
        type: 'meta',
        sessionId,
        tmuxSession: launch.tmuxSession,
        cwd: launch.cwd,
        homePath: launch.homePath,
      }),
    ),
  )

  ptyChild.stdout?.on('data', (chunk: Buffer) => {
    sendSafe(encodeWsBinary(chunk))
  })

  ptyChild.stderr?.on('data', (chunk: Buffer) => {
    sendSafe(encodeWsBinary(chunk))
  })

  let clientDetached = false

  ptyChild.on('close', (code) => {
    activePtys.delete(entry)
    if (!clientDetached) {
      // 用户在 TUI / tmux 内部退出 pi 进程：自动停止受管 tmux 窗口并移除活跃会话
      killManagedTmuxSession(sessionId)
      removeHeartbeatFile(launch.homePath, sessionId)
      detachRuntime(sessionId, tuiInstanceIdOf(sessionId))
    }
    sendSafe(
      encodeWsText(
        JSON.stringify({
          type: 'closed',
          message: `Pi TUI 会话已结束 (exit code ${code ?? 0})`,
        }),
      ),
    )
    if (!socket.destroyed) {
      try {
        socket.end(encodeWsFrame(0x08, Buffer.alloc(0)))
      } catch {
        socket.destroy()
      }
    }
  })

  let incomingBuf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)

  const processIncoming = (chunk: Buffer) => {
    incomingBuf = incomingBuf.length > 0 ? Buffer.concat([incomingBuf, chunk]) : chunk
    const { frames, remainder } = decodeWsFrames(incomingBuf)
    incomingBuf = remainder

    for (const frame of frames) {
      if (frame.opcode === 0x08) {
        clientDetached = true
        try {
          ptyChild?.kill('SIGTERM')
        } catch {
          // ignore
        }
        socket.end(encodeWsFrame(0x08, Buffer.alloc(0)))
        return
      }
      if (frame.opcode === 0x09) {
        sendSafe(encodeWsFrame(0x0a, frame.payload))
        continue
      }
      if (frame.opcode === 0x01 || frame.opcode === 0x02) {
        const text = frame.payload.toString('utf8')
        try {
          const parsed = JSON.parse(text) as {
            type?: string
            data?: string
            cols?: number
            rows?: number
          }
          if (parsed.type === 'input' && typeof parsed.data === 'string') {
            if (parsed.data.length <= 65536) {
              ptyChild?.stdin?.write(parsed.data)
            }
          } else if (parsed.type === 'resize') {
            const c = clampDim(Number(parsed.cols ?? cols), cols)
            const r = clampDim(Number(parsed.rows ?? rows), rows)
            ctrlStream?.write(`${JSON.stringify({ cols: c, rows: r })}\n`)
          }
        } catch {
          // ignore malformed control frame
        }
      }
    }
  }

  if (incomingBuf.length > 0) {
    processIncoming(Buffer.alloc(0))
  }

  socket.on('data', processIncoming)

  const cleanup = () => {
    clientDetached = true
    activePtys.delete(entry)
    try {
      ptyChild?.kill('SIGTERM')
    } catch {
      // ignore
    }
  }
  socket.on('close', cleanup)
  socket.on('error', cleanup)
}
