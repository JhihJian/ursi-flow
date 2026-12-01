import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { copyText } from '@ursi/clipboard'
import {
  computeBodyStartLine,
  parseMarkdownBlocks,
  parseUnifiedDiff,
  type KbMarkdownBlock,
} from './annotations'
import type {
  KbAnnotation,
  KbAnnotationType,
  KbCatalogItem,
  KbEntryKind,
} from './types'

interface SelectionPopoverState {
  x: number
  y: number
  quote: string
  lineStart: number
  lineEnd: number
  commenting: boolean
}

function renderInlineTokens(text: string): ReactNode[] {
  const out: ReactNode[] = []
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let key = 0

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index))
    }
    const token = match[0]!
    if (token.startsWith('`') && token.endsWith('`')) {
      out.push(
        <code key={`c-${key++}`} className="kb-inline-code">
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith('**') && token.endsWith('**')) {
      out.push(<strong key={`b-${key++}`}>{token.slice(2, -2)}</strong>)
    } else {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
      if (linkMatch) {
        out.push(
          <a
            key={`a-${key++}`}
            href={linkMatch[2]}
            target="_blank"
            rel="noreferrer"
            className="kb-inline-link"
          >
            {linkMatch[1]}
          </a>,
        )
      } else {
        out.push(token)
      }
    }
    lastIndex = pattern.lastIndex
  }

  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex))
  }
  return out
}

function CodeBlockView({ block }: { block: KbMarkdownBlock }) {
  const [copied, setCopied] = useState(false)
  const handleCopy = () => {
    void copyText(block.content).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1400)
    })
  }
  return (
    <div
      className="kb-md-code-wrap"
      data-line-start={block.startLine}
      data-line-end={block.endLine}
    >
      <div className="kb-md-code-bar">
        <span className="kb-md-code-lang">
          {block.lang || 'text'} · L{block.startLine}
          {block.endLine > block.startLine ? `-${block.endLine}` : ''}
        </span>
        <button type="button" className="kb-mini-btn" onClick={handleCopy}>
          {copied ? '已复制 ✓' : '复制'}
        </button>
      </div>
      <pre className="kb-md-pre">
        <code>{block.content}</code>
      </pre>
    </div>
  )
}

