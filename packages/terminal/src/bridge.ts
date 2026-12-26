import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal, type ITheme } from '@xterm/xterm'
import { copyText } from '@ursi/clipboard'
import {
  inputFrames,
  normalizeSize,
  parseEventFrame,
  resizeFrame,
  type EventFrame,
  type TerminalSize,
} from '@ursi/terminal-channel'
import {
  createTerminalWriteBatcher,
  createWriteBatcher,
  type TerminalWriteBatcher,
  type TerminalWriteBatcherOptions,
  type WriteBatcher,
  type WriteBatcherOptions,
} from './batcher'
import { createTerminalLinkProvider, type ParsedPathLink } from './links'
import { sameTerminalTheme, terminalMinimumContrastRatio, terminalTheme } from './theme'

export {
  createTerminalWriteBatcher,
  createWriteBatcher,
  type TerminalWriteBatcher,
  type TerminalWriteBatcherOptions,
  type WriteBatcher,
  type WriteBatcherOptions,
}

export const TERMINAL_SCROLLBACK_ROWS = 5000
export const TERMINAL_FONT_FALLBACK =
  '"SF Mono", "Menlo", "Monaco", "DejaVu Sans Mono", "Liberation Mono", monospace'

const FALLBACK_SIZE: TerminalSize = { cols: 80, rows: 24 }
const DEFAULT_FONT_SIZE = 13
const TERMINAL_LINE_HEIGHT = 1.4
const MAX_BUFFERED = 65_536
const RESIZE_DEBOUNCE_MS = 80
const CONTEXT_LOSS_RETRY_LIMIT = 3
const CONTEXT_LOSS_RETRY_WINDOW_MS = 60_000
const SOFTWARE_RENDERER_PATTERN =
  /\b(swiftshader|llvmpipe|softpipe|software rasterizer|software adapter|basic render|virgl|svga3d)\b/i

export type TerminalBridgeState = 'connecting' | 'live' | 'ended' | 'error'
export type TerminalBridgeEvent = EventFrame

export interface TerminalBridgeOptions {
  host: HTMLElement
  connect: (size: TerminalSize) => WebSocket
  light: boolean
  fontSize?: number
  /** 是否允许向服务端转发 resize 帧。移动端 mirror 模式可置为 false 防止压毁桌面端 tmux。 */
  resizeEnabled?: boolean
  /** 选中即复制。移动端默认关闭，避免滑动或长按误触发。 */
  autoCopySelection?: boolean
  /** 强制指定是否启用 WebGL；缺省时在触控移动设备上自动降级为 DOM 渲染器。 */
  preferWebgl?: boolean
  onSettled?: (size: TerminalSize) => void
  onState?: (state: TerminalBridgeState, message?: string) => void
  onEvent?: (event: TerminalBridgeEvent) => void
  onCopyResult?: (error: string) => void
  onCwd?: (cwd: string) => void
  onTitleChange?: (title: string) => void
  onOpenPath?: (link: ParsedPathLink) => void
  onRendererChange?: (renderer: 'webgl' | 'dom') => void
  onHoverLink?: (hint: string | null) => void
}

export interface TerminalBridge {
  searchAddon: SearchAddon
  setTheme: (light: boolean) => void
  setFontSize: (fontSize: number) => void
  setResizeEnabled: (enabled: boolean) => void
  syncSizeNow: () => void
  focus: () => void
  sendInput: (data: string) => void
  getSelection: () => string
  hasSelection: () => boolean
  getRenderer: () => 'webgl' | 'dom'
  refresh: () => void
  dispose: () => void
}

export function isTouchEnvironment(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(pointer: coarse)').matches
}

export function isCopyShortcut(event: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}): boolean {
  const primary = event.ctrlKey !== event.metaKey
  return primary && !event.altKey && !event.shiftKey && (event.key === 'c' || event.key === 'C')
}

export function parseOsc7Cwd(payload: string): string | null {
  const trimmed = payload.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('/')) return trimmed
  if (!trimmed.toLowerCase().startsWith('file://')) return null
  const afterScheme = trimmed.slice(7)
  const slashIndex = afterScheme.indexOf('/')
  if (slashIndex === -1) return null
  const rawPath = afterScheme.slice(slashIndex)
  try {
    const decoded = decodeURIComponent(rawPath)
    return decoded.startsWith('/') ? decoded : null
  } catch {
    return null
  }
}

