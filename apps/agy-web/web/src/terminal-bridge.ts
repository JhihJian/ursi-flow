import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal, type ITheme } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { copyText } from '@ursi/clipboard'

/**
 * 复用 tmux-web 的低饱和印刷灰阶调色板与 xterm.js 终端桥接：
 * - 支持亮/暗双主题无缝切换
 * - 支持选中即复制与 Ctrl/Cmd+C 智能复制
 * - 支持 ResizeObserver + 防抖动态同步 PTY 列行
 * - 支持通过 sendInput() 向 TUI 一键下发斜杠命令（如 /plan、/compact、Esc）
 */

const DARK_THEME: ITheme = {
  background: '#1a1a1a',
  foreground: '#e5e5e5',
  cursor: '#e5e5e5',
  cursorAccent: '#1a1a1a',
  selectionBackground: '#2b3c4d',
  selectionForeground: '#f5f5f5',
  black: '#333333',
  red: '#b06060',
  green: '#7f9a6b',
  yellow: '#c2a25e',
  blue: '#7d97b5',
  magenta: '#a8839c',
  cyan: '#7aa5a2',
  white: '#c8c8c8',
  brightBlack: '#6b6b6b',
  brightRed: '#cc8484',
  brightGreen: '#9cb989',
  brightYellow: '#d8bc7e',
  brightBlue: '#9db4cc',
  brightMagenta: '#c2a2b7',
  brightCyan: '#9cc0bd',
  brightWhite: '#eeeeee',
}

const LIGHT_THEME: ITheme = {
  background: '#ffffff',
  foreground: '#1a1a1a',
  cursor: '#1a1a1a',
  cursorAccent: '#ffffff',
  selectionBackground: '#b9cade',
  selectionForeground: '#1a1a1a',
  black: '#2e2e2e',
  red: '#9c3a34',
  green: '#4a6b3f',
  yellow: '#7d6320',
  blue: '#3c5a7d',
  magenta: '#7a4a66',
  cyan: '#2f6260',
  white: '#b4b4b4',
  brightBlack: '#6b6b6b',
  brightRed: '#822d28',
  brightGreen: '#3a5530',
  brightYellow: '#664f18',
  brightBlue: '#334c69',
  brightMagenta: '#653c54',
  brightCyan: '#274f4e',
  brightWhite: '#8c8c8c',
}

export function agyTerminalBackground(light: boolean): string {
  return light ? '#ffffff' : '#1a1a1a'
}

export type AgyTerminalRenderer = 'webgl' | 'dom'

export interface AgyTerminalBridgeOptions {
  host: HTMLElement
  wsUrl: (cols: number, rows: number) => string
  light: boolean
  onState: (state: 'connecting' | 'live' | 'ended' | 'error', message?: string) => void
  onCopyResult?: (ok: boolean) => void
  onMeta?: (meta: { sessionId: string; tmuxSession: string | null; cwd: string }) => void
  onRendererChange?: (renderer: AgyTerminalRenderer) => void
}

export interface AgyTerminalBridge {
  searchAddon: SearchAddon
  setTheme: (light: boolean) => void
  focus: () => void
  sendInput: (data: string) => void
  getSelection: () => string
  hasSelection: () => boolean
  getRenderer: () => AgyTerminalRenderer
  dispose: () => void
}

const CHUNK_SIZE = 8192
const RESIZE_DEBOUNCE_MS = 100
const SYNC_UPDATE_TIMEOUT_MS = 64
const MAX_PENDING_BYTES = 256 * 1024
// DEC Mode 2026: ESC [ ? 2026 h / l（同步更新起止标记）
const SYNC_PREFIX = [0x1b, 0x5b, 0x3f, 0x32, 0x30, 0x32, 0x36] as const

export interface TerminalWriteBatcherOptions {
  write: (data: Uint8Array) => void
  syncTimeoutMs?: number
  maxPendingBytes?: number
  scheduleFrame?: (cb: () => void) => number
  cancelFrame?: (id: number) => void
}

export interface TerminalWriteBatcher {
  push: (chunk: Uint8Array) => void
  flush: () => void
  dispose: () => void
}

/**
 * 合并同一渲染帧内的 PTY 输出块，并感知 DEC Mode 2026 同步更新区间（\x1b[?2026h ... \x1b[?2026l），
 * 避免「擦除/清行」与「重绘」被拆成多次 terminal.write() 引发高频闪烁。
 */
