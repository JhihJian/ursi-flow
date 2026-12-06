const DEFAULT_EX_TO_PX = 12
const DEFAULT_COLOR = '#1e1e1e'
const SVG_XMLNS = 'http://www.w3.org/2000/svg'

export type LatexCompileErrorCode = 'EMPTY_LATEX' | 'SYNTAX_ERROR' | 'INVALID_SVG_OUTPUT'

export class LatexCompileError extends Error {
  readonly code: LatexCompileErrorCode

  constructor(code: LatexCompileErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'LatexCompileError'
    this.code = code
  }
}

export interface CompileLatexOptions {
  /** 块级公式模式，默认 true。 */
  display?: boolean
  /** 1ex 换算为 px 的系数，默认 12。 */
  exToPx?: number
  /** 前景色，默认 '#1e1e1e'。 */
  color?: string
}

export interface CompiledFormulaSvg {
  /** 规范化后的原始 LaTeX 源码（trim 后保留内部格式）。 */
  latex: string
  /** 含明确 px 宽高与 xmlns 的纯路径 SVG 文本。 */
  svg: string
  /** `data:image/svg+xml;base64,...` 编码的 DataURL。 */
  dataUrl: string
  /** 换算后的画布固有宽度（px，> 0）。 */
  width: number
  /** 换算后的画布固有高度（px，> 0）。 */
  height: number
  mimeType: 'image/svg+xml'
}

type MathJaxRuntime = typeof import('./latex-mathjax.ts')

let runtimePromise: Promise<MathJaxRuntime> | null = null

function loadMathJaxRuntime(): Promise<MathJaxRuntime> {
  if (!runtimePromise) {
    runtimePromise = import('./latex-mathjax.ts').catch((error) => {
      runtimePromise = null
      throw error
    })
  }
  return runtimePromise
}

function resolvePositiveNumber(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }
  return fallback
}

function roundAndClampPx(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 1
  }
  return Math.max(1, Math.round(value * 100) / 100)
}

function parseLengthToPx(raw: string, exToPx: number): number | null {
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(ex|em|px)?$/i.exec(trimmed)
  if (!match) {
    return null
  }
  const numeric = Number(match[1])
  if (!Number.isFinite(numeric) || numeric < 0) {
    return null
  }
  const unit = (match[2] ?? 'px').toLowerCase()
  if (unit === 'ex') {
    return numeric * exToPx
  }
  if (unit === 'em') {
    return numeric * 2 * exToPx
  }
  return numeric
}

function parseViewBoxSize(viewBox: string): { width: number; height: number } | null {
  const parts = viewBox
    .trim()
    .split(/[\s,]+/)
    .map((part) => Number(part))
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return null
  }
  const width = parts[2]!
  const height = parts[3]!
  if (width <= 0 || height <= 0) {
    return null
  }
  return { width, height }
}

function resolveDimensions(
  rawWidth: string,
  rawHeight: string,
  viewBox: string,
  exToPx: number,
): { width: number; height: number } {
  let widthPx = parseLengthToPx(rawWidth, exToPx)
  let heightPx = parseLengthToPx(rawHeight, exToPx)
  const vb = parseViewBoxSize(viewBox)

  if (widthPx === null && heightPx !== null && vb) {
    widthPx = heightPx * (vb.width / vb.height)
  } else if (heightPx === null && widthPx !== null && vb) {
    heightPx = widthPx * (vb.height / vb.width)
  } else if (widthPx === null && heightPx === null && vb) {
    widthPx = vb.width
    heightPx = vb.height
  }

  if (widthPx === null || heightPx === null) {
    throw new LatexCompileError('INVALID_SVG_OUTPUT', '生成的 SVG 缺少有效尺寸信息')
  }

  return {
    width: roundAndClampPx(widthPx),
    height: roundAndClampPx(heightPx),
  }
}

