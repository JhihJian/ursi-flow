// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IBufferCell, IBufferLine, ILink, Terminal } from '@xterm/xterm'
import {
  createTerminalLinkProvider,
  extractTerminalHttpLinks,
  extractTerminalPathLinks,
  terminalLinkHint,
  type ParsedPathLink,
} from '../src/links'

function makeBufferLine(text: string, isWrapped = false): IBufferLine {
  const chars = Array.from(text)
  return {
    length: chars.length,
    isWrapped,
    getCell(x: number): IBufferCell | undefined {
      const ch = chars[x]
      if (ch === undefined) return undefined
      return {
        getChars: () => ch,
        getCode: () => ch.codePointAt(0) ?? 0,
        getWidth: () => 1,
      } as unknown as IBufferCell
    },
    translateToString: () => text,
  } as unknown as IBufferLine
}

function makeMockTerminal(rows: Array<{ text: string; isWrapped?: boolean }>): Terminal {
  const lines = rows.map((row) => makeBufferLine(row.text, Boolean(row.isWrapped)))
  return {
    buffer: {
      active: {
        getLine: (y: number) => lines[y],
      },
    },
  } as unknown as Terminal
}

function provideLinksForRow(
  terminal: Terminal,
  bufferLineNumber: number,
  options: Parameters<typeof createTerminalLinkProvider>[1] = {},
): ILink[] | undefined {
  const provider = createTerminalLinkProvider(terminal, options)
  let result: ILink[] | undefined
  provider.provideLinks(bufferLineNumber, (links) => {
    result = links
  })
  return result
}

describe('extractTerminalHttpLinks', () => {
  it('识别 HTTP/HTTPS 链接并校验词边界', () => {
    const line = 'open http://localhost:3000/a?b=1#top url=https://example.com/docs notfoohttps://bad.test'
    const links = extractTerminalHttpLinks(line)
    expect(links.map((l) => l.url)).toEqual([
      'http://localhost:3000/a?b=1#top',
      'https://example.com/docs',
    ])
  })

  it('遇到中文标点与分隔符自动截断', () => {
    const line = '请看https://example.com/docs，以及（https://example.com/a）与「https://example.com/b」。'
    const links = extractTerminalHttpLinks(line)
    expect(links.map((l) => l.url)).toEqual([
      'https://example.com/docs',
      'https://example.com/a',
      'https://example.com/b',
    ])
    for (const item of links) {
      expect(line.slice(item.startIndex, item.endIndex)).toBe(item.url)
    }
  })

  it('裁剪尾随 ASCII 标点与未配对括号/引号，同时保留 IPv6 合法地址', () => {
    const line = '(https://example.com/x), "https://example.com/y"! http://[::1]:8080/health.'
    const links = extractTerminalHttpLinks(line)
    expect(links.map((l) => l.url)).toEqual([
      'https://example.com/x',
      'https://example.com/y',
      'http://[::1]:8080/health',
    ])
  })
})

describe('extractTerminalPathLinks', () => {
  it('提取绝对路径与相对路径并解析 :line 与 :line:col', () => {
    const line = 'error in apps/fs-web/SPEC.md:42:5 and /etc/nginx/nginx.conf and src/app/main.ts:12'
    const links = extractTerminalPathLinks(line)
    expect(links.map((l) => ({ path: l.path, line: l.line, column: l.column }))).toEqual([
      { path: 'apps/fs-web/SPEC.md', line: 42, column: 5 },
      { path: '/etc/nginx/nginx.conf', line: undefined, column: undefined },
      { path: 'src/app/main.ts', line: 12, column: undefined },
    ])
  })

  it('支持 ./ 与 ../ 开头的路径并忽略数字分数/日期与被 URL 占用的区间', () => {
    const line = '3/14 2026/11/29 foo/bar ./123/456 https://example.com/a/b.ts ./src/main.ts ../README.md'
    const httpLinks = extractTerminalHttpLinks(line)
    const links = extractTerminalPathLinks(line, httpLinks)
    expect(links.map((l) => l.path)).toEqual(['./src/main.ts', '../README.md'])
  })
})

