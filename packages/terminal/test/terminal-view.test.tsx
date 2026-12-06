// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { SearchAddon } from '@xterm/addon-search'
import { Terminal, type ILink, type ILinkProvider } from '@xterm/xterm'
import {
  TerminalView,
  type TerminalBridgeState,
  type TerminalViewHandle,
} from '../src/TerminalView'

interface FakeSocket {
  readyState: number
  binaryType: BinaryType
  bufferedAmount: number
  sent: string[]
  onopen: ((ev: Event) => void) | null
  onmessage: ((ev: MessageEvent) => void) | null
  onerror: ((ev: Event) => void) | null
  onclose: ((ev: CloseEvent) => void) | null
  send: (data: string) => void
  close: () => void
  emitOpen: () => void
  emitBinary: (text: string) => void
  emitText: (payload: unknown) => void
  emitClose: (reason?: string) => void
}

function createFakeSocket(): FakeSocket {
  const socket: FakeSocket = {
    readyState: 0,
    binaryType: 'arraybuffer',
    bufferedAmount: 0,
    sent: [],
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data: string) {
      socket.sent.push(data)
    },
    close() {
      socket.readyState = 3
    },
    emitOpen() {
      socket.readyState = 1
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
    emitClose(reason = '') {
      socket.readyState = 3
      socket.onclose?.({ reason } as CloseEvent)
    },
  }
  return socket
}

function installJsdomPolyfills(): void {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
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

  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = StubResizeObserver
}

async function flushAsync(ms = 30): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