export function createTerminalWriteBatcher(options: TerminalWriteBatcherOptions): TerminalWriteBatcher {
  const syncTimeoutMs = options.syncTimeoutMs ?? SYNC_UPDATE_TIMEOUT_MS
  const maxPendingBytes = options.maxPendingBytes ?? MAX_PENDING_BYTES
  const scheduleFrame =
    options.scheduleFrame ??
    (typeof requestAnimationFrame === 'function'
      ? (cb: () => void) => requestAnimationFrame(cb)
      : (cb: () => void) => Number(setTimeout(cb, 16)))
  const cancelFrame =
    options.cancelFrame ??
    (typeof cancelAnimationFrame === 'function'
      ? (id: number) => cancelAnimationFrame(id)
      : (id: number) => clearTimeout(id))

  let pendingChunks: Uint8Array[] = []
  let pendingBytes = 0
  let frameId: number | null = null
  let syncTimer: ReturnType<typeof setTimeout> | null = null
  let inSyncUpdate = false
  let syncMatchIndex = 0
  let disposed = false

  const clearScheduled = () => {
    if (frameId !== null) {
      cancelFrame(frameId)
      frameId = null
    }
    if (syncTimer !== null) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
  }

  const flush = () => {
    if (disposed) return
    clearScheduled()
    inSyncUpdate = false
    if (pendingChunks.length === 0) return
    const payload =
      pendingChunks.length === 1
        ? pendingChunks[0]
        : (() => {
            const merged = new Uint8Array(pendingBytes)
            let offset = 0
            for (const c of pendingChunks) {
              merged.set(c, offset)
              offset += c.byteLength
            }
            return merged
          })()
    pendingChunks = []
    pendingBytes = 0
    options.write(payload)
  }

  const scanSyncSequence = (chunk: Uint8Array) => {
    for (let i = 0; i < chunk.byteLength; i += 1) {
      const b = chunk[i]
      if (syncMatchIndex === SYNC_PREFIX.length) {
        if (b === 0x68) {
          inSyncUpdate = true
        } else if (b === 0x6c) {
          inSyncUpdate = false
        }
        syncMatchIndex = b === 0x1b ? 1 : 0
      } else if (b === SYNC_PREFIX[syncMatchIndex]) {
        syncMatchIndex += 1
      } else {
        syncMatchIndex = b === 0x1b ? 1 : 0
      }
    }
  }

  const push = (chunk: Uint8Array) => {
    if (disposed || chunk.byteLength === 0) return
    pendingChunks.push(chunk)
    pendingBytes += chunk.byteLength
    scanSyncSequence(chunk)

    if (pendingBytes >= maxPendingBytes) {
      flush()
      return
    }

    if (inSyncUpdate) {
      if (frameId !== null) {
        cancelFrame(frameId)
        frameId = null
      }
      if (syncTimer === null) {
        syncTimer = setTimeout(flush, syncTimeoutMs)
      }
      return
    }

    if (syncTimer !== null) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
    if (frameId === null) {
      frameId = scheduleFrame(flush)
    }
  }

  const dispose = () => {
    disposed = true
    clearScheduled()
    pendingChunks = []
    pendingBytes = 0
  }

  return { push, flush, dispose }
}

