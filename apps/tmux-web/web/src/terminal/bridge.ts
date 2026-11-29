import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { copyText } from '@ursi/clipboard'
import type { TmuxApi } from '../api/client'
import type { ControlFrame, EventFrame } from '../api/types'
import type { TerminalTarget } from '../store/tmux-store'
import { StableCellFitAddon, TerminalFitter, type TerminalSize } from './fit'
import { createLinkTooltip, createTerminalLinkProvider } from './links'
import { buildTerminalOptions, TERMINAL_FONT_FALLBACK } from './options'
import { parseOsc7Cwd } from './osc7'
import type { ParsedPathLink } from './path-links'
import { TerminalRenderer } from './renderer'
import { sameTerminalTheme, terminalMinimumContrastRatio, terminalTheme } from './theme'
import { activateTerminalUnicode } from './unicode'
import { isCopyShortcut } from './copy-shortcut'

export interface TerminalEvent {
  kind: 'error' | 'closed'
  message: string
}

/** 输入分片大小，与服务端 64KB 文本帧上限对齐并留余量。 */
const CHUNK_SIZE = 8192
/** 待发送字节超过该值视为远端无响应，主动断开避免无限堆积。 */
const MAX_BUFFERED = 1_048_576
/** 拖拽面板时 fit 会连续触发，resize 命令合并后再发。 */
const PTY_RESIZE_DEBOUNCE_MS = 100
/** 量不出尺寸时（面板隐藏）的兜底列行，与服务端默认值一致。 */
const FALLBACK_SIZE: TerminalSize = { cols: 80, rows: 24 }

export interface TerminalBridgeOptions {
  host: HTMLElement
  tooltip: HTMLElement
  target: TerminalTarget
  light: boolean
  /** 复制结果回调：空串表示成功，非空是失败原因，供调用方展示提示。 */
  onCopyResult?: (error: string) => void
  /** 由调用方注入的 API 通道，WS 地址从同一前缀推导（嵌入时是 /api/tmux-web）。 */
  api: TmuxApi
  /** 生命周期上报：live/ended/error（closed 事件即 ended），驱动折叠摘要。 */
  onState: (state: 'live' | 'ended' | 'error') => void
  onEvent: (event: TerminalEvent) => void
  /** 终端发出 OSC 7 工作目录通知时回调。 */
  onCwd?: (cwd: string) => void
  /** 用户 ⌘/Ctrl+点击终端输出中的文件路径时回调。 */
  onOpenPath?: (link: ParsedPathLink) => void
}

export interface TerminalBridge {
  searchAddon: SearchAddon
  setTheme: (light: boolean) => void
  focus: () => void
  /** 当前是否有选中内容，供右键菜单 Copy 置灰判定。 */
  hasSelection: () => boolean
  /** 取当前选中文本，供右键菜单 Copy 使用。 */
  getSelection: () => string
  dispose: () => void
}

function sendChunked(socket: WebSocket, data: string): void {
  for (let offset = 0; offset < data.length; offset += CHUNK_SIZE) {
    const frame: ControlFrame = { type: 'input', data: data.slice(offset, offset + CHUNK_SIZE) }
    socket.send(JSON.stringify(frame))
  }
}

function parseEventFrame(raw: string): EventFrame | null {
  try {
    const frame = JSON.parse(raw) as EventFrame
    return frame.type === 'error' || frame.type === 'closed' ? frame : null
  } catch {
    return null
  }
}

/**
 * 终端字体族直接继承面板的 computed fontFamily（来自 module.css 的 --tmux-font-mono），
 * 页面与终端因此共用同一条字体链，不会各自回退到不同字体，也不用在 TS 里再抄一份字体表。
 */
function resolveFontFamily(host: HTMLElement): string {
  const family = host.ownerDocument.defaultView?.getComputedStyle(host).fontFamily.trim()
  return family ? family : TERMINAL_FONT_FALLBACK
}

/**
 * 建一条 WS ↔ xterm 桥。
 * 关键顺序：先 open + 量尺寸，再带着真实列行连 WS，远端 PTY 一次就按面板大小建好，
 * 不会先按 80×24 排版再被 resize 冲刷一遍。
 */
