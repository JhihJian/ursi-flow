import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Terminal, type ITheme } from '@xterm/xterm'
import { copyText } from '@ursi/clipboard'
import {
  inputFrames,
  parseEventFrame,
  type EventFrame,
  type TerminalSize,
} from '@ursi/terminal-channel'
import { isCopyShortcut } from './copy-shortcut'
import { StableCellFitAddon, TerminalFitter } from './fit'
import { createLinkTooltip, createTerminalLinkProvider, type LinkTooltip } from './links'
import { buildTerminalOptions, TERMINAL_FONT_FALLBACK } from './options'
import { parseOsc7Cwd } from './osc7'
import type { ParsedPathLink } from './path-links'
import { TerminalRenderer } from './renderer'
import { sameTerminalTheme, terminalMinimumContrastRatio, terminalTheme } from './theme'
import { activateTerminalUnicode } from './unicode'

/**
 * 一条 xterm 终端到 PTY 宿主的完整桥接。
 *
 * 这个库只管「终端」，不管「哪个 CLI」：WS 地址怎么拼、握手参数带什么、会话身份叫什么，
 * 全归调用方，由 `connect` 与 `onEvent` 两个口子交出去。库负责的是三件与业务无关的事：
 * 一是 xterm 的度量、渲染器与主题（WebGL 与 DOM 的降级、稳定列行、DPR 修复）；
 * 二是与宿主的帧往来（输入分片、尺寸同步、输出写入、结束事件）；
 * 三是浏览器侧的终端习惯（选中即复制、Ctrl/Cmd+C、OSC 52、OSC 7、链接点击）。
 *
 * 帧格式见 `@ursi/terminal-channel`：输出是二进制帧，控制是 JSON 文本帧。
 */

/** 桥接生命周期：connecting 之后进 live，最终落到 ended 或 error。 */
export type TerminalBridgeState = 'connecting' | 'live' | 'ended' | 'error'

/** 宿主发来的控制事件，已按通道契约解析过。 */
export type TerminalBridgeEvent = EventFrame

export interface TerminalBridgeOptions {
  /** 挂载点。xterm 直接开在这里，父元素的 padding 会在 fit 时扣掉。 */
  host: HTMLElement
  /**
   * 建连。调用方拿实测列行拼地址，返回已建好的 WebSocket（库不碰 URL）。
   * 抛错视为建连失败，桥接退回 error 状态。
   */
  connect: (size: TerminalSize) => WebSocket
  /** 亮色主题；后续用 setTheme 切换。 */
  light: boolean
  /** 尺寸稳定后回调：调用方用它持久化终端尺寸或做别的副作用。 */
  onSettled?: (size: TerminalSize) => void
  onState: (state: TerminalBridgeState, message?: string) => void
  /** 宿主控制事件：meta / error / closed，业务方按需取字段。 */
  onEvent?: (event: TerminalBridgeEvent) => void
  /** 复制结果：空串表示成功，非空是失败原因，供调用方展示提示。 */
  onCopyResult?: (error: string) => void
  /** 终端发出 OSC 7 工作目录通知。 */
  onCwd?: (cwd: string) => void
  /** 用户 ⌘/Ctrl+点击终端输出里的文件路径。 */
  onOpenPath?: (link: ParsedPathLink) => void
  /** 终端就绪后的渲染器类型变化（webgl / dom），调用方可用于展示标识。 */
  onRendererChange?: (renderer: 'webgl' | 'dom') => void
}

export interface TerminalBridge {
  searchAddon: SearchAddon
  setTheme: (light: boolean) => void
  focus: () => void
  /** 向终端写输入，走与键盘输入同一条路径（分片后发 input 帧）。 */
  sendInput: (data: string) => void
  getSelection: () => string
  hasSelection: () => boolean
  /** 当前渲染器：webgl 表示 GPU 渲染，dom 表示降级。 */
  getRenderer: () => 'webgl' | 'dom'
  /** 面板从 hidden 恢复可见时，重排并重绘整个视口。 */
  refresh: () => void
  dispose: () => void
}