function hasNonEmptyDefs(svg: string): boolean {
  if (!/<defs\b/i.test(svg)) {
    return false
  }
  const stripped = svg
    .replace(/<defs\b[^>]*\/\s*>/gi, '')
    .replace(/<defs\b[^>]*>\s*<\/defs>/gi, '')
  return /<defs\b/i.test(stripped)
}

const DANGEROUS_TAG_PATTERN = /<(?:a|script|foreignObject|iframe|image|feImage)\b/i
const DANGEROUS_ATTR_PATTERN = /(?:^|\s)(?:(?:xlink:)?href|src|on[a-z]+)\s*=/i
const CSS_RESOURCE_PATTERN = /(?:url|(?:-webkit-)?image-set|expression)\s*\(|@import\b/i
const XML_NAME_STICKY = /[a-zA-Z_][a-zA-Z0-9_.:-]*/y
const XML_SPACE_STICKY = /[ \t\r\n]+/y

const NAMED_HTML_ENTITIES: Record<string, string> = {
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  amp: '&',
}

function decodeCodePoint(raw: string, radix: number): string {
  const codePoint = Number.parseInt(raw, radix)
  if (
    !Number.isFinite(codePoint) ||
    codePoint <= 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return '\uFFFD'
  }
  return String.fromCodePoint(codePoint)
}

function decodeHtmlCharReferences(input: string): string {
  return input.replace(
    /&(?:#x([0-9a-fA-F]+);?|#(\d+);?|(quot|apos|lt|gt|amp);)/gi,
    (match, hex?: string, dec?: string, named?: string) => {
      if (hex !== undefined) {
        return decodeCodePoint(hex, 16)
      }
      if (dec !== undefined) {
        return decodeCodePoint(dec, 10)
      }
      if (named !== undefined) {
        return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match
      }
      return match
    },
  )
}

function decodeCssForInspection(input: string): string {
  return input
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\\(?:\r\n|[\r\n\f])/g, '')
    .replace(
      /\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([^\r\n\f0-9a-fA-F])/g,
      (_, hex?: string, escaped?: string) => {
        if (hex !== undefined) {
          return decodeCodePoint(hex, 16)
        }
        return escaped ?? ''
      },
    )
}

function matchSticky(pattern: RegExp, input: string, pos: number): string | null {
  pattern.lastIndex = pos
  const match = pattern.exec(input)
  return match ? match[0] : null
}

function hasMalformedXmlOrDangerousAttributes(svg: string): boolean {
  const stack: string[] = []
  let sawRoot = false
  let rootClosed = false
  let i = 0

  while (i < svg.length) {
    const lt = svg.indexOf('<', i)
    if (lt === -1) {
      if ((!sawRoot || rootClosed) && svg.slice(i).trim() !== '') {
        return true
      }
      break
    }

    const textBefore = svg.slice(i, lt)
    if ((!sawRoot || rootClosed) && textBefore.trim() !== '') {
      return true
    }

    if (svg.startsWith('<!--', lt)) {
      const commentEnd = svg.indexOf('-->', lt + 4)
      if (commentEnd === -1) {
        return true
      }
      i = commentEnd + 3
      continue
    }

    if (svg.startsWith('<!', lt) || svg.startsWith('<?', lt)) {
      return true
    }

    if (svg.startsWith('</', lt)) {
      let pos = lt + 2
      const tagName = matchSticky(XML_NAME_STICKY, svg, pos)
      if (!tagName) {
        return true
      }
      pos += tagName.length
      const ws = matchSticky(XML_SPACE_STICKY, svg, pos)
      if (ws) {
        pos += ws.length
      }
      if (svg[pos] !== '>') {
        return true
      }
      if (stack.length === 0 || stack.pop() !== tagName) {
        return true
      }
      if (stack.length === 0) {
        rootClosed = true
      }
      i = pos + 1
      continue
    }

    if (rootClosed) {
      return true
    }

    let pos = lt + 1
    const tagName = matchSticky(XML_NAME_STICKY, svg, pos)
    if (!tagName) {
      return true
    }
    pos += tagName.length

    if (!sawRoot) {
      if (tagName.toLowerCase() !== 'svg') {
        return true
      }
      sawRoot = true
    }

    const seenAttrs = new Set<string>()
    while (true) {
      const ws = matchSticky(XML_SPACE_STICKY, svg, pos)
      const wsCount = ws ? ws.length : 0
      pos += wsCount

      if (pos >= svg.length) {
        return true
      }
      if (svg[pos] === '>') {
        stack.push(tagName)
        pos += 1
        break
      }
      if (svg.startsWith('/>', pos)) {
        if (stack.length === 0) {
          rootClosed = true
        }
        pos += 2
        break
      }
      if (wsCount === 0) {
        return true
      }

      const attrName = matchSticky(XML_NAME_STICKY, svg, pos)
      if (!attrName) {
        return true
      }
      const attrLower = attrName.toLowerCase()
      if (seenAttrs.has(attrLower)) {
        return true
      }
      seenAttrs.add(attrLower)

      if (
        attrLower === 'href' ||
        attrLower === 'xlink:href' ||
        attrLower === 'src' ||
        attrLower === 'xml:base' ||
        /^on[a-z]+$/.test(attrLower)
      ) {
        return true
      }

      pos += attrName.length
      const preEqWs = matchSticky(XML_SPACE_STICKY, svg, pos)
      if (preEqWs) {
        pos += preEqWs.length
      }
      if (svg[pos] !== '=') {
        return true
      }
      pos += 1
      const postEqWs = matchSticky(XML_SPACE_STICKY, svg, pos)
      if (postEqWs) {
        pos += postEqWs.length
      }

      const quote = svg[pos]
      if (quote !== '"' && quote !== "'") {
        return true
      }
      pos += 1

      while (pos < svg.length && svg[pos] !== quote) {
        if (svg[pos] === '<') {
          return true
        }
        pos += 1
      }
      if (pos >= svg.length) {
        return true
      }
      pos += 1
    }

    i = pos
  }

  return !sawRoot || !rootClosed || stack.length !== 0
}

function hasExternalResourceReference(svg: string): boolean {
  if (DANGEROUS_TAG_PATTERN.test(svg)) {
    return true
  }
  if (DANGEROUS_ATTR_PATTERN.test(svg)) {
    return true
  }
  if (CSS_RESOURCE_PATTERN.test(svg)) {
    return true
  }
  const decodedCss = decodeCssForInspection(decodeHtmlCharReferences(svg))
  if (CSS_RESOURCE_PATTERN.test(decodedCss)) {
    return true
  }
  return false
}

function validateSvgOutput(svg: string): void {
  if (!svg || !/<svg\b/i.test(svg)) {
    throw new LatexCompileError('INVALID_SVG_OUTPUT', '生成的 SVG 输出无效')
  }
  if (/data-mml-node\s*=\s*["']merror["']/i.test(svg)) {
    throw new LatexCompileError('SYNTAX_ERROR', 'LaTeX 语法错误')
  }
  if (/<use\b/i.test(svg)) {
    throw new LatexCompileError('INVALID_SVG_OUTPUT', 'SVG 包含不允许的 <use> 引用')
  }
  if (hasNonEmptyDefs(svg)) {
    throw new LatexCompileError('INVALID_SVG_OUTPUT', 'SVG 包含不允许的非空 <defs> 定义')
  }
  if (hasExternalResourceReference(svg)) {
    throw new LatexCompileError('INVALID_SVG_OUTPUT', 'SVG 包含不允许的外部网络资源引用')
  }
  if (hasMalformedXmlOrDangerousAttributes(svg)) {
    throw new LatexCompileError('INVALID_SVG_OUTPUT', 'SVG 包含非法的 XML 属性或结构')
  }
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function setOrReplaceSvgAttribute(attrs: string, name: string, value: string): string {
  const escaped = escapeXmlAttribute(value)
  const attrPattern = new RegExp(`(\\s)${name}\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)`, 'i')
  if (attrPattern.test(attrs)) {
    return attrs.replace(attrPattern, `$1${name}="${escaped}"`)
  }
  return `${attrs} ${name}="${escaped}"`
}

function normalizeRootSvgAttributes(
  svg: string,
  width: number,
  height: number,
  color: string,
): string {
  const match = /^([\s\S]*?)<svg\b([^>]*)>/i.exec(svg)
  if (!match) {
    throw new LatexCompileError('INVALID_SVG_OUTPUT', '生成的 SVG 缺少根节点')
  }
  const prefix = match[1]!
  const rawAttrs = match[2]!
  const selfClosing = /\/\s*$/.test(rawAttrs)
  let attrs = selfClosing ? rawAttrs.replace(/\/\s*$/, '') : rawAttrs
  attrs = setOrReplaceSvgAttribute(attrs, 'xmlns', SVG_XMLNS)
  attrs = setOrReplaceSvgAttribute(attrs, 'width', String(width))
  attrs = setOrReplaceSvgAttribute(attrs, 'height', String(height))
  attrs = setOrReplaceSvgAttribute(attrs, 'color', color)

  const rest = svg.slice(match[0].length)
  return `${prefix}<svg${attrs}${selfClosing ? ' /' : ''}>${rest}`
}

function extractRootAttribute(svg: string, name: string): string {
  const match = /^[\s\S]*?<svg\b([^>]*)>/i.exec(svg)
  if (!match) {
    return ''
  }
  const attrs = match[1]!
  const attrPattern = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
  const attrMatch = attrPattern.exec(attrs)
  return attrMatch ? (attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? '') : ''
}

function encodeSvgToBase64DataUrl(svg: string): string {
  const bytes = new TextEncoder().encode(svg)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') {
    return error.message
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    const message = (error as { message: string }).message.trim()
    if (message !== '') {
      return message
    }
  }
  return 'LaTeX 语法错误'
}

export async function compileLatexToSvg(
  latex: string,
  options?: CompileLatexOptions,
): Promise<CompiledFormulaSvg> {
  const normalizedLatex = typeof latex === 'string' ? latex.trim() : ''
  if (normalizedLatex === '') {
    throw new LatexCompileError('EMPTY_LATEX', '请输入 LaTeX 公式')
  }

  const display = options?.display ?? true
  const exToPx = resolvePositiveNumber(options?.exToPx, DEFAULT_EX_TO_PX)
  const color =
    typeof options?.color === 'string' && options.color.trim() !== ''
      ? options.color.trim()
      : DEFAULT_COLOR

  const runtime = await loadMathJaxRuntime()

  let rendered: { svg: string; rawWidth: string; rawHeight: string; viewBox: string }
  try {
    rendered = runtime.renderTexToSvgNode(normalizedLatex, display)
  } catch (error) {
    if (error instanceof LatexCompileError) {
      throw error
    }
    throw new LatexCompileError('SYNTAX_ERROR', extractErrorMessage(error), { cause: error })
  }

  validateSvgOutput(rendered.svg)

  const rawWidth = rendered.rawWidth || extractRootAttribute(rendered.svg, 'width')
  const rawHeight = rendered.rawHeight || extractRootAttribute(rendered.svg, 'height')
  const viewBox = rendered.viewBox || extractRootAttribute(rendered.svg, 'viewBox')

  const { width, height } = resolveDimensions(rawWidth, rawHeight, viewBox, exToPx)
  const normalizedSvg = normalizeRootSvgAttributes(rendered.svg, width, height, color)
  const dataUrl = encodeSvgToBase64DataUrl(normalizedSvg)

  return {
    latex: normalizedLatex,
    svg: normalizedSvg,
    dataUrl,
    width,
    height,
    mimeType: 'image/svg+xml',
  }
}
