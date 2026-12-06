// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Terminal } from '@xterm/xterm'
import {
  decodeOsc52Payload,
  isCopyShortcut,
  openTerminalBridge,
  parseOsc7Cwd,
  type TerminalBridge,
  type TerminalBridgeEvent,
  type TerminalBridgeState,
} from '../src/bridge'

interface FakeSocket {
  readyState: number
  binaryType: BinaryType
  bufferedAmount: number
  sent: string[]
  closedCount: number
  onopen: ((ev: Event) => void) | null
  onmessage: ((ev: MessageEvent) => void) | null
  onerror: ((ev: Event) => void) | null
  onclose: ((ev: CloseEvent) => void) | null
  send: (data: string) => void
  close: () => void
  emitOpen: () => void
  emitBinary: (text: string) => void
  emitText: (payload: unknown) => void
  emitError: () => void
  emitClose: (reason?: string) => void
}

function createFakeSocket(): FakeSocket {
  const socket: FakeSocket = {
    readyState: 0, // CONNECTING
    binaryType: 'arraybuffer',
    bufferedAmount: 0,
    sent: [],
    closedCount: 0,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data: string) {
      socket.sent.push(data)
    },
    close() {
      socket.closedCount += 1
      socket.readyState = 3 // CLOSED
    },
    emitOpen() {
      socket.readyState = 1 // OPEN
      socket.onopen?.(new Event('open'))
    },
    emitBinary(text: string) {
      const bytes = new TextEncoder().encode(text)
      const buf = new ArrayBuffer(bytes.byteLength)
      new Uint8Array(buf).set(bytes)
      socket.onmessage?.({ data: buf } as MessageEvent)
    },
    emitText(payload: unknown) {
      socket.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent)
    },
    emitError() {
      socket.onerror?.(new Event('error'))
    },
    emitClose(reason = '') {
      socket.readyState = 3
      socket.onclose?.({ reason } as CloseEvent)
    },
  }
  return socket
}

interface ResizeObserverStubControl {
  activeCount: () => number
  triggerAll: () => void
}

let resizeObserverControl: ResizeObserverStubControl

function installJsdomPolyfills(): void {
  if (typeof globalThis.WebSocket === 'undefined') {
    ;(globalThis as unknown as { WebSocket: Record<string, number> }).WebSocket = {
      CONNECTING: 0,
      OPEN: 1,
      CLOSING: 2,
      CLOSED: 3,
    }
  }

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  })

  const ctx2d = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'measureText') return () => ({ width: 8 })
        return () => ({})
      },
    },
  )
  Object.defineProperty(window.HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    writable: true,
    value(type: string) {
      return type === '2d' ? (ctx2d as unknown as CanvasRenderingContext2D) : null
    },
  })

  const origGetComputedStyle = window.getComputedStyle.bind(window)
  window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
    const cs = origGetComputedStyle(el, pseudo)
    return new Proxy(cs, {
      get(target, prop) {
        if (prop === 'getPropertyValue') {
          return (name: string) => {
            const val = target.getPropertyValue(name)
            if (val) return val
            if (name.startsWith('padding-')) return '0px'
            if (name === 'width' && el instanceof HTMLElement && el.clientWidth > 0) {
              return `${el.clientWidth}px`
            }
            if (name === 'height' && el instanceof HTMLElement && el.clientHeight > 0) {
              return `${el.clientHeight}px`
            }
            return val
          }
        }
        const v = Reflect.get(target, prop)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
  }) as typeof window.getComputedStyle

  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      if (this.classList?.contains('xterm-char-measure-element')) {
        const fs = Number.parseFloat(this.style?.fontSize || '15') || 15
        return Math.round(fs * 0.6 * 32)
      }
      return this.clientWidth || Number.parseFloat(this.style?.width || '0') || 0
    },
  })

  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      if (this.classList?.contains('xterm-char-measure-element')) {
        const fs = Number.parseFloat(this.style?.fontSize || '15') || 15
        return Math.round(fs * 1.4)
      }
      return this.clientHeight || Number.parseFloat(this.style?.height || '0') || 0
    },
  })

  const observers = new Set<{ cb: ResizeObserverCallback; targets: Set<Element> }>()
  resizeObserverControl = {
    activeCount: () => {
      let count = 0
      for (const item of observers) {
        if (item.targets.size > 0) count += 1
      }
      return count
    },
    triggerAll: () => {
      for (const item of observers) {
        if (item.targets.size > 0) {
          item.cb([], {} as ResizeObserver)
        }
      }
    },
  }

  class StubResizeObserver {
    private record: { cb: ResizeObserverCallback; targets: Set<Element> }
    constructor(cb: ResizeObserverCallback) {
      this.record = { cb, targets: new Set() }
      observers.add(this.record)
    }
    observe(target: Element) {
      this.record.targets.add(target)
    }
    unobserve(target: Element) {
      this.record.targets.delete(target)
    }
    disconnect() {
      this.record.targets.clear()
      observers.delete(this.record)
    }
  }
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = StubResizeObserver
}