export function openAgyTerminalBridge(options: AgyTerminalBridgeOptions): AgyTerminalBridge {
  const { host } = options
  const computedFont =
    host.ownerDocument.defaultView?.getComputedStyle(host).fontFamily.trim() ||
    '"SF Mono", "Menlo", "Monaco", "DejaVu Sans Mono", "Liberation Mono", monospace'

  const terminal = new Terminal({
    allowProposedApi: true,
    convertEol: false,
    cursorBlink: true,
    cursorStyle: 'block',
    cursorInactiveStyle: 'outline',
    drawBoldTextInBrightColors: true,
    fastScrollSensitivity: 5,
    fontFamily: computedFont,
    fontSize: 13,
    fontWeight: '400',
    fontWeightBold: '700',
    lineHeight: 1.4,
    minimumContrastRatio: options.light ? 4.5 : 3,
    scrollback: 5000,
    scrollOnUserInput: true,
    scrollSensitivity: 1.15,
    theme: options.light ? LIGHT_THEME : DARK_THEME,
  })

  const fitAddon = new FitAddon()
  const searchAddon = new SearchAddon()
  const unicodeAddon = new Unicode11Addon()

  terminal.open(host)
  terminal.loadAddon(fitAddon)
  terminal.loadAddon(searchAddon)
  terminal.loadAddon(unicodeAddon)
  terminal.unicode.activeVersion = '11'

  // WebGL2 可选加速（软件渲染或上下文丢失时平滑留在 DOM）
  let webglAddon: WebglAddon | null = null
  let activeRenderer: AgyTerminalRenderer = 'dom'
  const updateRenderer = (next: AgyTerminalRenderer) => {
    activeRenderer = next
    options.onRendererChange?.(next)
  }
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (gl) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info')
      const rendererName = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '') : ''
      gl.getExtension('WEBGL_lose_context')?.loseContext()
      if (dbg && !/swiftshader|llvmpipe|softpipe|software/i.test(rendererName)) {
        webglAddon = new WebglAddon()
        webglAddon.onContextLoss(() => {
          try {
            webglAddon?.dispose()
          } catch {
            // ignore
          }
          webglAddon = null
          updateRenderer('dom')
        })
        terminal.loadAddon(webglAddon)
        activeRenderer = 'webgl'
      }
    }
  } catch {
    webglAddon = null
    activeRenderer = 'dom'
  }
  options.onRendererChange?.(activeRenderer)

  // 选中即复制 + Ctrl/Cmd+C 智能复制
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true
    const isCopy = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'c'
    if (!isCopy || !terminal.hasSelection()) return true
    const text = terminal.getSelection()
    if (!text) return true
    void copyText(text)
      .then(() => options.onCopyResult?.(true))
      .catch(() => options.onCopyResult?.(false))
    return false
  })

  terminal.onSelectionChange(() => {
    const text = terminal.getSelection()
    if (!text) return
    void copyText(text)
      .then(() => options.onCopyResult?.(true))
      .catch(() => options.onCopyResult?.(false))
  })

  try {
    fitAddon.fit()
  } catch {
    // ignore
  }

  const initialCols = Math.max(40, terminal.cols || 100)
  const initialRows = Math.max(12, terminal.rows || 30)

  options.onState('connecting')
  const socket = new WebSocket(options.wsUrl(initialCols, initialRows))
  socket.binaryType = 'arraybuffer'

  let forwardedCols = initialCols
  let forwardedRows = initialRows
  let resizeTimer: ReturnType<typeof setTimeout> | null = null

  const sendInput = (data: string) => {
    if (socket.readyState !== WebSocket.OPEN) return
    for (let offset = 0; offset < data.length; offset += CHUNK_SIZE) {
      socket.send(
        JSON.stringify({
          type: 'input',
          data: data.slice(offset, offset + CHUNK_SIZE),
        }),
      )
    }
  }

  const syncPtySize = () => {
    try {
      fitAddon.fit()
    } catch {
      return
    }
    const cols = terminal.cols
    const rows = terminal.rows
    if (cols < 2 || rows < 2) return
    if (cols === forwardedCols && rows === forwardedRows) return
    if (socket.readyState !== WebSocket.OPEN) return
    forwardedCols = cols
    forwardedRows = rows
    socket.send(JSON.stringify({ type: 'resize', cols, rows }))
  }

  socket.onopen = () => {
    options.onState('live')
    syncPtySize()
  }

  terminal.onData((data) => {
    sendInput(data)
  })

  const writeBatcher = createTerminalWriteBatcher({
    write: (data) => terminal.write(data),
  })

  socket.onmessage = (event) => {
    if (typeof event.data === 'string') {
      try {
        const frame = JSON.parse(event.data) as {
          type?: string
          message?: string
          sessionId?: string
          tmuxSession?: string | null
          cwd?: string
        }
        if (frame.type === 'meta' && frame.sessionId) {
          options.onMeta?.({
            sessionId: frame.sessionId,
            tmuxSession: frame.tmuxSession ?? null,
            cwd: frame.cwd ?? '',
          })
          return
        }
        if (frame.type === 'error' || frame.type === 'closed') {
          writeBatcher.flush()
          const color = frame.type === 'error' ? 31 : 33
          terminal.writeln('')
          terminal.writeln(`\x1b[${color}m${frame.message ?? ''}\x1b[0m`)
          options.onState(frame.type === 'closed' ? 'ended' : 'error', frame.message)
        }
      } catch {
        // ignore
      }
      return
    }
    writeBatcher.push(new Uint8Array(event.data as ArrayBuffer))
  }

  socket.onerror = () => {
    options.onState('error', 'WebSocket 连接失败')
  }

  const resizeObserver = new ResizeObserver(() => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(syncPtySize, RESIZE_DEBOUNCE_MS)
  })
  resizeObserver.observe(host)

  return {
    searchAddon,
    setTheme(light: boolean) {
      terminal.options.theme = light ? LIGHT_THEME : DARK_THEME
      terminal.options.minimumContrastRatio = light ? 4.5 : 3
      if (terminal.rows > 0) terminal.refresh(0, terminal.rows - 1)
    },
    focus() {
      terminal.focus()
    },
    sendInput,
    getSelection() {
      return terminal.getSelection()
    },
    hasSelection() {
      return terminal.hasSelection()
    },
    getRenderer() {
      return activeRenderer
    },
    dispose() {
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeObserver.disconnect()
      writeBatcher.dispose()
      socket.onopen = null
      socket.onmessage = null
      socket.close()
      try {
        webglAddon?.dispose()
      } catch {
        // ignore
      }
      terminal.dispose()
    },
  }
}