/** 面板隐藏（visibility: hidden）时量不出尺寸，先按这个兜底，与服务端默认一致。 */
const FALLBACK_SIZE: TerminalSize = { cols: 80, rows: 24 }
/** 待发送字节超过该值视为对端无响应，主动断开避免无限堆积。 */
const MAX_BUFFERED = 1_048_576

function resolveFontFamily(host: HTMLElement): string {
  return (
    host.ownerDocument.defaultView?.getComputedStyle(host).fontFamily.trim() ||
    TERMINAL_FONT_FALLBACK
  )
}

/**
 * 链接提示条自带一个节点，挂在终端容器旁边：库不管调用方的 DOM 结构，
 * 所以自己建、自己挂、自己在 dispose 时摘掉。
 */
function createTooltipElement(host: HTMLElement): HTMLElement {
  const element = host.ownerDocument.createElement('div')
  element.className = 'ursi-terminal-link-tooltip'
  element.style.display = 'none'
  // 挂在终端容器的父节点上：绝对定位以面板为基准，且不会被 xterm 自己的 DOM 管理碰到。
  ;(host.parentElement ?? host).appendChild(element)
  return element
}

export function openTerminalBridge(options: TerminalBridgeOptions): TerminalBridge {
  const { host } = options
  const terminal = new Terminal(buildTerminalOptions(options.light, resolveFontFamily(host)))
  const fitAddon = new StableCellFitAddon()
  const searchAddon = new SearchAddon()
  const unicodeAddon = new Unicode11Addon()
  const tooltip: LinkTooltip = createLinkTooltip(createTooltipElement(host))
  const tooltipElement = tooltip.element

  terminal.open(host)
  terminal.loadAddon(fitAddon)
  terminal.loadAddon(searchAddon)
  terminal.loadAddon(unicodeAddon)
  // 必须在任何 write 之前激活：Unicode 6 的宽度表会把中文和 emoji 量错格。
  activateTerminalUnicode(terminal)
  terminal.registerLinkProvider(createTerminalLinkProvider(terminal, tooltip, options.onOpenPath))

  const copy = (text: string): void => {
    void copyText(text)
      .then(() => options.onCopyResult?.(''))
      .catch((error: unknown) => {
        options.onCopyResult?.(error instanceof Error ? error.message : String(error))
      })
  }

  // 选中即复制：应用层把默认的 Ctrl/Cmd+C（发送 ETX）改成复制当前选中。
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true
    if (!isCopyShortcut(event)) return true
    const text = terminal.hasSelection() ? terminal.getSelection() : ''
    if (!text) return true
    copy(text)
    return false
  })

  // 鼠标松开完成选区后自动写入系统剪贴板，与远端桌面终端的习惯一致。
  terminal.onSelectionChange(() => {
    const text = terminal.getSelection()
    if (text) copy(text)
  })

  // TUI 自己发的 OSC 52 剪贴板写入（如 CLI 的复制命令）。
  const osc52Disposable = terminal.parser.registerOscHandler(52, (data) => {
    const text = decodeOsc52Payload(data)
    if (text) copy(text)
    return true
  })

  // 工作目录通知：远端 shell 的 OSC 7，用于把「当前目录」同步给文件栏。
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
  let disposed = false

  const sendFrame = (frame: unknown): void => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    socket.send(JSON.stringify(frame))
  }

  const forwardNow = (size: TerminalSize): void => {
    pendingSize = null
    if (forwardTimer) clearTimeout(forwardTimer)
    forwardTimer = null
    if (size.cols === forwardedSize.cols && size.rows === forwardedSize.rows) return
    forwardedSize = size
    sendFrame({ type: 'resize', cols: size.cols, rows: size.rows })
  }

  // 只保留最后一次目标尺寸，拖拽结束后一次 resize 同步到远端，避免 SIGWINCH 风暴。
  const scheduleForward = (size: TerminalSize): void => {
    if (size.cols === forwardedSize.cols && size.rows === forwardedSize.rows) return
    pendingSize = size
    if (forwardTimer) return
    forwardTimer = setTimeout(() => {
      forwardTimer = null
      if (pendingSize) forwardNow(pendingSize)
    }, 100)
  }

  const syncSize = (): void => {
    if (terminal.cols < 1 || terminal.rows < 1) return
    scheduleForward({ cols: terminal.cols, rows: terminal.rows })
  }

  const handleFitSettled = (): void => {
    renderer?.repairDevicePixelRatio()
    syncSize()
    options.onSettled?.({ cols: terminal.cols, rows: terminal.rows })
  }

  const fitter = new TerminalFitter(terminal, fitAddon, handleFitSettled)
  const initialSize = fitter.fitNow() ?? FALLBACK_SIZE
  forwardedSize = initialSize

  renderer = new TerminalRenderer({
    terminal,
    onRendererChanged: () => {
      // WebGL 与 DOM 的 cell 尺寸不同，换渲染器后要重排、重绘并把新列行同步给宿主。
      fitter.fitNow()
      renderer?.refresh()
      options.onRendererChange?.(renderer?.kind ?? 'dom')
      if (socket?.readyState === WebSocket.OPEN) {
        forwardNow({ cols: terminal.cols, rows: terminal.rows })
      }
    },
  })
  renderer.attach()
  options.onRendererChange?.(renderer.kind)

  const sendInput = (data: string): void => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > MAX_BUFFERED) {
      socket.close()
      return
    }
    for (const frame of inputFrames(data)) sendFrame(frame)
  }

  const dataDisposable = terminal.onData(sendInput)

  options.onState('connecting')
  try {
    socket = options.connect(initialSize)
  } catch (error) {
    options.onState('error', error instanceof Error ? error.message : String(error))
    return {
      searchAddon,
      setTheme: () => undefined,
      focus: () => undefined,
      sendInput: () => undefined,
      getSelection: () => '',
      hasSelection: () => false,
      getRenderer: () => renderer?.kind ?? 'dom',
      refresh: () => undefined,
      dispose: () => undefined,
    }
  }
  socket.binaryType = 'arraybuffer'

  // 握手期间面板可能已经变过尺寸，连上后按当前列行补一次，宿主 PTY 才不会停在旧尺寸。
  socket.onopen = () => {
    options.onState('live')
    const size = fitter.fitNow() ?? { cols: terminal.cols, rows: terminal.rows }
    forwardNow(size)
  }

  // 输出合并后再写：同一渲染帧内的多个 chunk 合成一次 write，DEC 2026 同步更新区间内
  // 的数据等到结束标记一起写，避免 TUI 重绘被拆成半帧而闪烁。
  const writeBatcher = createTerminalWriteBatcher({
    write: (data) => {
      if (!disposed) terminal.write(data)
    },
  })

  socket.onmessage = (event) => {
    if (typeof event.data === 'string') {
      const frame = parseEventFrame(event.data)
      if (!frame) return
      options.onEvent?.(frame)
      if (frame.type === 'error' || frame.type === 'closed') {
        // 先把已缓冲的输出写干净，事件行必须落在它之后。
        writeBatcher.flush()
        const color = frame.type === 'error' ? 31 : 33
        terminal.writeln('')
        terminal.writeln(`\x1b[${color}m${frame.message}\x1b[0m`)
        options.onState(frame.type === 'closed' ? 'ended' : 'error', frame.message)
      }
      return
    }
    writeBatcher.push(new Uint8Array(event.data as ArrayBuffer))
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
      const next: ITheme = terminalTheme(light)
      // 主题值没变就不写 options.theme：写入会重建调色板并丢掉 TUI 自己的 OSC 4/10/11 改色。
      if (!sameTerminalTheme(terminal.options.theme, next)) terminal.options.theme = next
      terminal.options.minimumContrastRatio = terminalMinimumContrastRatio(light)
      renderer?.refresh()
    },
    focus() {
      terminal.focus()
    },
    sendInput,
    getSelection: () => terminal.getSelection(),
    hasSelection: () => terminal.hasSelection(),
    getRenderer: () => renderer?.kind ?? 'dom',
    refresh() {
      fitter.fitNow()
      renderer?.repairDevicePixelRatio()
      renderer?.refresh()
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (forwardTimer) clearTimeout(forwardTimer)
      forwardTimer = null
      pendingSize = null
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      dprQuery?.removeEventListener('change', handleDprChange)
      dprQuery = null
      resizeObserver.disconnect()
      writeBatcher.dispose()
      fitter.dispose()
      renderer?.dispose()
      renderer = null
      if (socket) {
        socket.onopen = null
        socket.onmessage = null
        socket.close()
        socket = null
      }
      dataDisposable.dispose()
      osc52Disposable.dispose()
      osc7Disposable.dispose()
      tooltip.hide()
      tooltipElement.remove()
      terminal.dispose()
    },
  }
}