export function openTerminalBridge(options: TerminalBridgeOptions): TerminalBridge {
  const { host, tooltip: tooltipElement, target } = options
  const terminal = new Terminal(buildTerminalOptions(options.light, resolveFontFamily(host)))
  const fitAddon = new StableCellFitAddon()
  const searchAddon = new SearchAddon()
  const unicodeAddon = new Unicode11Addon()
  const tooltip = createLinkTooltip(tooltipElement)

  terminal.open(host)
  terminal.loadAddon(fitAddon)
  terminal.loadAddon(searchAddon)
  terminal.loadAddon(unicodeAddon)
  // 必须在任何 write 之前激活：Unicode 6 的宽度表会把中文和 emoji 量错格。
  activateTerminalUnicode(terminal)
  terminal.registerLinkProvider(createTerminalLinkProvider(terminal, tooltip, options.onOpenPath))

  // 选中即复制：应用层把默认的 Ctrl/Cmd+C（发送 ETX）改成复制当前选中。
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true
    if (!isCopyShortcut(event)) return true
    const text = terminal.hasSelection() ? terminal.getSelection() : ''
    if (!text) return true
    void copyText(text)
      .then(() => options.onCopyResult?.(''))
      .catch((error: unknown) => {
        options.onCopyResult?.(error instanceof Error ? error.message : String(error))
      })
    return false
  })

  // 鼠标松开完成选区后自动写入系统剪贴板，与远端桌面终端的习惯一致。
  // 这里只负责「选了什么复制什么」，远端程序自己的 OSC 52 复制天然照常工作。
  terminal.onSelectionChange(() => {
    const text = terminal.getSelection()
    if (!text) return
    void copyText(text)
      .then(() => options.onCopyResult?.(''))
      .catch((error: unknown) => {
        options.onCopyResult?.(error instanceof Error ? error.message : String(error))
      })
  })

  const osc7Disposable = terminal.parser.registerOscHandler(7, (data) => {
    const cwd = parseOsc7Cwd(data)
    if (cwd) options.onCwd?.(cwd)
    return true
  })

  let socket: WebSocket | null = null
  let renderer: TerminalRenderer | null = null
  let forwardedSize: TerminalSize = FALLBACK_SIZE
  let pendingSize: TerminalSize | null = null
  let forwardTimer: ReturnType<typeof setTimeout> | null = null

  const forwardNow = (size: TerminalSize): void => {
    pendingSize = null
    if (forwardTimer) clearTimeout(forwardTimer)
    forwardTimer = null
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    if (size.cols === forwardedSize.cols && size.rows === forwardedSize.rows) return
    socket.send(JSON.stringify({ type: 'resize', ...size } satisfies ControlFrame))
    forwardedSize = size
  }

  // 只保留最后一次目标尺寸，拖拽结束后一次 resize 同步到远端，避免 SIGWINCH 风暴。
  const scheduleForward = (size: TerminalSize): void => {
    if (size.cols === forwardedSize.cols && size.rows === forwardedSize.rows) return
    pendingSize = size
    if (forwardTimer) return
    forwardTimer = setTimeout(() => {
      forwardTimer = null
      if (pendingSize) forwardNow(pendingSize)
    }, PTY_RESIZE_DEBOUNCE_MS)
  }

  const syncSize = (): void => {
    if (terminal.cols < 1 || terminal.rows < 1) return
    scheduleForward({ cols: terminal.cols, rows: terminal.rows })
  }

  const handleFitSettled = (): void => {
    renderer?.repairDevicePixelRatio()
    syncSize()
  }

  const fitter = new TerminalFitter(terminal, fitAddon, handleFitSettled)
  const initialSize = fitter.fitNow() ?? FALLBACK_SIZE
  forwardedSize = initialSize

  renderer = new TerminalRenderer({
    terminal,
    onRendererChanged: () => {
      // WebGL 与 DOM 的 cell 尺寸不同，换渲染器后要重排、重绘并把新列行同步给远端。
      // WS 还没连上时不动 forwardedSize：onopen 会按当时的真实列行重新对齐。
      fitter.fitNow()
      renderer?.refresh()
      if (socket?.readyState === WebSocket.OPEN) {
        forwardNow({ cols: terminal.cols, rows: terminal.rows })
      }
    },
  })
  renderer.attach()

  socket = new WebSocket(
    options.api.terminalWsUrl(
      target.device,
      target.tmuxSession ?? undefined,
      initialSize.cols,
      initialSize.rows,
      // 初始目录随握手一次发给服务端；标签打开后它就固定了，不再随这里变化。
      target.cwd,
    ),
  )
  socket.binaryType = 'arraybuffer'

  // 握手期间面板可能已经变过尺寸，连上后按当前列行补一次，远端 PTY 才不会停在旧尺寸。
  socket.onopen = () => {
    options.onState('live')
    const size = fitter.fitNow()
    forwardNow(size ?? { cols: terminal.cols, rows: terminal.rows })
  }

  terminal.onData((data) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > MAX_BUFFERED) {
      socket.close()
      return
    }
    sendChunked(socket, data)
  })

  socket.onmessage = (event) => {
    if (typeof event.data === 'string') {
      const frame = parseEventFrame(event.data)
      if (!frame) return
      const color = frame.type === 'error' ? 31 : 33
      terminal.writeln('')
      terminal.writeln(`\x1b[${color}m${frame.message}\x1b[0m`)
      options.onState(frame.type === 'closed' ? 'ended' : frame.type)
      options.onEvent({ kind: frame.type, message: frame.message })
      return
    }
    terminal.write(new Uint8Array(event.data as ArrayBuffer))
  }

  socket.onerror = () => options.onState('error')

  const resizeObserver = new ResizeObserver(() => fitter.scheduleStableFit())
  resizeObserver.observe(host)

  // 切回标签页时浏览器可能丢了重绘，重排 + 重绘 + 修 DPR，避免画面停在旧帧。
  const handleVisibilityChange = (): void => {
    if (document.visibilityState !== 'visible') return
    fitter.scheduleStableFit()
    renderer?.repairDevicePixelRatio()
    renderer?.refresh()
  }
  document.addEventListener('visibilitychange', handleVisibilityChange)

  // 跨屏拖动会改 devicePixelRatio 但不改 CSS 尺寸，靠 matchMedia 单独盯一次。
  let dprQuery: MediaQueryList | null = null
  const handleDprChange = (): void => {
    watchDevicePixelRatio()
    fitter.fitNow()
    renderer?.repairDevicePixelRatio()
    renderer?.refresh()
    syncSize()
  }
  const watchDevicePixelRatio = (): void => {
    dprQuery?.removeEventListener('change', handleDprChange)
    dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    dprQuery.addEventListener('change', handleDprChange)
  }
  watchDevicePixelRatio()

  return {
    searchAddon,
    setTheme(light: boolean) {
      const next = terminalTheme(light)
      // 主题值没变就不写 options.theme：写入会重建调色板并丢掉 TUI 自己的 OSC 4/10/11 改色。
      if (!sameTerminalTheme(terminal.options.theme, next)) terminal.options.theme = next
      terminal.options.minimumContrastRatio = terminalMinimumContrastRatio(light)
      renderer?.refresh()
    },
    focus() {
      terminal.focus()
    },
    hasSelection() {
      return terminal.hasSelection()
    },
    getSelection() {
      return terminal.getSelection()
    },
    dispose() {
      if (forwardTimer) clearTimeout(forwardTimer)
      forwardTimer = null
      pendingSize = null
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      dprQuery?.removeEventListener('change', handleDprChange)
      dprQuery = null
      resizeObserver.disconnect()
      fitter.dispose()
      renderer?.dispose()
      renderer = null
      if (socket) {
        socket.onopen = null
        socket.onmessage = null
        socket.close()
        socket = null
      }
      osc7Disposable.dispose()
      tooltip.hide()
      terminal.dispose()
    },
  }
}