function createHost(width = 800, height = 480): {
  parent: HTMLDivElement
  host: HTMLDivElement
  setSize: (w: number, h: number) => void
} {
  let w = width
  let h = height
  const parent = document.createElement('div')
  const host = document.createElement('div')
  Object.defineProperty(host, 'clientWidth', { configurable: true, get: () => w })
  Object.defineProperty(host, 'clientHeight', { configurable: true, get: () => h })
  parent.appendChild(host)
  document.body.appendChild(parent)
  return {
    parent,
    host,
    setSize: (nextW: number, nextH: number) => {
      w = nextW
      h = nextH
    },
  }
}

function key(
  overrides: Partial<{
    key: string
    ctrlKey: boolean
    metaKey: boolean
    altKey: boolean
    shiftKey: boolean
  }> = {},
) {
  return { key: 'c', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...overrides }
}

describe('纯函数解析与快捷键判断', () => {
  it('isCopyShortcut: Ctrl+C / Cmd+C 判为复制，其它组合键与字符不误判', () => {
    expect(isCopyShortcut(key({ ctrlKey: true }))).toBe(true)
    expect(isCopyShortcut(key({ metaKey: true }))).toBe(true)
    expect(isCopyShortcut(key({ ctrlKey: true, key: 'C' }))).toBe(true)

    expect(isCopyShortcut(key({ ctrlKey: true, shiftKey: true }))).toBe(false)
    expect(isCopyShortcut(key({ ctrlKey: true, altKey: true }))).toBe(false)
    expect(isCopyShortcut(key({ ctrlKey: true, metaKey: true }))).toBe(false)

    expect(isCopyShortcut(key())).toBe(false)
    expect(isCopyShortcut(key({ ctrlKey: true, key: 'v' }))).toBe(false)
    expect(isCopyShortcut(key({ ctrlKey: true, key: 'd' }))).toBe(false)
  })

  it('parseOsc7Cwd: 解析标准 file://host/path 并还原 percent-encoding，拒绝非法输入', () => {
    expect(parseOsc7Cwd('file://nm105/srv/my%20app/src')).toBe('/srv/my app/src')
    expect(parseOsc7Cwd('file:///data/dev')).toBe('/data/dev')
    expect(parseOsc7Cwd('/srv/direct')).toBe('/srv/direct')

    expect(parseOsc7Cwd('')).toBeNull()
    expect(parseOsc7Cwd('https://example.com/a/b')).toBeNull()
    expect(parseOsc7Cwd('file://host')).toBeNull()
    expect(parseOsc7Cwd('file://host/%E0%A4%A')).toBeNull()
  })

  it('decodeOsc52Payload: 正确解码 ASCII 与 UTF-8 中文/Emoji 载荷', () => {
    const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    expect(decodeOsc52Payload(`c;${b64('hello world')}`)).toBe('hello world')
    expect(decodeOsc52Payload(`;${b64('复制测试 🚀')}`)).toBe('复制测试 🚀')
    expect(decodeOsc52Payload('c;?')).toBeNull()
    expect(decodeOsc52Payload('c;')).toBeNull()
    expect(decodeOsc52Payload('invalid')).toBeNull()
    expect(decodeOsc52Payload('c;!!!not-base64!!!')).toBeNull()
  })
})