function TableBlockView({ block }: { block: KbMarkdownBlock }) {
  const rows = block.content
    .split('\n')
    .map((line) =>
      line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim()),
    )
  const head = rows[0] ?? []
  const isSep = rows[1]?.every((c) => /^:?-+:?$/.test(c))
  const bodyRows = isSep ? rows.slice(2) : rows.slice(1)

  return (
    <div
      className="kb-md-table-wrap"
      data-line-start={block.startLine}
      data-line-end={block.endLine}
    >
      <table className="kb-md-table">
        <thead>
          <tr>
            {head.map((cell, idx) => (
              <th key={idx}>{renderInlineTokens(cell)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {bodyRows.map((row, rIdx) => (
            <tr key={rIdx}>
              {row.map((cell, cIdx) => (
                <td key={cIdx}>{renderInlineTokens(cell)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function resolveLineRangeFromNode(
  node: Node | null,
  stopRoot: HTMLElement,
): { start: number; end: number } | null {
  let el: HTMLElement | null =
    node instanceof HTMLElement ? node : node?.parentElement ?? null
  while (el && el !== stopRoot) {
    const s = el.getAttribute('data-line-start')
    const e = el.getAttribute('data-line-end')
    if (s) {
      const startNum = Number(s)
      const endNum = e ? Number(e) : startNum
      if (Number.isFinite(startNum)) {
        return { start: startNum, end: Number.isFinite(endNum) ? endNum : startNum }
      }
    }
    el = el.parentElement
  }
  return null
}

function AnnotatableSurface({
  onAddAnnotation,
  children,
}: {
  onAddAnnotation: (input: {
    type: KbAnnotationType
    quote: string
    comment?: string
    lineStart: number
    lineEnd: number
  }) => void
  children: ReactNode
}) {
  const surfaceRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [popover, setPopover] = useState<SelectionPopoverState | null>(null)
  const [commentText, setCommentText] = useState('')

  const handleMouseUp = useCallback(() => {
    const root = surfaceRef.current
    if (!root) return
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return

    const range = sel.getRangeAt(0)
    if (!root.contains(range.commonAncestorContainer)) return
    if (popoverRef.current?.contains(range.commonAncestorContainer)) return
    // 忽略右侧章节大纲栏内的点击
    const ancestorEl =
      range.commonAncestorContainer instanceof HTMLElement
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement
    if (ancestorEl?.closest('.kb-outline-rail, .kb-book-nav')) return

    const quote = sel.toString().trim()
    if (!quote) return

    const startSpan = resolveLineRangeFromNode(range.startContainer, root)
    const endSpan = resolveLineRangeFromNode(range.endContainer, root)
    const lineStart = Math.min(startSpan?.start ?? 1, endSpan?.start ?? startSpan?.start ?? 1)
    const lineEnd = Math.max(endSpan?.end ?? lineStart, startSpan?.end ?? lineStart)

    const rootRect = root.getBoundingClientRect()
    const rangeRect = range.getBoundingClientRect()
    const rawX = rangeRect.left - rootRect.left
    const rawY = rangeRect.top - rootRect.top + root.scrollTop - 38

    setCommentText('')
    setPopover({
      x: Math.max(8, Math.min(rawX, Math.max(8, rootRect.width - 280))),
      y: Math.max(6, rawY),
      quote: quote.length > 260 ? `${quote.slice(0, 260)}…` : quote,
      lineStart,
      lineEnd,
      commenting: false,
    })
  }, [])

  useEffect(() => {
    if (!popover) return
    const onDocDown = (e: MouseEvent) => {
      if (popoverRef.current?.contains(e.target as Node)) return
      setPopover(null)
    }
    document.addEventListener('mousedown', onDocDown)
    return () => document.removeEventListener('mousedown', onDocDown)
  }, [popover])

  const submitRedline = () => {
    if (!popover) return
    onAddAnnotation({
      type: 'DELETION',
      quote: popover.quote,
      lineStart: popover.lineStart,
      lineEnd: popover.lineEnd,
    })
    window.getSelection()?.removeAllRanges()
    setPopover(null)
  }

  const submitComment = () => {
    if (!popover || !commentText.trim()) return
    onAddAnnotation({
      type: 'COMMENT',
      quote: popover.quote,
      comment: commentText.trim(),
      lineStart: popover.lineStart,
      lineEnd: popover.lineEnd,
    })
    window.getSelection()?.removeAllRanges()
    setPopover(null)
    setCommentText('')
  }

  return (
    <div className="kb-annotatable-surface" ref={surfaceRef} onMouseUp={handleMouseUp}>
      {children}
      {popover ? (
        <div
          ref={popoverRef}
          className="kb-selection-toolbar"
          style={{ left: `${popover.x}px`, top: `${popover.y}px` }}
        >
          {!popover.commenting ? (
            <div className="kb-selection-actions">
              <span className="kb-selection-loc">
                L{popover.lineStart}
                {popover.lineEnd > popover.lineStart ? `-${popover.lineEnd}` : ''}
              </span>
              <button
                type="button"
                className="kb-sel-btn is-redline"
                title="标记删除此段表述（Redline）"
                onClick={submitRedline}
              >
                划掉 Redline
              </button>
              <button
                type="button"
                className="kb-sel-btn"
                title="针对选中内容添加修改批注"
                onClick={() => setPopover({ ...popover, commenting: true })}
              >
                + 批注 Comment
              </button>
            </div>
          ) : (
            <div className="kb-selection-composer">
              <div className="kb-selection-quote">“{popover.quote}”</div>
              <input
                type="text"
                className="kb-selection-input"
                placeholder="输入修改说明（回车保存，Esc 取消）…"
                autoFocus
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    e.stopPropagation()
                    submitComment()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    setPopover(null)
                  }
                }}
              />
              <div className="kb-selection-composer-foot">
                <button
                  type="button"
                  className="kb-mini-btn"
                  onClick={() => setPopover(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="kb-primary-btn"
                  disabled={!commentText.trim()}
                  onClick={submitComment}
                >
                  添加批注
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}

export function KbRenderedMarkdownView({
  entryPath,
  kind,
  raw,
  body,
  annotations,
  siblingNav,
  onNavigateEntry,
  onAddAnnotation,
}: {
  entryPath: string
  kind: KbEntryKind
  raw: string
  body: string
  annotations: KbAnnotation[]
  siblingNav?: {
    indexEntry: KbCatalogItem | null
    prevEntry: KbCatalogItem | null
    nextEntry: KbCatalogItem | null
  }
  onNavigateEntry?: (entry: KbCatalogItem) => void
  onAddAnnotation: (input: {
    type: KbAnnotationType
    quote: string
    comment?: string
    lineStart: number
    lineEnd: number
  }) => void
}) {
  const articleContainerRef = useRef<HTMLDivElement>(null)
  const [copiedAnchor, setCopiedAnchor] = useState<string | null>(null)

  const blocks = useMemo(() => {
    const startLine = computeBodyStartLine(raw)
    return parseMarkdownBlocks(body, startLine)
  }, [raw, body])

  const outlineItems = useMemo(
    () =>
      blocks.filter(
        (b) => b.kind === 'heading' && (b.level === 2 || b.level === 3),
      ),
    [blocks],
  )

  const showOutline = kind === 'article' || outlineItems.length >= 2

  const blockHasAnnotation = useCallback(
    (block: KbMarkdownBlock) =>
      annotations.filter(
        (a) => a.lineStart <= block.endLine && a.lineEnd >= block.startLine,
      ),
    [annotations],
  )

  const handleJumpToBlock = (blockId: string) => {
    const el = articleContainerRef.current?.querySelector(`[data-block-id="${blockId}"]`)
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  const handleCopySectionRef = (heading: string, blockId: string) => {
    const refText = `${entryPath}#${heading}`
    void copyText(refText).then(() => {
      setCopiedAnchor(blockId)
      setTimeout(() => setCopiedAnchor((cur) => (cur === blockId ? null : cur)), 1400)
    })
  }

  const hasBookNav = Boolean(
    siblingNav && (siblingNav.prevEntry || siblingNav.nextEntry || siblingNav.indexEntry),
  )

  return (
    <AnnotatableSurface onAddAnnotation={onAddAnnotation}>
      <div className="kb-annotate-hint">
        提示：直接用鼠标框选任意句子即可标记「划掉 Redline」或添加「行内批注」；长文可点击右侧章节大纲定位或复制 <code>path#章节</code> 切片引用。
      </div>
      <div className="kb-reading-layout" ref={articleContainerRef}>
        <div className="kb-markdown-article">
          {blocks.length === 0 ? (
            <div className="kb-empty-note">（正文为空）</div>
          ) : (
            blocks.map((block) => {
              const matched = blockHasAnnotation(block)
              const hasRedline = matched.some((m) => m.type === 'DELETION')
              const hasComment = matched.some((m) => m.type === 'COMMENT')
              const cls = [
                'kb-md-block',
                hasRedline ? 'has-redline' : '',
                hasComment ? 'has-comment' : '',
              ]
                .filter(Boolean)
                .join(' ')

              if (block.kind === 'code') {
                return (
                  <div key={block.id} className={cls} data-block-id={block.id}>
                    <CodeBlockView block={block} />
                  </div>
                )
              }
              if (block.kind === 'table') {
                return (
                  <div key={block.id} className={cls} data-block-id={block.id}>
                    <TableBlockView block={block} />
                  </div>
                )
              }
              if (block.kind === 'hr') {
                return <hr key={block.id} className="kb-md-hr" data-block-id={block.id} />
              }
              if (block.kind === 'heading') {
                const Tag = (`h${Math.min(Math.max(block.level ?? 2, 1), 4)}` as
                  | 'h1'
                  | 'h2'
                  | 'h3'
                  | 'h4')
                return (
                  <Tag
                    key={block.id}
                    data-block-id={block.id}
                    className={`${cls} kb-md-h${block.level ?? 2}`}
                    data-line-start={block.startLine}
                    data-line-end={block.endLine}
                  >
                    <span>{renderInlineTokens(block.content)}</span>
                    {(block.level === 2 || block.level === 3) ? (
                      <button
                        type="button"
                        className="kb-heading-ref-btn"
                        title={`复制章节切片引用：${entryPath}#${block.content}`}
                        onClick={() => handleCopySectionRef(block.content, block.id)}
                      >
                        {copiedAnchor === block.id ? '已复制引用 ✓' : '#切片引用'}
                      </button>
                    ) : null}
                  </Tag>
                )
              }
              if (block.kind === 'blockquote') {
                return (
                  <blockquote
                    key={block.id}
                    data-block-id={block.id}
                    className={`${cls} kb-md-quote`}
                    data-line-start={block.startLine}
                    data-line-end={block.endLine}
                  >
                    {renderInlineTokens(block.content)}
                  </blockquote>
                )
              }
              if (block.kind === 'list') {
                const items = block.content.split('\n')
                const ordered = /^\s*\d+\.\s+/.test(items[0] ?? '')
                const ListTag = ordered ? 'ol' : 'ul'
                return (
                  <ListTag
                    key={block.id}
                    data-block-id={block.id}
                    className={`${cls} kb-md-list`}
                    data-line-start={block.startLine}
                    data-line-end={block.endLine}
                  >
                    {items.map((item, idx) => {
                      const lineNo = block.startLine + idx
                      const cleanItem = item.replace(/^(\s*[-*+]|\s*\d+\.)\s+/, '')
                      return (
                        <li key={idx} data-line-start={lineNo} data-line-end={lineNo}>
                          {renderInlineTokens(cleanItem)}
                        </li>
                      )
                    })}
                  </ListTag>
                )
              }
              return (
                <p
                  key={block.id}
                  data-block-id={block.id}
                  className={`${cls} kb-md-p`}
                  data-line-start={block.startLine}
                  data-line-end={block.endLine}
                >
                  {renderInlineTokens(block.content)}
                </p>
              )
            })
          )}

          {/* 同专题上下章与总纲连读导航 */}
          {hasBookNav && siblingNav && onNavigateEntry ? (
            <nav className="kb-book-nav" aria-label="同专题连读导航">
              <div className="kb-book-nav-slot">
                {siblingNav.prevEntry ? (
                  <button
                    type="button"
                    className="kb-book-nav-btn"
                    onClick={() => onNavigateEntry(siblingNav.prevEntry!)}
                  >
                    <span className="kb-book-nav-dir">← 上一篇</span>
                    <span className="kb-book-nav-title">{siblingNav.prevEntry.title}</span>
                  </button>
                ) : null}
              </div>
              <div className="kb-book-nav-center">
                {siblingNav.indexEntry ? (
                  <button
                    type="button"
                    className="kb-ghost-btn"
                    onClick={() => onNavigateEntry(siblingNav.indexEntry!)}
                  >
                    ↑ 专题总纲 (INDEX.md)
                  </button>
                ) : null}
              </div>
              <div className="kb-book-nav-slot is-right">
                {siblingNav.nextEntry ? (
                  <button
                    type="button"
                    className="kb-book-nav-btn is-right"
                    onClick={() => onNavigateEntry(siblingNav.nextEntry!)}
                  >
                    <span className="kb-book-nav-dir">下一篇 →</span>
                    <span className="kb-book-nav-title">{siblingNav.nextEntry.title}</span>
                  </button>
                ) : null}
              </div>
            </nav>
          ) : null}
        </div>

        {/* 右侧章节大纲轨（Outline） */}
        {showOutline && outlineItems.length > 0 ? (
          <aside className="kb-outline-rail" aria-label="文章章节大纲">
            <div className="kb-outline-title">章节大纲 · {outlineItems.length}</div>
            <ul className="kb-outline-list">
              {outlineItems.map((item) => (
                <li
                  key={item.id}
                  className={`kb-outline-item is-h${item.level ?? 2}`}
                >
                  <button
                    type="button"
                    className="kb-outline-link"
                    onClick={() => handleJumpToBlock(item.id)}
                  >
                    {item.content}
                  </button>
                  <button
                    type="button"
                    className="kb-outline-copy"
                    title={`复制 Router 切片路径：${entryPath}#${item.content}`}
                    onClick={() => handleCopySectionRef(item.content, item.id)}
                  >
                    {copiedAnchor === item.id ? '✓' : '#'}
                  </button>
                </li>
              ))}
            </ul>
          </aside>
        ) : null}
      </div>
    </AnnotatableSurface>
  )
}

export function KbDiffView({
  diff,
  hint,
  onAddAnnotation,
}: {
  diff: string
  hint?: string
  annotations: KbAnnotation[]
  onAddAnnotation: (input: {
    type: KbAnnotationType
    quote: string
    comment?: string
    lineStart: number
    lineEnd: number
  }) => void
}) {
  const lines = useMemo(() => parseUnifiedDiff(diff), [diff])

  return (
    <AnnotatableSurface onAddAnnotation={onAddAnnotation}>
      <div className="kb-diff-container">
        <div className="kb-annotate-hint">
          {hint ?? '提示：核对 Working Tree 相对 Git HEAD 的变更；框选任意变更行即可标记「划掉 Redline」或添加「批注」打回重修。'}
        </div>
        {lines.length === 0 ? (
          <div className="kb-empty-note">暂无差异内容</div>
        ) : (
          <table className="kb-diff-table">
            <tbody>
              {lines.map((line, idx) => {
                const targetLine = line.newLine ?? line.oldLine ?? 1
                const prefix =
                  line.kind === 'add'
                    ? '+'
                    : line.kind === 'del'
                      ? '-'
                      : line.kind === 'context'
                        ? ' '
                        : ''
                return (
                  <tr
                    key={idx}
                    className={`kb-diff-row is-${line.kind}`}
                    data-line-start={targetLine}
                    data-line-end={targetLine}
                  >
                    <td className="kb-diff-num" aria-hidden="true">
                      {line.oldLine ?? ''}
                    </td>
                    <td className="kb-diff-num" aria-hidden="true">
                      {line.newLine ?? ''}
                    </td>
                    <td className="kb-diff-sign" aria-hidden="true">
                      {prefix}
                    </td>
                    <td className="kb-diff-code">{line.text}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </AnnotatableSurface>
  )
}

export function KbAnnotationTray({
  annotations,
  globalNote,
  onGlobalNoteChange,
  onRemove,
  onClearAll,
}: {
  annotations: KbAnnotation[]
  globalNote: string
  onGlobalNoteChange: (val: string) => void
  onRemove: (id: string) => void
  onClearAll: () => void
}) {
  if (annotations.length === 0 && !globalNote) return null

  return (
    <div className="kb-annotation-tray">
      <div className="kb-annotation-tray-head">
        <span className="kb-annotation-tray-title">
          待返工批注 · {annotations.length} 条
        </span>
        {annotations.length > 0 ? (
          <button type="button" className="kb-mini-btn" onClick={onClearAll}>
            清空全部批注
          </button>
        ) : null}
      </div>
      <div className="kb-annotation-items">
        {annotations.map((ann) => (
          <div key={ann.id} className={`kb-annotation-card is-${ann.type.toLowerCase()}`}>
            <div className="kb-annotation-card-top">
              <span className="kb-annotation-kind">
                {ann.type === 'DELETION' ? '划掉 Redline' : '批注 Comment'} · L{ann.lineStart}
                {ann.lineEnd > ann.lineStart ? `-${ann.lineEnd}` : ''}
              </span>
              <button
                type="button"
                className="kb-annotation-del"
                title="移除此条批注"
                onClick={() => onRemove(ann.id)}
              >
                ×
              </button>
            </div>
            <div className="kb-annotation-quote">“{ann.quote}”</div>
            {ann.comment ? <div className="kb-annotation-note">→ {ann.comment}</div> : null}
          </div>
        ))}
      </div>
      <div className="kb-annotation-global">
        <input
          type="text"
          className="kb-input"
          placeholder="可选：补充一句整体返工说明（随批注一起发给 Agent）…"
          value={globalNote}
          onChange={(e) => onGlobalNoteChange(e.target.value)}
        />
      </div>
    </div>
  )
}