export function decodeOsc52Payload(data: string): string | null {
  const semi = data.indexOf(';')
  if (semi === -1) return null
  const raw = data.slice(semi + 1).replace(/\s+/g, '')
  if (!raw || raw === '?') return null
  try {
    const bytes = Uint8Array.from(atob(raw), (char) => char.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

let webglAvailability: boolean | null = null

export function canUseWebgl(): boolean {
  if (webglAvailability !== null) return webglAvailability
  if (typeof document === 'undefined') return false
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (!gl) {
      webglAvailability = false
      return false
    }
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info')
    if (!debugInfo) {
      webglAvailability = false
      gl.getExtension('WEBGL_lose_context')?.loseContext()
      return false
    }
    const identity = `${String(gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) ?? '')} ${String(
      gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) ?? '',
    )}`
    webglAvailability = !SOFTWARE_RENDERER_PATTERN.test(identity)
    gl.getExtension('WEBGL_lose_context')?.loseContext()
  } catch {
    webglAvailability = false
  }
  return webglAvailability
}

function resolveFontFamily(host: HTMLElement): string {
  return (
    host.ownerDocument.defaultView?.getComputedStyle(host).fontFamily.trim() ||
    TERMINAL_FONT_FALLBACK
  )
}

function normalizeMultiline(message: string): string {
  return message.replace(/\r\n|\r|\n/g, '\r\n')
}

export function openTerminalBridge(options: TerminalBridgeOptions): TerminalBridge {
  const { host } = options
  const cleanupFns: Array<() => void> = []
  let disposed = false
  let connectFailed = false
  let state: TerminalBridgeState = 'connecting'

  const scheduleRaf =
    typeof requestAnimationFrame === 'function'
      ? (cb: () => void) => requestAnimationFrame(cb)
      : (cb: () => void) => Number(setTimeout(cb, 16))
  const cancelRaf =
    typeof cancelAnimationFrame === 'function'
      ? (id: number) => cancelAnimationFrame(id)
      : (id: number) => clearTimeout(id)

  const initialFontSize =
    typeof options.fontSize === 'number' && Number.isFinite(options.fontSize) && options.fontSize > 0
      ? options.fontSize
      : DEFAULT_FONT_SIZE

  const terminal = new Terminal({
    allowProposedApi: true,
    convertEol: false,
    cursorBlink: true,
    cursorStyle: 'block',
    cursorInactiveStyle: 'outline',
    drawBoldTextInBrightColors: true,
    fastScrollSensitivity: 5,
    fontFamily: resolveFontFamily(host),
    fontSize: initialFontSize,
    fontWeight: '400',
    fontWeightBold: '700',
    lineHeight: TERMINAL_LINE_HEIGHT,
    macOptionClickForcesSelection: true,
    macOptionIsMeta: false,
    minimumContrastRatio: terminalMinimumContrastRatio(options.light),
    overviewRuler: { width: 8, showTopBorder: false, showBottomBorder: false },
    scrollback: TERMINAL_SCROLLBACK_ROWS,
    scrollOnUserInput: true,
    scrollSensitivity: 1.15,
    theme: terminalTheme(options.light),
  })
  cleanupFns.push(() => terminal.dispose())

  const fitAddon = new FitAddon()
  const searchAddon = new SearchAddon()
  const unicodeAddon = new Unicode11Addon()

  terminal.open(host)
  terminal.loadAddon(fitAddon)
  cleanupFns.push(() => fitAddon.dispose())
  terminal.loadAddon(searchAddon)
  cleanupFns.push(() => searchAddon.dispose())
  terminal.loadAddon(unicodeAddon)
  cleanupFns.push(() => unicodeAddon.dispose())
  terminal.unicode.activeVersion = '11'

  const linkProviderDisposable = terminal.registerLinkProvider(
    createTerminalLinkProvider(terminal, {
      onOpenPath: (link) => {
        if (!disposed) options.onOpenPath?.(link)
      },
      onHoverLink: (hint) => {
        if (!disposed) options.onHoverLink?.(hint)
      },
    }),
  )
  cleanupFns.push(() => linkProviderDisposable.dispose())

  const copy = (text: string): void => {
    void copyText(text)
      .then(() => {
        if (!disposed) options.onCopyResult?.('')
      })
      .catch((error: unknown) => {
        if (!disposed) {
          options.onCopyResult?.(error instanceof Error ? error.message : String(error))
        }
      })
  }

  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true
    if (!isCopyShortcut(event)) return true
    const text = terminal.hasSelection() ? terminal.getSelection() : ''
    if (!text) return true
    copy(text)
    return false
  })

  const touchEnv = isTouchEnvironment()
  const autoCopySelection = options.autoCopySelection ?? !touchEnv
  const allowWebgl = options.preferWebgl ?? !touchEnv
  let resizeEnabled = options.resizeEnabled ?? true

  const selectionDisposable = terminal.onSelectionChange(() => {
    if (disposed || !autoCopySelection) return
    const text = terminal.getSelection()
    if (text) copy(text)
  })
  cleanupFns.push(() => selectionDisposable.dispose())

  const titleDisposable = terminal.onTitleChange((title) => {
    if (!disposed) options.onTitleChange?.(title)
  })
  cleanupFns.push(() => titleDisposable.dispose())

  const osc52Disposable = terminal.parser.registerOscHandler(52, (data) => {
    if (disposed) return true
    const text = decodeOsc52Payload(data)
    if (text) copy(text)
    return true
  })
  cleanupFns.push(() => osc52Disposable.dispose())

  const osc7Disposable = terminal.parser.registerOscHandler(7, (data) => {
    if (disposed) return true
    const cwd = parseOsc7Cwd(data)
    if (cwd) options.onCwd?.(cwd)
    return true
  })
  cleanupFns.push(() => osc7Disposable.dispose())

  let socket: WebSocket | null = null
  let webglAddon: WebglAddon | null = null
  let rendererKind: 'webgl' | 'dom' = 'dom'
  let webglDisabled = false
  let lossTimestamps: number[] = []
  let forwardedSize: TerminalSize = FALLBACK_SIZE
  let pendingResizeSize: TerminalSize | null = null
  let resizeTimer: ReturnType<typeof setTimeout> | null = null
  let resizeRafId: number | null = null

  cleanupFns.push(() => {
    if (resizeRafId !== null) {
      cancelRaf(resizeRafId)
      resizeRafId = null
    }
    if (resizeTimer !== null) {
      clearTimeout(resizeTimer)
      resizeTimer = null
    }
    pendingResizeSize = null
  })

  const setState = (next: TerminalBridgeState, message?: string): void => {
    if (disposed) return
    if (state === 'ended' || state === 'error') return
    state = next
    options.onState?.(next, message)
  }

  const safeRefresh = (): void => {
    if (disposed || terminal.rows < 1) return
    try {
      terminal.refresh(0, terminal.rows - 1)
    } catch {
      // ignore if terminal is tearing down
    }
  }

  const fitNow = (): TerminalSize | null => {
    if (disposed || host.clientWidth <= 0 || host.clientHeight <= 0) return null
    try {
      fitAddon.fit()
    } catch {
      return null
    }
    return normalizeSize({ cols: terminal.cols, rows: terminal.rows }, FALLBACK_SIZE)
  }

  const forwardResizeNow = (size: TerminalSize): void => {
    pendingResizeSize = null
    if (resizeTimer !== null) {
      clearTimeout(resizeTimer)
      resizeTimer = null
    }
    if (!resizeEnabled || disposed || !socket || socket.readyState !== WebSocket.OPEN) return
    if (size.cols === forwardedSize.cols && size.rows === forwardedSize.rows) return
    forwardedSize = size
    socket.send(JSON.stringify(resizeFrame(size)))
  }

  const scheduleResizeForward = (size: TerminalSize): void => {
    if (!resizeEnabled || disposed) return
    if (resizeTimer !== null) {
      clearTimeout(resizeTimer)
      resizeTimer = null
    }
    if (size.cols === forwardedSize.cols && size.rows === forwardedSize.rows) {
      pendingResizeSize = null
      return
    }
    pendingResizeSize = size
    resizeTimer = setTimeout(() => {
      resizeTimer = null
      if (disposed || !pendingResizeSize) return
      const target = pendingResizeSize
      pendingResizeSize = null
      forwardResizeNow(target)
    }, RESIZE_DEBOUNCE_MS)
  }

  const recordContextLoss = (): number => {
    const now = Date.now()
    const cutoff = now - CONTEXT_LOSS_RETRY_WINDOW_MS
    lossTimestamps = [...lossTimestamps.filter((at) => at > cutoff), now]
    return lossTimestamps.length
  }

  cleanupFns.push(() => {
    if (webglAddon) {
      const addon = webglAddon
      webglAddon = null
      try {
        addon.dispose()
      } catch {
        // ignore WebGL dispose errors
      }
    }
  })

  if (allowWebgl && !webglDisabled && canUseWebgl()) {
    let addon: WebglAddon | null = null
    try {
      addon = new WebglAddon()
      const currentAddon = addon
      const lossDisposable = currentAddon.onContextLoss(() => {
        if (disposed || webglAddon !== currentAddon) return
        webglAddon = null
        rendererKind = 'dom'
        try {
          currentAddon.dispose()
        } catch {
          // ignore
        }
        if (recordContextLoss() >= CONTEXT_LOSS_RETRY_LIMIT) webglDisabled = true
        const nextSize = fitNow()
        safeRefresh()
        if (!disposed) options.onRendererChange?.('dom')
        if (nextSize) forwardResizeNow(nextSize)
      })
      cleanupFns.push(() => lossDisposable.dispose())
      terminal.loadAddon(currentAddon)
      webglAddon = currentAddon
      rendererKind = 'webgl'
    } catch {
      if (addon) {
        try {
          addon.dispose()
        } catch {
          // ignore
        }
      }
      webglAddon = null
      rendererKind = 'dom'
      webglDisabled = true
    }
  }
  if (!disposed) options.onRendererChange?.(rendererKind)

  const initialSize = fitNow() ?? FALLBACK_SIZE
  forwardedSize = initialSize

  const sendInput = (data: string): void => {
    if (disposed || connectFailed || !socket || socket.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > MAX_BUFFERED) {
      socket.close()
      return
    }
    for (const frame of inputFrames(data)) {
      socket.send(JSON.stringify(frame))
    }
  }

  const dataDisposable = terminal.onData(sendInput)
  cleanupFns.push(() => dataDisposable.dispose())

  // 移动端触控滚动适配：
  // - 当终端处于 mouse tracking 模式（如 tmux mouse on / agy / pi）时，把手指纵向滑动转成 SGR 滚轮转义序列。
  // - 否则直接驱动 xterm 本地 scrollback。
  let touchActive = false
  let touchLastY = 0
  let touchCarry = 0
  const lineHeightPx = () => Math.max(12, Math.round((terminal.options.fontSize ?? DEFAULT_FONT_SIZE) * TERMINAL_LINE_HEIGHT))
  const emitTouchScroll = (steps: number, clientX: number, clientY: number) => {
    if (steps === 0 || disposed) return
    if (terminal.modes.mouseTrackingMode !== 'none') {
      const rect = host.getBoundingClientRect()
      const colWidth = rect.width > 0 && terminal.cols > 0 ? rect.width / terminal.cols : 8
      const rowHeight = rect.height > 0 && terminal.rows > 0 ? rect.height / terminal.rows : lineHeightPx()
      const col = Math.max(1, Math.min(terminal.cols || 80, Math.floor((clientX - rect.left) / colWidth) + 1))
      const row = Math.max(1, Math.min(terminal.rows || 24, Math.floor((clientY - rect.top) / rowHeight) + 1))
      const button = steps < 0 ? 64 : 65
      const count = Math.min(6, Math.abs(steps))
      let seq = ''
      for (let i = 0; i < count; i += 1) {
        seq += `\x1b[<${button};${col};${row}M`
      }
      sendInput(seq)
    } else {
      terminal.scrollLines(steps * 2)
    }
  }
  const onTouchStart = (event: TouchEvent) => {
    if (event.touches.length !== 1) {
      touchActive = false
      return
    }
    const touch = event.touches[0]
    touchActive = true
    touchLastY = touch.clientY
    touchCarry = 0
  }
  const onTouchMove = (event: TouchEvent) => {
    if (!touchActive || event.touches.length !== 1) return
    const touch = event.touches[0]
    const dy = touchLastY - touch.clientY
    touchLastY = touch.clientY
    touchCarry += dy
    const stepPx = lineHeightPx()
    if (Math.abs(touchCarry) < stepPx) return
    const steps = Math.trunc(touchCarry / stepPx)
    touchCarry -= steps * stepPx
    // 手指向上滑（dy > 0）对应向后翻看更新内容（wheel down / positive），向下滑（dy < 0）对应向上翻历史（wheel up / negative）。
    emitTouchScroll(steps, touch.clientX, touch.clientY)
    if (event.cancelable) event.preventDefault()
  }
  const onTouchEnd = () => {
    touchActive = false
    touchCarry = 0
  }
  host.addEventListener('touchstart', onTouchStart, { passive: true })
  host.addEventListener('touchmove', onTouchMove, { passive: false })
  host.addEventListener('touchend', onTouchEnd, { passive: true })
  host.addEventListener('touchcancel', onTouchEnd, { passive: true })
  cleanupFns.push(() => {
    host.removeEventListener('touchstart', onTouchStart)
    host.removeEventListener('touchmove', onTouchMove)
    host.removeEventListener('touchend', onTouchEnd)
    host.removeEventListener('touchcancel', onTouchEnd)
  })

  const writeBatcher = createWriteBatcher({
    write: (data) => {
      if (!disposed) terminal.write(data)
    },
  })
  cleanupFns.push(() => writeBatcher.dispose())

  if (typeof ResizeObserver !== 'undefined') {
    const resizeObserver = new ResizeObserver(() => {
      if (disposed || resizeRafId !== null) return
      resizeRafId = scheduleRaf(() => {
        resizeRafId = null
        if (disposed) return
        const size = fitNow()
        if (!size) return
        if (!disposed) options.onSettled?.(size)
        scheduleResizeForward(size)
      })
    })
    resizeObserver.observe(host)
    cleanupFns.push(() => resizeObserver.disconnect())
  }

  options.onState?.('connecting')
  try {
    socket = options.connect(initialSize)
  } catch (error) {
    connectFailed = true
    setState('error', error instanceof Error ? error.message : String(error))
  }

  if (socket && !connectFailed) {
    const activeSocket = socket
    cleanupFns.push(() => {
      activeSocket.onopen = null
      activeSocket.onmessage = null
      activeSocket.onerror = null
      activeSocket.onclose = null
      try {
        activeSocket.close()
      } catch {
        // ignore close errors
      }
      if (socket === activeSocket) socket = null
    })

    activeSocket.binaryType = 'arraybuffer'

    activeSocket.onopen = () => {
      if (disposed) return
      setState('live')
      const size = fitNow()
      if (size) forwardResizeNow(size)
    }

    activeSocket.onmessage = (event) => {
      if (disposed) return
      if (typeof event.data === 'string') {
        const frame = parseEventFrame(event.data)
        if (!frame) return
        options.onEvent?.(frame)
        if (disposed) return
        if (frame.type === 'error' || frame.type === 'closed') {
          writeBatcher.flush()
          if (disposed) return
          const color = frame.type === 'error' ? 31 : 33
          const normalized = normalizeMultiline(frame.message)
          terminal.writeln('')
          terminal.writeln(`\x1b[${color}m${normalized}\x1b[0m`)
          setState(frame.type === 'closed' ? 'ended' : 'error', frame.message)
        }
        return
      }
      if (event.data instanceof ArrayBuffer) {
        writeBatcher.push(new Uint8Array(event.data))
      } else if (ArrayBuffer.isView(event.data)) {
        writeBatcher.push(
          new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength),
        )
      }
    }

    activeSocket.onerror = () => {
      if (disposed) return
      setState('error')
    }

    activeSocket.onclose = (event) => {
      if (disposed) return
      writeBatcher.flush()
      if (disposed) return
      if (state === 'connecting') {
        setState('error', event?.reason || '连接未建立即关闭')
      } else if (state === 'live') {
        setState('ended', event?.reason || undefined)
      }
    }
  }

  return {
    searchAddon,
    setTheme(light: boolean) {
      if (disposed || connectFailed) return
      const next: ITheme = terminalTheme(light)
      if (!sameTerminalTheme(terminal.options.theme, next)) {
        terminal.options.theme = next
      }
      terminal.options.minimumContrastRatio = terminalMinimumContrastRatio(light)
      safeRefresh()
    },
    setFontSize(fontSize: number) {
      if (disposed || connectFailed) return
      if (!Number.isFinite(fontSize) || fontSize <= 0) return
      if (terminal.options.fontSize === fontSize) return
      terminal.options.fontSize = fontSize
      const size = fitNow()
      safeRefresh()
      if (size) forwardResizeNow(size)
    },
    setResizeEnabled(enabled: boolean) {
      resizeEnabled = enabled
      if (enabled && !disposed && !connectFailed) {
        const size = fitNow()
        if (size) {
          forwardedSize = { cols: 0, rows: 0 }
          forwardResizeNow(size)
        }
      }
    },
    syncSizeNow() {
      if (disposed || connectFailed) return
      const size = fitNow()
      if (size) {
        forwardedSize = { cols: 0, rows: 0 }
        forwardResizeNow(size)
      }
    },
    focus() {
      if (disposed || connectFailed) return
      terminal.focus()
    },
    sendInput,
    getSelection: () => (disposed || connectFailed ? '' : terminal.getSelection()),
    hasSelection: () => (disposed || connectFailed ? false : terminal.hasSelection()),
    getRenderer: () => rendererKind,
    refresh() {
      if (disposed || connectFailed) return
      fitNow()
      safeRefresh()
    },
    dispose() {
      if (disposed) return
      disposed = true
      while (cleanupFns.length > 0) {
        const cleanup = cleanupFns.pop()
        if (!cleanup) continue
        try {
          cleanup()
        } catch {
          // ignore cleanup failures during teardown
        }
      }
    },
  }
}