describe('openTerminalBridge 状态机与生命周期', () => {
  const bridges: TerminalBridge[] = []

  beforeAll(() => {
    installJsdomPolyfills()
  })

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    while (bridges.length > 0) {
      bridges.pop()?.dispose()
    }
    vi.restoreAllMocks()
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('先测量真实尺寸再调用 connect(size)，0x0 时回落 80x24；ResizeObserver 在 0x0 时不误发 80x24', () => {
    const measured = createHost(800, 700)
    const socket = createFakeSocket()
    let receivedSize: { cols: number; rows: number } | null = null
    const settled: Array<{ cols: number; rows: number }> = []

    const bridge = openTerminalBridge({
      host: measured.host,
      light: false,
      connect: (size) => {
        receivedSize = size
        return socket as unknown as WebSocket
      },
      onSettled: (size) => settled.push(size),
    })
    bridges.push(bridge)

    expect(receivedSize).not.toBeNull()
    expect(receivedSize!.cols).toBeGreaterThan(80)
    expect(receivedSize!.rows).toBeGreaterThan(24)
    expect(measured.parent.childElementCount).toBe(1)
    expect(measured.parent.firstElementChild).toBe(measured.host)

    socket.emitOpen()

    // 缩为 0x0（模拟隐藏标签），触发 ResizeObserver：绝不把活跃终端误缩回 80x24
    measured.setSize(0, 0)
    resizeObserverControl.triggerAll()
    vi.advanceTimersByTime(200)
    expect(settled).toEqual([])
    expect(socket.sent).toEqual([])

    // 另一实例在初始 0x0 容器挂载时，connect(size) 回落到 80x24
    const hidden = createHost(0, 0)
    let fallbackSize: { cols: number; rows: number } | null = null
    const bridge2 = openTerminalBridge({
      host: hidden.host,
      light: true,
      connect: (size) => {
        fallbackSize = size
        return createFakeSocket() as unknown as WebSocket
      },
    })
    bridges.push(bridge2)
    expect(fallbackSize).toEqual({ cols: 80, rows: 24 })
  })

  it('connect(size) 同步抛错时不向外 rethrow，转为 error 状态且 dispose() 释放全部资源', () => {
    const { parent, host } = createHost(800, 480)
    const states: Array<{ state: TerminalBridgeState; message?: string }> = []

    const bridge = openTerminalBridge({
      host,
      light: false,
      connect: () => {
        throw new Error('ws dial refused')
      },
      onState: (state, message) => states.push({ state, message }),
    })
    bridges.push(bridge)

    expect(states).toEqual([
      { state: 'connecting', message: undefined },
      { state: 'error', message: 'ws dial refused' },
    ])
    expect(resizeObserverControl.activeCount()).toBe(1)

    // connect 失败后，操控方法应为安全无副作用操作
    expect(() => {
      bridge.focus()
      bridge.sendInput('ls\n')
      bridge.setTheme(true)
      bridge.setFontSize(15)
      bridge.refresh()
      expect(bridge.getSelection()).toBe('')
      expect(bridge.hasSelection()).toBe(false)
    }).not.toThrow()

    bridge.dispose()
    expect(resizeObserverControl.activeCount()).toBe(0)
    expect(host.childElementCount).toBe(0)
    expect(parent.childElementCount).toBe(1)
  })

  it('socket.onerror 与握手期 onclose 正确进入 error 并随 dispose() 释放资源', () => {
    // 场景 A：握手阶段 socket.onerror
    const hostA = createHost(800, 480)
    const sockA = createFakeSocket()
    const statesA: Array<{ state: TerminalBridgeState; message?: string }> = []
    const bridgeA = openTerminalBridge({
      host: hostA.host,
      light: false,
      connect: () => sockA as unknown as WebSocket,
      onState: (state, message) => statesA.push({ state, message }),
    })
    bridges.push(bridgeA)

    sockA.emitError()
    expect(statesA).toEqual([
      { state: 'connecting', message: undefined },
      { state: 'error', message: undefined },
    ])
    // 已有终态 error，后续 onclose 不覆写
    sockA.emitClose('late close')
    expect(statesA).toHaveLength(2)

    bridgeA.dispose()
    expect(sockA.closedCount).toBe(1)
    expect(sockA.onerror).toBeNull()
    expect(hostA.host.childElementCount).toBe(0)

    // 场景 B：握手阶段直接 onclose（未曾 open）
    const hostB = createHost(800, 480)
    const sockB = createFakeSocket()
    const statesB: Array<{ state: TerminalBridgeState; message?: string }> = []
    const bridgeB = openTerminalBridge({
      host: hostB.host,
      light: false,
      connect: () => sockB as unknown as WebSocket,
      onState: (state, message) => statesB.push({ state, message }),
    })
    bridges.push(bridgeB)

    sockB.emitClose('')
    expect(statesB).toEqual([
      { state: 'connecting', message: undefined },
      { state: 'error', message: '连接未建立即关闭' },
    ])
    bridgeB.dispose()
    expect(resizeObserverControl.activeCount()).toBe(0)
  })

  it('socket.onclose 先执行 batcher.flush() 再推进 ended 状态，且不覆写既有终态', () => {
    const { host } = createHost(800, 480)
    const socket = createFakeSocket()
    const trace: string[] = []
    const writeSpy = vi.spyOn(Terminal.prototype, 'write').mockImplementation(function (
      this: Terminal,
      data: string | Uint8Array,
    ) {
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data)
      trace.push(`write:${text}`)
    })

    const bridge = openTerminalBridge({
      host,
      light: false,
      connect: () => socket as unknown as WebSocket,
      onState: (state, message) => {
        trace.push(`state:${state}:${message ?? ''}`)
      },
    })
    bridges.push(bridge)

    socket.emitOpen()
    // 推送尚在 batcher 中等待下一帧的二进制输出
    socket.emitBinary('tail-output')
    expect(writeSpy).not.toHaveBeenCalled()

    // 立即关闭：必须在 onState('ended') 之前完成 flush 写入
    socket.emitClose('eof')
    expect(trace).toEqual([
      'state:connecting:',
      'state:live:',
      'write:tail-output',
      'state:ended:eof',
    ])

    // 若之后再次触发 onclose，不再覆写终态
    socket.emitClose('duplicate')
    expect(trace).toHaveLength(4)
  })

  it('error / closed 控制帧先 flush 缓冲输出，再写 \\r\\n 归一化彩色消息并推进终态', () => {
    const { host } = createHost(800, 480)
    const socket = createFakeSocket()
    const trace: string[] = []
    const events: TerminalBridgeEvent[] = []

    vi.spyOn(Terminal.prototype, 'write').mockImplementation((data: string | Uint8Array) => {
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data)
      trace.push(`write:${text}`)
    })
    vi.spyOn(Terminal.prototype, 'writeln').mockImplementation((data: string | Uint8Array) => {
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data)
      trace.push(`writeln:${text}`)
    })

    const bridge = openTerminalBridge({
      host,
      light: false,
      connect: () => socket as unknown as WebSocket,
      onEvent: (ev) => events.push(ev),
      onState: (state, msg) => trace.push(`state:${state}:${msg ?? ''}`),
    })
    bridges.push(bridge)

    socket.emitOpen()
    socket.emitBinary('buffered-line')
    socket.emitText({ type: 'error', message: 'boom-1\nboom-2\rboom-3\r\nboom-4' })

    expect(events).toEqual([{ type: 'error', message: 'boom-1\nboom-2\rboom-3\r\nboom-4' }])
    expect(trace).toEqual([
      'state:connecting:',
      'state:live:',
      'write:buffered-line',
      'writeln:',
      'writeln:\x1b[31mboom-1\r\nboom-2\r\nboom-3\r\nboom-4\x1b[0m',
      'state:error:boom-1\nboom-2\rboom-3\r\nboom-4',
    ])

    // 既有 error 终态不会被随后的 onclose 覆盖
    socket.emitClose('after-error')
    expect(trace).toHaveLength(6)

    // 再验证 closed 控制帧（黄色 33）
    const host2 = createHost(800, 480)
    const socket2 = createFakeSocket()
    const trace2: string[] = []
    vi.restoreAllMocks()
    vi.spyOn(Terminal.prototype, 'write').mockImplementation((data: string | Uint8Array) => {
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data)
      trace2.push(`write:${text}`)
    })
    vi.spyOn(Terminal.prototype, 'writeln').mockImplementation((data: string | Uint8Array) => {
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data)
      trace2.push(`writeln:${text}`)
    })
    const bridge2 = openTerminalBridge({
      host: host2.host,
      light: false,
      connect: () => socket2 as unknown as WebSocket,
      onState: (state, msg) => trace2.push(`state:${state}:${msg ?? ''}`),
    })
    bridges.push(bridge2)
    socket2.emitOpen()
    socket2.emitBinary('last-chunk')
    socket2.emitText({ type: 'closed', message: 'exit-0\nbye' })
    expect(trace2).toEqual([
      'state:connecting:',
      'state:live:',
      'write:last-chunk',
      'writeln:',
      'writeln:\x1b[33mexit-0\r\nbye\x1b[0m',
      'state:ended:exit-0\nbye',
    ])
  })

  it('ResizeObserver 经单次 rAF 测量与 80ms 尾防抖发送 resizeFrame(normalizeSize(...))', () => {
    const { host, setSize } = createHost(800, 480)
    const socket = createFakeSocket()
    const settled: Array<{ cols: number; rows: number }> = []

    const bridge = openTerminalBridge({
      host,
      light: false,
      connect: () => socket as unknown as WebSocket,
      onSettled: (size) => settled.push(size),
    })
    bridges.push(bridge)
    socket.emitOpen()

    // 同一帧内连续触发多次 ResizeObserver，应合并为单次 rAF
    setSize(1000, 600)
    resizeObserverControl.triggerAll()
    resizeObserverControl.triggerAll()
    resizeObserverControl.triggerAll()

    expect(settled).toEqual([])
    expect(socket.sent).toEqual([])

    // 触发 rAF：先调用 onSettled，resizeFrame 进入 80ms 尾防抖
    vi.advanceTimersByTime(20)
    expect(settled).toHaveLength(1)
    expect(settled[0]!.cols).toBeGreaterThan(101)
    expect(socket.sent).toEqual([])

    // 60ms 内再次 resize：重置 80ms 防抖，最终只发送最新尺寸
    vi.advanceTimersByTime(50)
    setSize(1200, 700)
    resizeObserverControl.triggerAll()
    vi.advanceTimersByTime(20)
    expect(socket.sent).toEqual([])

    vi.advanceTimersByTime(80)
    expect(socket.sent).toHaveLength(1)
    const frame = JSON.parse(socket.sent[0]!) as { type: string; cols: number; rows: number }
    expect(frame.type).toBe('resize')
    expect(frame.cols).toBe(settled[1]!.cols)
    expect(frame.rows).toBe(settled[1]!.rows)
  })

  it('dispose() 幂等、解绑 socket 全部事件并保证之后零写入/零回调/零定时器', () => {
    const { parent, host, setSize } = createHost(800, 480)
    const socket = createFakeSocket()
    const callbacks = vi.fn()
    const writeSpy = vi.spyOn(Terminal.prototype, 'write')

    const bridge = openTerminalBridge({
      host,
      light: false,
      connect: () => socket as unknown as WebSocket,
      onState: callbacks,
      onEvent: callbacks,
      onCwd: callbacks,
      onTitleChange: callbacks,
      onOpenPath: callbacks,
      onCopyResult: callbacks,
      onRendererChange: callbacks,
      onSettled: callbacks,
      onHoverLink: callbacks,
    })
    bridges.push(bridge)

    socket.emitOpen()
    // 制造未 flush 的输出与未触发的 ResizeObserver rAF/定时器
    socket.emitBinary('pending-before-dispose')
    setSize(1040, 640)
    resizeObserverControl.triggerAll()

    const savedOnMessage = socket.onmessage
    const savedOnError = socket.onerror
    const savedOnClose = socket.onclose
    const savedOnOpen = socket.onopen

    callbacks.mockClear()
    writeSpy.mockClear()

    bridge.dispose()
    bridge.dispose() // 幂等验证

    // socket 事件处理器全部解绑且关闭
    expect(socket.onopen).toBeNull()
    expect(socket.onmessage).toBeNull()
    expect(socket.onerror).toBeNull()
    expect(socket.onclose).toBeNull()
    expect(socket.closedCount).toBe(1)
    expect(resizeObserverControl.activeCount()).toBe(0)

    // 即使外部持有旧回调引用或推进定时器，也绝对静默
    savedOnOpen?.(new Event('open'))
    savedOnMessage?.({ data: JSON.stringify({ type: 'error', message: 'late' }) } as MessageEvent)
    savedOnError?.(new Event('error'))
    savedOnClose?.({ reason: 'late' } as CloseEvent)
    vi.advanceTimersByTime(500)

    expect(callbacks).not.toHaveBeenCalled()
    expect(writeSpy).not.toHaveBeenCalled()
    expect(socket.sent).toEqual([])
    expect(parent.childElementCount).toBe(1)
    expect(parent.firstElementChild).toBe(host)
  })

  it('packages/terminal/src 源码不依赖任何 _ 私有字段且不注入 host.parentElement', () => {
    const srcDir = resolve(__dirname, '../src')
    const files = readdirSync(srcDir).filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
    for (const file of files) {
      const content = readFileSync(resolve(srcDir, file), 'utf8')
      expect(content).not.toMatch(/(?:^|[^\w\[])\.[_][A-Za-z0-9_]+/)
      expect(content).not.toContain('parentElement')
    }
  })
})
