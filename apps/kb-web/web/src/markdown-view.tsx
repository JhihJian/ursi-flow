import type { ReactNode } from 'react'
import { sanitizeSvgMarkup } from './card-utils'

const SVG_SPLIT_RE = /(<svg\b[^>]*>[\s\S]*?<\/svg>)/gi
const INLINE_TOKEN_RE = /(\[\[[^\]]+\]\]|`[^`]+`|\*\*[^*]+\*\*)/g

function renderInlineSegments(
  text: string,
  onClickRef?: (cardId: string) => void,
): ReactNode[] {
  const parts = text.split(INLINE_TOKEN_RE)
  return parts.map((part, idx) => {
    if (!part) return null
    if (part.startsWith('[[') && part.endsWith(']]')) {
      const refId = part.slice(2, -2).trim()
      return (
        <button
          key={idx}
          type="button"
          className="kb-inline-ref kb-mono"
          title={`跳转到卡片 ${refId}`}
          onClick={() => onClickRef?.(refId)}
        >
          [[{refId}]]
        </button>
      )
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return (
        <code key={idx} className="kb-inline-code kb-mono">
          {part.slice(1, -1)}
        </code>
      )
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>
    }
    return <span key={idx}>{part}</span>
  })
}

function renderMarkdownParagraphs(
  block: string,
  keyPrefix: string,
  onClickRef?: (cardId: string) => void,
): ReactNode[] {
  const lines = block.replace(/\r\n/g, '\n').split('\n')
  const nodes: ReactNode[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    if (trimmed.startsWith('```')) {
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!)
        i += 1
      }
      if (i < lines.length) i += 1
      nodes.push(
        <pre key={`${keyPrefix}-code-${i}`} className="kb-code-block kb-mono">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      )
      continue
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^[-*]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*]\s+/, ''))
        i += 1
      }
      nodes.push(
        <ul key={`${keyPrefix}-ul-${i}`} className="kb-md-list">
          {items.map((item, j) => (
            <li key={j}>{renderInlineSegments(item, onClickRef)}</li>
          ))}
        </ul>,
      )
      continue
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^\d+\.\s+/, ''))
        i += 1
      }
      nodes.push(
        <ol key={`${keyPrefix}-ol-${i}`} className="kb-md-list">
          {items.map((item, j) => (
            <li key={j}>{renderInlineSegments(item, onClickRef)}</li>
          ))}
        </ol>,
      )
      continue
    }

    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !lines[i]!.trim().startsWith('```') &&
      !/^[-*]\s+/.test(lines[i]!.trim()) &&
      !/^\d+\.\s+/.test(lines[i]!.trim())
    ) {
      paraLines.push(lines[i]!.trim())
      i += 1
    }
    nodes.push(
      <p key={`${keyPrefix}-p-${i}`} className="kb-md-para">
        {renderInlineSegments(paraLines.join(' '), onClickRef)}
      </p>,
    )
  }

  return nodes
}

export function KbCardContentRenderer({
  content,
  onSelectCard,
}: {
  content: string
  onSelectCard?: (cardId: string) => void
}) {
  if (!content.trim()) {
    return <div className="kb-empty-hint">（暂无正文内容）</div>
  }

  const segments = content.split(SVG_SPLIT_RE)

  return (
    <div className="kb-rendered-body">
      {segments.map((seg, idx) => {
        if (!seg.trim()) return null
        if (/^<svg\b/i.test(seg.trim())) {
          const cleanSvg = sanitizeSvgMarkup(seg)
          return (
            <figure key={`svg-${idx}`} className="kb-svg-figure" data-testid="kb-svg-figure">
              <div
                className="kb-svg-canvas"
                dangerouslySetInnerHTML={{ __html: cleanSvg }}
              />
              <figcaption className="kb-svg-caption kb-mono">
                矢量示意图（SVG · 豁免正文字数统计）
              </figcaption>
            </figure>
          )
        }
        return (
          <div key={`txt-${idx}`} className="kb-text-segment">
            {renderMarkdownParagraphs(seg, `seg-${idx}`, onSelectCard)}
          </div>
        )
      })}
    </div>
  )
}