describe('createTerminalLinkProvider', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('Cmd/Ctrl+click 触发 HTTP window.open 与 onOpenPath，普通点击不触发', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const onOpenPath = vi.fn<(link: ParsedPathLink) => void>()

    const terminal = makeMockTerminal([
      { text: 'see https://example.com/guide and packages/terminal/src/links.ts:15:3' },
    ])
    const links = provideLinksForRow(terminal, 1, { onOpenPath })
    expect(links).toHaveLength(2)

    const httpLink = links![0]!
    const pathLink = links![1]!

    // 普通点击：不触发
    const plainEvent = { metaKey: false, ctrlKey: false, preventDefault: vi.fn() } as unknown as MouseEvent
    httpLink.activate(plainEvent, httpLink.text)
    pathLink.activate(plainEvent, pathLink.text)
    expect(plainEvent.preventDefault).not.toHaveBeenCalled()
    expect(openSpy).not.toHaveBeenCalled()
    expect(onOpenPath).not.toHaveBeenCalled()

    // Cmd+click 打开 HTTP 链接
    const metaEvent = { metaKey: true, ctrlKey: false, preventDefault: vi.fn() } as unknown as MouseEvent
    httpLink.activate(metaEvent, httpLink.text)
    expect(metaEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith('https://example.com/guide', '_blank', 'noopener,noreferrer')

    // Ctrl+click 打开路径链接并附带行列号
    const ctrlEvent = { metaKey: false, ctrlKey: true, preventDefault: vi.fn() } as unknown as MouseEvent
    pathLink.activate(ctrlEvent, pathLink.text)
    expect(ctrlEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(onOpenPath).toHaveBeenCalledWith(
      expect.objectContaining({
        path: 'packages/terminal/src/links.ts',
        line: 15,
        column: 3,
      }),
    )
  })

  it('跨软换行（isWrapped）拼接逻辑行并在 hover/leave 时通知提示，且不注入任何 DOM 节点', () => {
    const wrapper = document.createElement('div')
    const host = document.createElement('div')
    wrapper.appendChild(host)
    document.body.appendChild(wrapper)

    const onHoverLink = vi.fn<(hint: string | null) => void>()
    const onOpenPath = vi.fn()
    const terminal = makeMockTerminal([
      { text: 'visit https://example.com/very/long/', isWrapped: false },
      { text: 'wrapped/path?ok=1 and ./a/b.ts', isWrapped: true },
    ])

    const row1Links = provideLinksForRow(terminal, 1, { onOpenPath, onHoverLink })
    const row2Links = provideLinksForRow(terminal, 2, { onOpenPath, onHoverLink })
    expect(row1Links).toHaveLength(1)
    expect(row1Links![0]!.text).toBe('https://example.com/very/long/wrapped/path?ok=1')
    expect(row2Links).toHaveLength(2)

    const hint = terminalLinkHint()
    row1Links![0]!.hover?.({} as MouseEvent, row1Links![0]!.text)
    expect(onHoverLink).toHaveBeenLastCalledWith(`https://example.com/very/long/wrapped/path?ok=1 (${hint})`)
    row1Links![0]!.leave?.({} as MouseEvent, row1Links![0]!.text)
    expect(onHoverLink).toHaveBeenLastCalledWith(null)

    expect(host.childElementCount).toBe(0)
    expect(wrapper.childElementCount).toBe(1)
    expect(wrapper.firstElementChild).toBe(host)
  })

  it('前置空行后接 isWrapped 续行时不在空行上误报链接', () => {
    const terminal = makeMockTerminal([
      { text: '', isWrapped: false },
      { text: 'https://example.com/wrapped', isWrapped: true },
    ])

    expect(provideLinksForRow(terminal, 1)).toBeUndefined()
    const row2Links = provideLinksForRow(terminal, 2)
    expect(row2Links).toHaveLength(1)
    expect(row2Links![0]!.range).toEqual({
      start: { x: 1, y: 2 },
      end: { x: 27, y: 2 },
    })
  })
})
