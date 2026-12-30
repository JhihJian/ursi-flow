import type { ReactNode } from 'react'

export interface MarkdownViewProps {
  content: string
  currentFile?: string
  onOpenRelative?: (targetPath: string) => void
}

function resolveRelativePath(currentFile: string, target: string): string {
  const cleanTarget = target.split('#', 1)[0].split('?', 1)[0]
  if (!cleanTarget) return currentFile
  const baseParts = currentFile.split('/').slice(0, -1)
  const rawParts = cleanTarget.startsWith('/') ? [] : baseParts
  for (const part of cleanTarget.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') rawParts.pop()
    else rawParts.push(part)
  }
  return rawParts.join('/')
}

function renderInline(
  text: string,
  currentFile: string,
  onOpenRelative?: (targetPath: string) => void,
): ReactNode[] {
  const nodes: ReactNode[] = []
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let key = 0

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }
    const token = match[0]
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code key={key++} className="wl-inline-code">
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('[')) {
      const sep = token.indexOf('](')
      const label = token.slice(1, sep)
      const rawHref = token.slice(sep + 2, -1).trim().split(/\s+/)[0]
      const isExternal = /^(https?:|mailto:|tel:)/i.test(rawHref)
      const isMd = !isExternal && !rawHref.startsWith('#') && rawHref.split('#')[0].toLowerCase().endsWith('.md')

      if (isMd && onOpenRelative) {
        const resolved = resolveRelativePath(currentFile, rawHref)
        nodes.push(
          <button
            key={key++}
            type="button"
            className="wl-md-link"
            onClick={() => onOpenRelative(resolved)}
            title={resolved}
          >
            {label}
          </button>,
        )
      } else if (isExternal) {
        nodes.push(
          <a key={key++} className="wl-md-link" href={rawHref} target="_blank" rel="noreferrer">
            {label}
          </a>,
        )
      } else {
        nodes.push(
          <span key={key++} className="wl-md-link-static" title={rawHref}>
            {label}
          </span>,
        )
      }
    }
    lastIndex = match.index + token.length
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes
}

export function MarkdownView({
  content,
  currentFile = 'OUTLINE.md',
  onOpenRelative,
}: MarkdownViewProps) {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const blocks: ReactNode[] = []
  let i = 0
  let key = 0

  while (i < lines.length) {
    const line = lines[i]

    // Fenced code block
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      const marker = fence[1]
      const lang = fence[2].trim()
      const codeLines: string[] = []
      i++
      while (i < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[i])
        if (close && close[1][0] === marker[0] && close[1].length >= marker.length) {
          i++
          break
        }
        codeLines.push(lines[i])
        i++
      }
      blocks.push(
        <pre key={key++} className="wl-code-block" data-lang={lang || undefined}>
          <code>{codeLines.join('\n')}</code>
        </pre>,
      )
      continue
    }

    if (!line.trim()) {
      i++
      continue
    }

    // Heading
    const h = /^(#{1,4})\s+(.+)$/.exec(line)
    if (h) {
      const level = h[1].length
      const inner = renderInline(h[2], currentFile, onOpenRelative)
      if (level === 1) blocks.push(<h1 key={key++} className="wl-h1">{inner}</h1>)
      else if (level === 2) blocks.push(<h2 key={key++} className="wl-h2">{inner}</h2>)
      else if (level === 3) blocks.push(<h3 key={key++} className="wl-h3">{inner}</h3>)
      else blocks.push(<h4 key={key++} className="wl-h4">{inner}</h4>)
      i++
      continue
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''))
        i++
      }
      blocks.push(
        <blockquote key={key++} className="wl-quote">
          {quoteLines.map((ql, idx) => (
            <p key={idx}>{renderInline(ql, currentFile, onOpenRelative)}</p>
          ))}
        </blockquote>,
      )
      continue
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''))
        i++
      }
      blocks.push(
        <ul key={key++} className="wl-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, currentFile, onOpenRelative)}</li>
          ))}
        </ul>,
      )
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
        i++
      }
      blocks.push(
        <ol key={key++} className="wl-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, currentFile, onOpenRelative)}</li>
          ))}
        </ol>,
      )
      continue
    }

    // Horizontal rule
    if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      blocks.push(<hr key={key++} className="wl-hr" />)
      i++
      continue
    }

    // Paragraph
    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^ {0,3}(`{3,}|~{3,})/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i])
      i++
    }
    blocks.push(
      <p key={key++} className="wl-para">
        {renderInline(paraLines.join(' '), currentFile, onOpenRelative)}
      </p>,
    )
  }

  return <div className="wl-markdown">{blocks}</div>
}
