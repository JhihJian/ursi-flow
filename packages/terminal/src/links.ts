import type { IBufferLine, ILink, ILinkProvider, Terminal } from '@xterm/xterm'

const MAX_WRAPPED_ROWS = 200
const MAX_WRAPPED_CHARS = 20_000
const TERMINAL_HTTP_URL_MAX_LENGTH = 2048

const PROSE_URL_TERMINATOR_SOURCE = String.raw`(?![\0-\x7f])[\p{Ps}\p{Pe}\p{Pi}\p{Pf}\p{Z}\u3001\u3002\uFF0C\uFF0E\uFF01\uFF1F\uFF1A\uFF1B\uFF61\uFF64\u2026\u2025\u2014]`
const NOT_PROSE_URL_TERMINATOR = `(?!${PROSE_URL_TERMINATOR_SOURCE})`
const IPV6_HTTP_HOST_SOURCE = String.raw`(?:(?:${NOT_PROSE_URL_TERMINATOR}[^\s"'!*(){}|\\^<>\x60\/?#\[\]])*@)?\[[\dA-Fa-f:.]+\]`
const IPV6_HTTP_AUTHORITY = new RegExp(String.raw`^https?:\/\/${IPV6_HTTP_HOST_SOURCE}`, 'iu')
const PROSE_URL_TERMINATOR = new RegExp(PROSE_URL_TERMINATOR_SOURCE, 'u')

const ABS_PATH_SOURCE = String.raw`/(?:[A-Za-z0-9._-]+/)+[A-Za-z0-9._-]+`
const REL_PATH_SOURCE = String.raw`(?:\.\.?/)+(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+|(?:[A-Za-z0-9._-]+/)+[A-Za-z0-9._-]+`
const PATH_REGEX = new RegExp(
  String.raw`(^|[\s"'(\[<,:;=])((?:${ABS_PATH_SOURCE})|(?:${REL_PATH_SOURCE}))(?::(\d+)(?::(\d+))?)?`,
  'g',
)
const HAS_EXT_REGEX = /\.[A-Za-z0-9]{1,12}$/
const HAS_ALPHA_REGEX = /[A-Za-z]/

export interface ParsedHttpLink {
  url: string
  startIndex: number
  endIndex: number
}

export interface ParsedPathLink {
  path: string
  line?: number
  column?: number
  startIndex: number
  endIndex: number
}

export interface TerminalLinkProviderOptions {
  onOpenPath?: (link: ParsedPathLink) => void
  onHoverLink?: (hint: string | null) => void
}

export function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
}

export function terminalLinkHint(): string {
  return isMacPlatform() ? '⌘+点击打开' : 'Ctrl+点击打开'
}

export function openExternalUrl(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

function isProseUrlTerminator(char: string): boolean {
  return PROSE_URL_TERMINATOR.test(char)
}

function isAsciiWhitespace(code: number): boolean {
  return code === 9 || code === 10 || code === 11 || code === 12 || code === 13 || code === 32
}

function isAsciiWordCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    code === 95 ||
    (code >= 97 && code <= 122)
  )
}

function isBodyTerminator(code: number): boolean {
  return (
    (code > 0x7f && isProseUrlTerminator(String.fromCharCode(code))) ||
    isAsciiWhitespace(code) ||
    code === 0x22 ||
    code === 0x27 ||
    code === 0x21 ||
    code === 0x2a ||
    code === 0x28 ||
    code === 0x29 ||
    code === 0x7b ||
    code === 0x7d ||
    code === 0x7c ||
    code === 0x5c ||
    code === 0x5e ||
    code === 0x3c ||
    code === 0x3e ||
    code === 0x60
  )
}

function isTrailingPunctuation(code: number): boolean {
  return (
    isAsciiWhitespace(code) ||
    code === 0x22 ||
    code === 0x27 ||
    code === 0x3a ||
    code === 0x2c ||
    code === 0x2e ||
    code === 0x21 ||
    code === 0x3f ||
    code === 0x7b ||
    code === 0x7d ||
    code === 0x7c ||
    code === 0x5c ||
    code === 0x5e ||
    code === 0x7e ||
    code === 0x5b ||
    code === 0x5d ||
    code === 0x28 ||
    code === 0x29 ||
    code === 0x3c ||
    code === 0x3e ||
    code === 0x60
  )
}

