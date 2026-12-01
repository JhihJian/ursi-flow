import type { KbWordStats } from './types'

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g
const WORD_TOKEN_RE = /[A-Za-z0-9]+(?:[._/:@+-][A-Za-z0-9]+)*/g
const CLOSED_SVG_RE = /<svg\b[^>]*>[\s\S]*?<\/svg>/gi
const ANY_SVG_TAG_RE = /<\/?svg\b/i

export const DRAFT_SELECTION_PREFIX = 'draft:'

export function toDraftSelectionId(draftId: string): string {
  return `${DRAFT_SELECTION_PREFIX}${draftId}`
}

export function parseDraftSelectionId(selectionId: string | null | undefined): string | null {
  if (!selectionId || !selectionId.startsWith(DRAFT_SELECTION_PREFIX)) return null
  return selectionId.slice(DRAFT_SELECTION_PREFIX.length) || null
}

/**
 * 与服务端完全同构的混合字数与单 SVG 统计逻辑：
 * - `<svg>...</svg>` 整块剥离，不计入字数
 * - 每个中日韩字符计 1 字
 * - 连续英文/数字词元计 1 字
 */
export function countCardWords(markdownText: string): KbWordStats {
  let svgCount = 0
  const withoutSvg = markdownText.replace(CLOSED_SVG_RE, () => {
    svgCount += 1
    return ' '
  })
  const hasUnclosedSvg = ANY_SVG_TAG_RE.test(withoutSvg)

  const cjkMatches = withoutSvg.match(CJK_CHAR_RE)
  const cjkChars = cjkMatches ? cjkMatches.length : 0

  const nonCjk = withoutSvg.replace(CJK_CHAR_RE, ' ')
  const wordMatches = nonCjk.match(WORD_TOKEN_RE)
  const wordTokens = wordMatches ? wordMatches.length : 0

  return {
    total: cjkChars + wordTokens,
    cjkChars,
    wordTokens,
    svgCount,
    hasUnclosedSvg,
  }
}

export function countInlineWords(text: string): number {
  const cjkMatches = text.match(CJK_CHAR_RE)
  const cjkChars = cjkMatches ? cjkMatches.length : 0
  const nonCjk = text.replace(CJK_CHAR_RE, ' ')
  const wordMatches = nonCjk.match(WORD_TOKEN_RE)
  const wordTokens = wordMatches ? wordMatches.length : 0
  return cjkChars + wordTokens
}

/**
 * 清理内联 SVG 中的危险脚本与事件处理器，保证安全渲染矢量图。
 */
export function sanitizeSvgMarkup(rawSvg: string): string {
  return rawSvg
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:href|xlink:href)\s*=\s*(?:"javascript:[^"]*"|'javascript:[^']*')/gi, '')
}

export const SAMPLE_SVG_TEMPLATE = `<svg viewBox="0 0 420 96" width="100%" height="96" xmlns="http://www.w3.org/2000/svg">
  <rect x="8" y="24" width="110" height="48" fill="#fafafa" stroke="#171717" stroke-width="1.2"/>
  <text x="63" y="52" text-anchor="middle" font-size="12" fill="#171717">输入前提</text>
  <line x1="118" y1="48" x2="154" y2="48" stroke="#171717" stroke-width="1.2"/>
  <rect x="154" y="24" width="112" height="48" fill="#ffffff" stroke="#171717" stroke-width="1.2"/>
  <text x="210" y="52" text-anchor="middle" font-size="12" fill="#171717">核心机制判决</text>
  <line x1="266" y1="48" x2="302" y2="48" stroke="#171717" stroke-width="1.2"/>
  <rect x="302" y="24" width="110" height="48" fill="#fafafa" stroke="#171717" stroke-width="1.2"/>
  <text x="357" y="52" text-anchor="middle" font-size="12" fill="#171717">可观测结果</text>
</svg>`

export function parseCommaList(raw: string): string[] {
  return raw
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}
