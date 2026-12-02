import createDOMPurify from 'dompurify'
import { Marked } from 'marked'
import markedCjkFriendly from 'marked-cjk-friendly'
import type { CardDetailResponse, CardRefPreview } from './types'

const SVG_SLOT_HTML = '<div data-kb-svg-slot="0"></div>'

const HTML_FORBID_TAGS = ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'select']
const SVG_FORBID_TAGS = ['script', 'foreignObject', 'iframe', 'object', 'embed', 'audio', 'video']
const FORBID_ATTR = [
  'onload',
  'onerror',
  'onclick',
  'ondblclick',
  'onmousedown',
  'onmouseup',
  'onmouseover',
  'onmouseenter',
  'onmouseleave',
  'onfocus',
  'onblur',
  'onchange',
  'onsubmit',
  'onkeydown',
  'onkeyup',
  'onkeypress',
]

function getPurifier() {
  if (typeof window !== 'undefined' && typeof createDOMPurify === 'function') {
    const maybe = createDOMPurify as unknown as {
      sanitize?: (dirty: string, cfg?: Record<string, unknown>) => string
    }
    if (typeof maybe.sanitize === 'function') {
      return maybe as { sanitize: (dirty: string, cfg?: Record<string, unknown>) => string }
    }
    return createDOMPurify(window)
  }
  return createDOMPurify as unknown as {
    sanitize: (dirty: string, cfg?: Record<string, unknown>) => string
  }
}

const wikilinkExtension = {
  name: 'wikilink',
  level: 'inline' as const,
  start(src: string) {
    return src.indexOf('[[')
  },
  tokenizer(src: string) {
    const match = /^\[\[([A-Za-z0-9_-]+)\]\]/.exec(src)
    if (!match) return undefined
    return {
      type: 'wikilink',
      raw: match[0],
      cardId: match[1],
    }
  },
  renderer(token: { cardId?: string }) {
    const id = escapeAttr(token.cardId ?? '')
    return `<a href="#kb-card/${id}" class="kb-wikilink" data-card-id="${id}">[[${id}]]</a>`
  },
}

function createMarkdownParser(): Marked {
  const parser = new Marked({ gfm: true, breaks: false })
  parser.use(markedCjkFriendly())
  parser.use({ extensions: [wikilinkExtension] })
  return parser
}

const markdownParser = createMarkdownParser()

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

interface ExtractedBody {
  markdown: string
  firstSvg: string | null
  droppedSvgCount: number
}

/**
 * 在不破坏代码块的前提下提取正文中的第一张内嵌 `<svg>...</svg>`，其余 `<svg>` 丢弃以满足单卡最多 1 张图约束。
 */
function extractInlineSvg(body: string): ExtractedBody {
  const lines = body.split('\n')
  let inFence = false
  let fenceMarker = ''
  const nonCodeChunks: Array<{ isCode: boolean; text: string }> = []
  let buffer: string[] = []

  const flush = (isCode: boolean) => {
    if (buffer.length > 0) {
      nonCodeChunks.push({ isCode, text: buffer.join('\n') })
      buffer = []
    }
  }

  for (const line of lines) {
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!inFence) {
        flush(false)
        inFence = true
        fenceMarker = marker
        buffer.push(line)
      } else if (marker === fenceMarker) {
        buffer.push(line)
        flush(true)
        inFence = false
        fenceMarker = ''
      } else {
        buffer.push(line)
      }
      continue
    }
    buffer.push(line)
  }
  flush(inFence)

  let firstSvg: string | null = null
  let totalSvgs = 0
  const svgRe = /<svg\b[\s\S]*?<\/svg>/gi

  const processed = nonCodeChunks
    .map((chunk) => {
      if (chunk.isCode) return chunk.text
      return chunk.text.replace(svgRe, (matched) => {
        totalSvgs += 1
        if (totalSvgs === 1) {
          firstSvg = matched
          return `\n\n${SVG_SLOT_HTML}\n\n`
        }
        return ''
      })
    })
    .join('\n')

  return {
    markdown: processed,
    firstSvg,
    droppedSvgCount: Math.max(0, totalSvgs - 1),
  }
}

export interface RenderedCardBody {
  html: string
  hasSvg: boolean
  droppedSvgCount: number
}

/**
 * 安全渲染知识卡 Markdown 正文、内联 `[[id]]` 跳转链接与最多 1 张内嵌 `<svg>`。
 */
export function renderSafeCardMarkdown(body: string): RenderedCardBody {
  const purifier = getPurifier()
  const { markdown, firstSvg, droppedSvgCount } = extractInlineSvg(body)

  const rawHtml = markdownParser.parse(markdown) as string
  let safeHtml = purifier.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ['data-card-id', 'data-kb-svg-slot'],
    FORBID_TAGS: HTML_FORBID_TAGS,
    FORBID_ATTR,
  })

  let hasSvg = false
  if (firstSvg) {
    const safeSvg = purifier.sanitize(firstSvg, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: SVG_FORBID_TAGS,
      FORBID_ATTR,
    })
    if (safeSvg.trim()) {
      hasSvg = true
      const wrappedSvg = `<figure class="kb-svg-figure">${safeSvg}</figure>`
      if (safeHtml.includes(SVG_SLOT_HTML)) {
        safeHtml = safeHtml.replace(SVG_SLOT_HTML, wrappedSvg)
      } else {
        safeHtml = `${safeHtml}\n${wrappedSvg}`
      }
    }
  }

  // 确保未命中任何 svg 的占位符不残留
  safeHtml = safeHtml.replace(SVG_SLOT_HTML, '')

  return {
    html: safeHtml,
    hasSvg,
    droppedSvgCount,
  }
}

export function resolveSupersededBy(
  cardSupersededBy?: string | null,
  linkSupersededBy?: string | CardRefPreview | null,
): { id: string; title?: string } | null {
  if (typeof cardSupersededBy === 'string' && cardSupersededBy.trim()) {
    const title =
      linkSupersededBy && typeof linkSupersededBy === 'object' && linkSupersededBy.id === cardSupersededBy
        ? linkSupersededBy.title
        : undefined
    return { id: cardSupersededBy.trim(), title }
  }
  if (typeof linkSupersededBy === 'string' && linkSupersededBy.trim()) {
    return { id: linkSupersededBy.trim() }
  }
  if (linkSupersededBy && typeof linkSupersededBy === 'object' && typeof linkSupersededBy.id === 'string') {
    return { id: linkSupersededBy.id, title: linkSupersededBy.title }
  }
  return null
}

export function formatCardAsMarkdown(detail: CardDetailResponse): string {
  if (detail.raw && detail.raw.trim()) {
    return detail.raw
  }
  const { card } = detail
  const lines = [
    '---',
    `id: ${JSON.stringify(card.id)}`,
    `title: ${JSON.stringify(card.title)}`,
    `created: ${JSON.stringify(card.created)}`,
  ]
  if (card.cues.length > 0) {
    lines.push(`cues: [${card.cues.map((c) => JSON.stringify(c)).join(', ')}]`)
  }
  if (card.refs.length > 0) {
    lines.push(`refs: [${card.refs.map((r) => JSON.stringify(r)).join(', ')}]`)
  }
  if (card.supersededBy) {
    lines.push(`supersededBy: ${JSON.stringify(card.supersededBy)}`)
  }
  lines.push('---', '', card.body)
  return lines.join('\n')
}