function findNextSchemeIndex(lineText: string, searchStart: number): number {
  const relativeIndex = lineText.slice(searchStart).search(/https?:\/\//i)
  return relativeIndex === -1 ? -1 : searchStart + relativeIndex
}

function hasWordBoundary(lineText: string, startIndex: number): boolean {
  return startIndex === 0 || !isAsciiWordCode(lineText.charCodeAt(startIndex - 1))
}

function findCandidateEnd(lineText: string, startIndex: number): number {
  const scanEnd = Math.min(lineText.length, startIndex + TERMINAL_HTTP_URL_MAX_LENGTH + 1)
  for (let index = startIndex; index < scanEnd; index += 1) {
    if (isBodyTerminator(lineText.charCodeAt(index))) return index
  }
  return scanEnd
}

function trimTrailingPunctuation(lineText: string, startIndex: number, rawEndIndex: number): number {
  const minEndIndex =
    startIndex +
    (IPV6_HTTP_AUTHORITY.exec(lineText.slice(startIndex, rawEndIndex))?.[0].length ?? 0)
  let endIndex = rawEndIndex
  while (endIndex > minEndIndex && isTrailingPunctuation(lineText.charCodeAt(endIndex - 1))) {
    endIndex -= 1
  }
  return endIndex
}

function* iterateHttpCandidates(
  lineText: string,
): Generator<{ url: string; startIndex: number; endIndex: number }> {
  let searchStart = 0
  while (searchStart < lineText.length) {
    const startIndex = findNextSchemeIndex(lineText, searchStart)
    if (startIndex === -1) return
    if (!hasWordBoundary(lineText, startIndex)) {
      searchStart = startIndex + 1
      continue
    }
    const rawEndIndex = findCandidateEnd(lineText, startIndex)
    const endIndex = trimTrailingPunctuation(lineText, startIndex, rawEndIndex)
    searchStart = Math.max(rawEndIndex, startIndex + 1)
    if (endIndex <= startIndex || rawEndIndex - startIndex > TERMINAL_HTTP_URL_MAX_LENGTH) continue
    yield { url: lineText.slice(startIndex, endIndex), startIndex, endIndex }
  }
}

export function extractTerminalHttpLinks(lineText: string): ParsedHttpLink[] {
  const links: ParsedHttpLink[] = []
  for (const candidate of iterateHttpCandidates(lineText)) {
    let parsed: URL
    try {
      parsed = new URL(candidate.url)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
    links.push({
      url: parsed.toString(),
      startIndex: candidate.startIndex,
      endIndex: candidate.endIndex,
    })
  }
  return links
}

function isLikelyFilePath(candidate: string): boolean {
  if (candidate.startsWith('/')) return true
  if (candidate.startsWith('./') || candidate.startsWith('../')) return HAS_ALPHA_REGEX.test(candidate)
  if (!HAS_ALPHA_REGEX.test(candidate)) return false
  const slashCount = (candidate.match(/\//g) ?? []).length
  return HAS_EXT_REGEX.test(candidate) || slashCount >= 2
}

export function extractTerminalPathLinks(
  lineText: string,
  occupied: Array<{ startIndex: number; endIndex: number }> = [],
): ParsedPathLink[] {
  const links: ParsedPathLink[] = []
  PATH_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PATH_REGEX.exec(lineText)) !== null) {
    const prefix = match[1] ?? ''
    const rawPath = match[2] ?? ''
    const lineStr = match[3]
    const colStr = match[4]
    if (!isLikelyFilePath(rawPath)) continue

    const startIndex = match.index + prefix.length
    const suffixLen = (lineStr ? `:${lineStr}`.length : 0) + (colStr ? `:${colStr}`.length : 0)
    const endIndex = startIndex + rawPath.length + suffixLen
    const overlaps = occupied.some((span) => startIndex < span.endIndex && endIndex > span.startIndex)
    if (overlaps) continue

    links.push({
      path: rawPath,
      ...(lineStr ? { line: Number(lineStr) } : {}),
      ...(colStr ? { column: Number(colStr) } : {}),
      startIndex,
      endIndex,
    })
  }
  return links
}

interface LogicalRow {
  y: number
  text: string
  columns: number[]
  startIndex: number
}

function readRow(line: IBufferLine): { text: string; columns: number[] } {
  let text = ''
  const columns: number[] = []
  let endColumn = 0
  for (let x = 0; x < line.length; x += 1) {
    const cell = line.getCell(x)
    if (!cell) break
    const width = cell.getWidth()
    if (width === 0) continue
    const chars = cell.getChars() || ' '
    text += chars
    for (let index = 0; index < chars.length; index += 1) columns.push(x)
    endColumn = x + Math.max(width, 1)
  }
  columns.push(endColumn)
  return { text, columns }
}

function buildLogicalLine(terminal: Terminal, bufferLineNumber: number): LogicalRow[] | null {
  const buffer = terminal.buffer.active
  const y = bufferLineNumber - 1
  if (!buffer.getLine(y)) return null

  let startY = y
  while (startY > 0 && buffer.getLine(startY)?.isWrapped) {
    if (y - startY >= MAX_WRAPPED_ROWS) return null
    startY -= 1
  }
  let endY = y
  while (buffer.getLine(endY + 1)?.isWrapped) {
    if (endY - y >= MAX_WRAPPED_ROWS) return null
    endY += 1
  }

  const rows: LogicalRow[] = []
  let textLength = 0
  for (let rowY = startY; rowY <= endY; rowY += 1) {
    const line = buffer.getLine(rowY)
    if (!line) return null
    const { text, columns } = readRow(line)
    if (textLength + text.length > MAX_WRAPPED_CHARS) return null
    rows.push({ y: rowY + 1, text, columns, startIndex: textLength })
    textLength += text.length
  }
  return rows
}

function toPosition(rows: LogicalRow[], index: number): { row: LogicalRow; x: number } | null {
  for (const row of rows) {
    const rowEnd = row.startIndex + row.text.length
    if (index < row.startIndex || index >= rowEnd) continue
    const local = Math.min(index - row.startIndex, row.columns.length - 1)
    return { row, x: (row.columns[local] ?? 0) + 1 }
  }
  return null
}

function lastColumn(row: LogicalRow): number {
  const column = row.columns[Math.max(0, row.text.length - 1)] ?? 0
  return column + 1
}

export function createTerminalLinkProvider(
  terminal: Terminal,
  options: TerminalLinkProviderOptions = {},
): ILinkProvider {
  const { onOpenPath, onHoverLink } = options

  return {
    provideLinks(bufferLineNumber, callback) {
      const rows = buildLogicalLine(terminal, bufferLineNumber)
      if (!rows) {
        callback(undefined)
        return
      }
      const text = rows.map((row) => row.text).join('')
      const hasHttp = /https?:\/\//i.test(text)
      const hasSlash = onOpenPath !== undefined && text.includes('/')
      if (!hasHttp && !hasSlash) {
        callback(undefined)
        return
      }
      const current = rows.find((row) => row.y === bufferLineNumber)
      if (!current) {
        callback(undefined)
        return
      }

      const links: ILink[] = []
      const httpLinks = hasHttp ? extractTerminalHttpLinks(text) : []

      const addSpanLink = (
        startIndex: number,
        endIndex: number,
        linkText: string,
        label: string,
        onActivate: () => void,
      ): void => {
        if (endIndex <= startIndex) return
        const start = toPosition(rows, startIndex)
        const end = toPosition(rows, endIndex - 1)
        if (!start || !end) return
        if (bufferLineNumber < start.row.y || bufferLineNumber > end.row.y) return
        const x1 = bufferLineNumber === start.row.y ? start.x : 1
        const x2 = bufferLineNumber === end.row.y ? end.x : lastColumn(current)
        if (x2 < x1) return
        links.push({
          text: linkText,
          range: { start: { x: x1, y: bufferLineNumber }, end: { x: x2, y: bufferLineNumber } },
          activate: (event) => {
            if (!event.metaKey && !event.ctrlKey) return
            event.preventDefault()
            onActivate()
          },
          hover: () => onHoverLink?.(`${label} (${terminalLinkHint()})`),
          leave: () => onHoverLink?.(null),
        })
      }

      for (const parsed of httpLinks) {
        addSpanLink(parsed.startIndex, parsed.endIndex, parsed.url, parsed.url, () =>
          openExternalUrl(parsed.url),
        )
      }
      if (hasSlash && onOpenPath) {
        for (const parsed of extractTerminalPathLinks(text, httpLinks)) {
          addSpanLink(parsed.startIndex, parsed.endIndex, parsed.path, parsed.path, () =>
            onOpenPath(parsed),
          )
        }
      }

      callback(links.length > 0 ? links : undefined)
    },
  }
}
