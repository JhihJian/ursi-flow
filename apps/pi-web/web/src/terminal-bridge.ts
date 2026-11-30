import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal, type ITheme } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { copyText } from '@ursi/clipboard'

/**
 * 复用低饱和印刷灰阶调色板与 xterm.js 终端桥接：
 * - 支持亮/暗双主题无缝切换
 * - 支持选中即复制与 Ctrl/Cmd+C 智能复制
 * - 支持 ResizeObserver + 防抖动态同步 PTY 列行
 * - 支持通过 sendInput() 向 Pi TUI 一键下发斜杠命令（如 /compact、/model、Esc）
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

export function piTerminalBackground(light: boolean): string {
  return light ? '#ffffff' : '#1a1a1a'
}

export interface PiTerminalBridgeOptions {
  host: HTMLElement
  wsUrl: (cols: number, rows: number) => string
  light: boolean
  onState: (state: 'connecting' | 'live' | 'ended' | 'error', message?: string) => void
  onCopyResult?: (ok: boolean) => void
  onMeta?: (meta: { sessionId: string; tmuxSession: string | null; cwd: string }) => void
}

export interface PiTerminalBridge {
  searchAddon: SearchAddon
  setTheme: (light: boolean) => void
  focus: () => void
  sendInput: (data: string) => void
  getSelection: () => string
  hasSelection: () => boolean
  dispose: () => void
}

const CHUNK_SIZE = 8192
const RESIZE_DEBOUNCE_MS = 100

export function openPiTerminalBridge(options: PiTerminalBridgeOptions): PiTerminalBridge {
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
    fontFamily: computedFont,
    fontSize: 13,
    fontWeight: '400',
    fontWeightBold: '700',
    lineHeight: 1.4,
    minimumContrastRatio: options.light ? 4.5 : 3,
    scrollback: 5000,
    scrollOnUserInput: true,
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

  let webglAddon: WebglAddon | null = null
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
        })
        terminal.loadAddon(webglAddon)
      }
    }
  } catch {
    webglAddon = null
  }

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

  const forwardSize = (cols: number, rows: number) => {
    if (cols === forwardedCols && rows === forwardedRows) return
    forwardedCols = cols
    forwardedRows = rows
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'resize', cols, rows }))
    }
  }

  const syncSize = () => {
    if (host.clientWidth === 0 || host.clientHeight === 0) return
    try {
      fitAddon.fit()
    } catch {
      return
    }
    forwardSize(Math.max(40, terminal.cols || 100), Math.max(12, terminal.rows || 30))
  }

  const observer = new ResizeObserver(() => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(syncSize, RESIZE_DEBOUNCE_MS)
  })
  observer.observe(host)

  const decoder = new TextDecoder()
  let closedNotified = false

  socket.onopen = () => {
    options.onState('live')
    syncSize()
  }

  socket.onmessage = (event) => {
    if (typeof event.data === 'string') {
      try {
        const msg = JSON.parse(event.data) as {
          type?: string
          message?: string
          sessionId?: string
          tmuxSession?: string | null
          cwd?: string
        }
        if (msg.type === 'meta' && msg.sessionId) {
          options.onMeta?.({
            sessionId: msg.sessionId,
            tmuxSession: msg.tmuxSession ?? null,
            cwd: msg.cwd ?? '',
          })
        } else if (msg.type === 'closed') {
          closedNotified = true
          options.onState('ended', msg.message)
        } else if (msg.type === 'error') {
          closedNotified = true
          options.onState('error', msg.message)
        }
      } catch {
        // ignore
      }
      return
    }
    if (event.data instanceof ArrayBuffer) {
      const text = decoder.decode(new Uint8Array(event.data), { stream: true })
      if (text) terminal.write(text)
    }
  }

  socket.onerror = () => {
    if (!closedNotified) {
      closedNotified = true
      options.onState('error', 'Pi TUI WebSocket 连接失败')
    }
  }

  socket.onclose = () => {
    if (!closedNotified) {
      closedNotified = true
      options.onState('ended', 'Pi TUI 终端连接已断开')
    }
  }

  const dataDisposable = terminal.onData((data) => {
    sendInput(data)
  })

  return {
    searchAddon,
    setTheme(light: boolean) {
      terminal.options.theme = light ? LIGHT_THEME : DARK_THEME
      terminal.options.minimumContrastRatio = light ? 4.5 : 3
    },
    focus() {
      terminal.focus()
    },
    sendInput,
    getSelection: () => terminal.getSelection(),
    hasSelection: () => terminal.hasSelection(),
    dispose() {
      observer.disconnect()
      if (resizeTimer) clearTimeout(resizeTimer)
      dataDisposable.dispose()
      try {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close()
        }
      } catch {
        // ignore
      }
      try {
        webglAddon?.dispose()
      } catch {
        // ignore
      }
      terminal.dispose()
    },
  }
}