describe('<TerminalView />', () => {
  beforeAll(() => {
    installJsdomPolyfills()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('挂载后呈现 data-theme="dark|light"，且 active/light/fontSize/回调切换均不重建 WebSocket', async () => {
    const sockets: FakeSocket[] = []
    const connectA = vi.fn(() => {
      const sock = createFakeSocket()
      sockets.push(sock)
      return sock as unknown as WebSocket
    })
    const connectB = vi.fn(() => {
      const sock = createFakeSocket()
      sockets.push(sock)
      return sock as unknown as WebSocket
    })

    const refreshSpy = vi.spyOn(Terminal.prototype, 'refresh')
    const focusSpy = vi.spyOn(Terminal.prototype, 'focus')
    let readyHandle: TerminalViewHandle | null = null

    const view = render(
      <TerminalView
        connect={connectA}
        active
        light={false}
        fontSize={13}
        onReady={(h) => {
          readyHandle = h
        }}
      />,
    )

    const rootEl = view.container.querySelector('.ursi-terminal') as HTMLElement
    expect(rootEl).not.toBeNull()
    expect(rootEl.getAttribute('data-theme')).toBe('dark')
    expect(rootEl.style.visibility).toBe('visible')
    expect(connectA).toHaveBeenCalledTimes(1)
    expect(readyHandle).not.toBeNull()

    // 初次挂载 active=true 的 rAF 刷新与聚焦执行完毕后清零计数
    await flushAsync(40)
    refreshSpy.mockClear()
    focusSpy.mockClear()

    // 切为 active=false：visibility: hidden 保活，不重建 WebSocket
    view.rerender(
      <TerminalView connect={connectB} active={false} light fontSize={15} />,
    )
    expect(rootEl.getAttribute('data-theme')).toBe('light')
    expect(rootEl.style.background).toMatch(/rgb\(255,\s*255,\s*255\)|#ffffff/i)
    expect(rootEl.style.visibility).toBe('hidden')
    expect(connectA).toHaveBeenCalledTimes(1)
    expect(connectB).not.toHaveBeenCalled()

    // 切回 active=true：在 rAF 中触发 refresh() 与 focus()，仍不重建 WebSocket
    view.rerender(
      <TerminalView connect={connectB} active light fontSize={15} />,
    )
    expect(rootEl.style.visibility).toBe('visible')
    await flushAsync(40)
    expect(refreshSpy).toHaveBeenCalled()
    expect(focusSpy).toHaveBeenCalled()
    expect(connectA).toHaveBeenCalledTimes(1)
    expect(connectB).not.toHaveBeenCalled()
  })

  it('Ctrl/Cmd+F 搜索交互：active=false 时不打开，active=true 支持大小写/正则/Enter/Shift+Enter/Esc 归还焦点', async () => {
    const socket = createFakeSocket()
    const findNextSpy = vi.spyOn(SearchAddon.prototype, 'findNext')
    const findPrevSpy = vi.spyOn(SearchAddon.prototype, 'findPrevious')
    const focusSpy = vi.spyOn(Terminal.prototype, 'focus')

    const view = render(<TerminalView connect={() => socket as unknown as WebSocket} active={false} />)
    const rootEl = view.container.querySelector('.ursi-terminal') as HTMLElement

    // active=false 时拦截不到 Ctrl+F
    fireEvent.keyDown(rootEl, { key: 'f', ctrlKey: true })
    expect(view.container.querySelector('.ursi-terminal-search')).toBeNull()

    // 切为 active=true 并写入两行可检索内容
    view.rerender(<TerminalView connect={() => socket as unknown as WebSocket} active />)
    act(() => {
      socket.emitOpen()
      socket.emitBinary('Alpha beta Alpha\r\ngamma')
    })
    await flushAsync(50)

    // Cmd+F 打开搜索栏
    fireEvent.keyDown(rootEl, { key: 'f', metaKey: true })
    const searchRoot = view.container.querySelector('.ursi-terminal-search') as HTMLElement
    expect(searchRoot).not.toBeNull()

    const input = searchRoot.querySelector('input') as HTMLInputElement
    expect(document.activeElement).toBe(input)

    // 增量搜索
    fireEvent.change(input, { target: { value: 'Alpha' } })
    await flushAsync(20)
    expect(findNextSpy).toHaveBeenCalledWith(
      'Alpha',
      expect.objectContaining({ caseSensitive: false, regex: false, incremental: true }),
    )

    // 切换大小写 Aa 与正则 .*
    const caseBtn = searchRoot.querySelector('button[aria-label="区分大小写"]') as HTMLButtonElement
    const regexBtn = searchRoot.querySelector('button[aria-label="正则表达式"]') as HTMLButtonElement
    fireEvent.click(caseBtn)
    await flushAsync(20)
    expect(caseBtn.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(regexBtn)
    await flushAsync(20)
    expect(regexBtn.getAttribute('aria-pressed')).toBe('true')

    // Enter -> findNext；Shift+Enter -> findPrevious
    findNextSpy.mockClear()
    fireEvent.keyDown(searchRoot, { key: 'Enter', shiftKey: false })
    await flushAsync(20)
    expect(findNextSpy).toHaveBeenCalledWith(
      'Alpha',
      expect.objectContaining({ caseSensitive: true, regex: true, incremental: false }),
    )

    fireEvent.keyDown(searchRoot, { key: 'Enter', shiftKey: true })
    await flushAsync(20)
    expect(findPrevSpy).toHaveBeenCalledWith(
      'Alpha',
      expect.objectContaining({ caseSensitive: true, regex: true, incremental: false }),
    )

    // Esc 关闭搜索栏并归还终端焦点
    focusSpy.mockClear()
    fireEvent.keyDown(searchRoot, { key: 'Escape' })
    await flushAsync(20)
    expect(view.container.querySelector('.ursi-terminal-search')).toBeNull()
    expect(focusSpy).toHaveBeenCalledTimes(1)
  })

  it('底部连接状态条（connecting/live/ended/error）与复制结果短时提示', async () => {
    vi.useFakeTimers()
    const socket = createFakeSocket()
    const states: TerminalBridgeState[] = []
    const copyResults: string[] = []
    let handle: TerminalViewHandle | null = null

    const view = render(
      <TerminalView
        connect={() => socket as unknown as WebSocket}
        onReady={(h) => {
          handle = h
        }}
        onState={(s) => states.push(s)}
        onCopyResult={(err) => copyResults.push(err)}
      />,
    )

    // connecting 状态条可见
    let banner = view.container.querySelector('.ursi-terminal-banner')
    expect(banner?.textContent).toBe('正在连接终端…')

    // live 后隐藏
    act(() => {
      socket.emitOpen()
    })
    expect(view.container.querySelector('.ursi-terminal-banner')).toBeNull()

    // 复制成功提示（1600ms 后自动消失）
    vi.spyOn(Terminal.prototype, 'getSelection').mockReturnValue('copied text')
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: vi.fn(() => true),
    })

    await act(async () => {
      handle!.copySelection()
      await Promise.resolve()
    })
    banner = view.container.querySelector('.ursi-terminal-banner')
    expect(banner?.classList.contains('is-ok')).toBe(true)
    expect(banner?.textContent).toBe('已复制选中内容')
    expect(copyResults).toEqual([''])

    act(() => {
      vi.advanceTimersByTime(1600)
    })
    expect(view.container.querySelector('.ursi-terminal-banner')).toBeNull()

    // 复制失败提示
    ;(document.execCommand as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false)
    await act(async () => {
      handle!.copySelection()
      await Promise.resolve()
    })
    banner = view.container.querySelector('.ursi-terminal-banner')
    expect(banner?.classList.contains('is-error')).toBe(true)
    expect(banner?.textContent).toBe('浏览器未允许写入剪贴板')

    act(() => {
      vi.advanceTimersByTime(1600)
    })

    // ended 状态条
    act(() => {
      socket.emitClose('进程已退出')
    })
    banner = view.container.querySelector('.ursi-terminal-banner')
    expect(banner?.textContent).toBe('进程已退出')
    expect(banner?.classList.contains('is-error')).toBe(false)

    // error 状态条（新建实例触发 error 帧）
    view.unmount()
    const socketErr = createFakeSocket()
    const view2 = render(<TerminalView connect={() => socketErr as unknown as WebSocket} />)
    act(() => {
      vi.advanceTimersByTime(20)
      socketErr.emitOpen()
      socketErr.emitText({ type: 'error', message: '通道断开' })
    })
    const errBanner = view2.container.querySelector('.ursi-terminal-banner')
    expect(errBanner?.classList.contains('is-error')).toBe(true)
    expect(errBanner?.textContent).toBe('通道断开')
    expect(states).toEqual(['connecting', 'live', 'ended'])
  })

  it('支持 showRenderer 角标、header/children 槽位、onContextMenu 与容器内声明式链接悬停提示', async () => {
    const socket = createFakeSocket()
    const onContextMenu = vi.fn()
    const capturedProviders: ILinkProvider[] = []
    const origRegister = Terminal.prototype.registerLinkProvider
    vi.spyOn(Terminal.prototype, 'registerLinkProvider').mockImplementation(function (
      this: Terminal,
      provider: ILinkProvider,
    ) {
      capturedProviders.push(provider)
      return origRegister.call(this, provider)
    })

    const view = render(
      <TerminalView
        connect={() => socket as unknown as WebSocket}
        showRenderer
        header={<div className="test-header-slot">WindowBar</div>}
        onContextMenu={onContextMenu}
      >
        <div className="test-children-slot">ContextMenu</div>
      </TerminalView>,
    )

    // header / children / showRenderer / onContextMenu
    const rootEl = view.container.querySelector('.ursi-terminal') as HTMLElement
    expect(view.container.querySelector('.test-header-slot')?.textContent).toBe('WindowBar')
    expect(view.container.querySelector('.test-children-slot')?.textContent).toBe('ContextMenu')
    expect(view.container.querySelector('.ursi-terminal-renderer')?.textContent).toBe('DOM')

    fireEvent.contextMenu(rootEl)
    expect(onContextMenu).toHaveBeenCalledTimes(1)

    // 写入 URL 并通过已注册的 linkProvider 触发 hover / leave
    act(() => {
      socket.emitOpen()
      socket.emitBinary('open https://example.com/terminal')
    })
    await flushAsync(50)

    expect(capturedProviders).toHaveLength(1)
    let links: ILink[] | undefined
    capturedProviders[0]!.provideLinks(1, (found) => {
      links = found
    })
    expect(links).toHaveLength(1)

    act(() => {
      links![0]!.hover?.({} as MouseEvent, links![0]!.text)
    })
    const stage = view.container.querySelector('.ursi-terminal-stage') as HTMLElement
    const tooltip = stage.querySelector('.ursi-terminal-link-tooltip')
    expect(tooltip).not.toBeNull()
    expect(tooltip?.textContent).toContain('https://example.com/terminal')
    // host 本身不被注入提示 DOM；提示位于声明式 .ursi-terminal-stage 内
    const host = stage.querySelector('.ursi-terminal-host') as HTMLElement
    expect(host.querySelector('.ursi-terminal-link-tooltip')).toBeNull()

    act(() => {
      links![0]!.leave?.({} as MouseEvent, links![0]!.text)
    })
    expect(stage.querySelector('.ursi-terminal-link-tooltip')).toBeNull()
  })

  it('开启正则搜索后输入未闭合正则（如 [）不抛出未捕获 SyntaxError 导致视图崩溃', async () => {
    const socket = createFakeSocket()
    const view = render(<TerminalView connect={() => socket as unknown as WebSocket} active />)
    const rootEl = view.container.querySelector('.ursi-terminal') as HTMLElement

    act(() => {
      socket.emitOpen()
      socket.emitBinary('hello [world]\r\n')
    })
    await flushAsync(40)

    fireEvent.keyDown(rootEl, { key: 'f', metaKey: true })
    const searchRoot = view.container.querySelector('.ursi-terminal-search') as HTMLElement
    const regexBtn = searchRoot.querySelector('button[aria-label="正则表达式"]') as HTMLButtonElement
    const input = searchRoot.querySelector('input') as HTMLInputElement

    fireEvent.click(regexBtn)
    await flushAsync(20)

    fireEvent.change(input, { target: { value: '[' } })
    await flushAsync(20)

    expect(view.container.querySelector('.ursi-terminal')).not.toBeNull()
    expect(input.value).toBe('[')
  })
})