/**
 * 解析终端发出的 OSC 52 剪贴板序列载荷（`<selection>;<base64>`），
 * 按 UTF-8 解码为文本；查询请求（`;?`）或非法载荷返回 null。
 */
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

/**
 * 把 PTY 输出合并成尽量少的 `terminal.write`。
 *
 * 两个来源的抖动：一是同一渲染帧内的多个 chunk，二是 DEC Mode 2026 同步更新区间
 * （`\x1b[?2026h ... \x1b[?2026l`）——TUI 在区间内擦除与重绘，如果被拆成多次写入，
 * 浏览器会先画出半帧，表现为高频闪烁。所以区间内的数据要等到结束标记再一起写。
 */
const SYNC_UPDATE_TIMEOUT_MS = 64
const MAX_PENDING_BYTES = 256 * 1024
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

export function createTerminalWriteBatcher(
  options: TerminalWriteBatcherOptions,
): TerminalWriteBatcher {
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

  const clearScheduled = (): void => {
    if (frameId !== null) {
      cancelFrame(frameId)
      frameId = null
    }
    if (syncTimer !== null) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
  }

  const flush = (): void => {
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
            for (const chunk of pendingChunks) {
              merged.set(chunk, offset)
              offset += chunk.byteLength
            }
            return merged
          })()
    pendingChunks = []
    pendingBytes = 0
    options.write(payload)
  }

  const scanSyncSequence = (chunk: Uint8Array): void => {
    for (let index = 0; index < chunk.byteLength; index += 1) {
      const byte = chunk[index]
      if (syncMatchIndex === SYNC_PREFIX.length) {
        if (byte === 0x68) inSyncUpdate = true
        else if (byte === 0x6c) inSyncUpdate = false
        syncMatchIndex = byte === 0x1b ? 1 : 0
      } else if (byte === SYNC_PREFIX[syncMatchIndex]) {
        syncMatchIndex += 1
      } else {
        syncMatchIndex = byte === 0x1b ? 1 : 0
      }
    }
  }

  const push = (chunk: Uint8Array): void => {
    if (disposed) return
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
      // 结束标记迟迟不来（TUI 崩在区间里）时兜底 flush，不能把画面永久冻住。
      if (syncTimer === null) syncTimer = setTimeout(flush, syncTimeoutMs)
      return
    }

    if (syncTimer !== null) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
    if (frameId === null) frameId = scheduleFrame(flush)
  }

  return {
    push,
    flush,
    dispose() {
      disposed = true
      clearScheduled()
      pendingChunks = []
      pendingBytes = 0
    },
  }
}
