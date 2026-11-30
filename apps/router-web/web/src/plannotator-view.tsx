import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { copyText } from '@ursi/clipboard'
import {
  parseMarkdownBlocks,
  parseUnifiedDiff,
  type RouterMarkdownBlock,
} from './enricher'
import type {
  RouterAnnotation,
  RouterAnnotationTarget,
  RouterAnnotationType,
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
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\[[^\]]+\]\([^)]+\))/g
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
        <code key={`c-${key++}`} className="router-inline-code">
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith('**') && token.endsWith('**')) {
      out.push(<strong key={`b-${key++}`}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      out.push(<del key={`d-${key++}`}>{token.slice(2, -2)}</del>)
    } else {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
      if (linkMatch) {
        out.push(
          <a
            key={`a-${key++}`}
            href={linkMatch[2]}
            target="_blank"
            rel="noreferrer"
            className="router-inline-link"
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

function CodeBlockView({ block }: { block: RouterMarkdownBlock }) {
  const [copied, setCopied] = useState(false)
  const handleCopy = () => {
    void copyText(block.content).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1400)
    })
  }
  return (
    <div
      className="router-md-code-wrap"
      data-line-start={block.startLine}
      data-line-end={block.endLine}
    >
      <div className="router-md-code-bar">
        <span className="router-md-code-lang">
          {block.lang || 'text'} · L{block.startLine}
          {block.endLine > block.startLine ? `-${block.endLine}` : ''}
        </span>
        <button type="button" className="router-mini-btn" onClick={handleCopy}>
          {copied ? '已复制 ✓' : '复制'}
        </button>
      </div>
      <pre className="router-md-pre">
        <code>{block.content}</code>
      </pre>
    </div>
  )
}

function TableBlockView({ block }: { block: RouterMarkdownBlock }) {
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
      className="router-md-table-wrap"
      data-line-start={block.startLine}
      data-line-end={block.endLine}
    >
      <table className="router-md-table">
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
        return {
          start: startNum,
          end: Number.isFinite(endNum) ? endNum : startNum,
        }
      }
    }
    el = el.parentElement
  }
  return null
}

export function RouterAnnotatableSurface({
  target,
  onAddAnnotation,
  children,
}: {
  target: RouterAnnotationTarget
  onAddAnnotation: (input: {
    target: RouterAnnotationTarget
    type: RouterAnnotationType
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

    const quote = sel.toString().trim()
    if (!quote) return

    const startSpan = resolveLineRangeFromNode(range.startContainer, root)
    const endSpan = resolveLineRangeFromNode(range.endContainer, root)
    const lineStart = Math.min(
      startSpan?.start ?? 1,
      endSpan?.start ?? startSpan?.start ?? 1,
    )
    const lineEnd = Math.max(
      endSpan?.end ?? lineStart,
      startSpan?.end ?? lineStart,
    )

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
      target,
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
      target,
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
    <div
      className="router-annotatable-surface"
      ref={surfaceRef}
      onMouseUp={handleMouseUp}
    >
      {children}
      {popover ? (
        <div
          ref={popoverRef}
          className="router-selection-toolbar"
          style={{ left: `${popover.x}px`, top: `${popover.y}px` }}
        >
          {!popover.commenting ? (
            <div className="router-selection-actions">
              <span className="router-selection-loc">
                L{popover.lineStart}
                {popover.lineEnd > popover.lineStart ? `-${popover.lineEnd}` : ''}
              </span>
              <button
                type="button"
                className="router-sel-btn is-redline"
                title="标记删除此段表述或改动（Redline）"
                onClick={submitRedline}
              >
                划掉 Redline
              </button>
              <button
                type="button"
                className="router-sel-btn"
                title="针对选中内容添加行内修改批注"
                onClick={() => setPopover({ ...popover, commenting: true })}
              >
                + 批注 Comment
              </button>
            </div>
          ) : (
            <div className="router-selection-composer">
              <div className="router-selection-quote">“{popover.quote}”</div>
              <input
                type="text"
                className="router-selection-input"
                placeholder="输入修改批注（回车保存，Esc 取消）…"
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
              <div className="router-selection-composer-foot">
                <button
                  type="button"
                  className="router-mini-btn"
                  onClick={() => setPopover(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="router-primary-btn"
                  disabled={!commentText.trim()}
                  onClick={submitComment}
                >
                  保存批注
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}

export function RouterMarkdownCanvas({
  target,
  markdown,
  annotations,
  hintText,
  onAddAnnotation,
}: {
  target: RouterAnnotationTarget
  markdown: string
  annotations: RouterAnnotation[]
  hintText?: string
  onAddAnnotation: (input: {
    target: RouterAnnotationTarget
    type: RouterAnnotationType
    quote: string
    comment?: string
    lineStart: number
    lineEnd: number
  }) => void
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(markdown, 1), [markdown])

  const blockHasAnnotation = useCallback(
    (block: RouterMarkdownBlock) =>
      annotations.filter(
        (a) =>
          a.target === target &&
          a.lineStart <= block.endLine &&
          a.lineEnd >= block.startLine,
      ),
    [annotations, target],
  )

  return (
    <RouterAnnotatableSurface target={target} onAddAnnotation={onAddAnnotation}>
      {hintText ? <div className="router-annotate-hint">{hintText}</div> : null}
      <div className="router-markdown-article">
        {blocks.length === 0 ? (
          <div className="router-empty-note">（暂无内容）</div>
        ) : (
          blocks.map((block) => {
            const matched = blockHasAnnotation(block)
            const hasRedline = matched.some((m) => m.type === 'DELETION')
            const hasComment = matched.some((m) => m.type === 'COMMENT')
            const cls = [
              'router-md-block',
              hasRedline ? 'has-redline' : '',
              hasComment ? 'has-comment' : '',
            ]
              .filter(Boolean)
              .join(' ')

            if (block.kind === 'code') {
              return (
                <div key={block.id} className={cls}>
                  <CodeBlockView block={block} />
                </div>
              )
            }
            if (block.kind === 'table') {
              return (
                <div key={block.id} className={cls}>
                  <TableBlockView block={block} />
                </div>
              )
            }
            if (block.kind === 'hr') {
              return <hr key={block.id} className="router-md-hr" />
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
                  className={`${cls} router-md-h${block.level ?? 2}`}
                  data-line-start={block.startLine}
                  data-line-end={block.endLine}
                >
                  {renderInlineTokens(block.content)}
                </Tag>
              )
            }
            if (block.kind === 'blockquote') {
              return (
                <blockquote
                  key={block.id}
                  className={`${cls} router-md-quote`}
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
                  className={`${cls} router-md-list`}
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
                className={`${cls} router-md-p`}
                data-line-start={block.startLine}
                data-line-end={block.endLine}
              >
                {renderInlineTokens(block.content)}
              </p>
            )
          })
        )}
      </div>
    </RouterAnnotatableSurface>
  )
}

export function RouterDiffCanvas({
  diff,
  annotations,
  onAddAnnotation,
}: {
  diff: string
  annotations: RouterAnnotation[]
  onAddAnnotation: (input: {
    target: RouterAnnotationTarget
    type: RouterAnnotationType
    quote: string
    comment?: string
    lineStart: number
    lineEnd: number
  }) => void
}) {
  const lines = useMemo(() => parseUnifiedDiff(diff), [diff])

  const lineHasAnnotation = useCallback(
    (lineNo: number) =>
      annotations.filter(
        (a) => a.target === 'diff' && a.lineStart <= lineNo && a.lineEnd >= lineNo,
      ),
    [annotations],
  )

  return (
    <RouterAnnotatableSurface target="diff" onAddAnnotation={onAddAnnotation}>
      <div className="router-diff-container">
        <div className="router-annotate-hint">
          提示：Plannotator Diff 审阅——直接用鼠标框选任意变更代码行即可标记「划掉 Redline」或添加「行内批注」打回 Agent 返工。
        </div>
        {lines.length === 0 ? (
          <div className="router-empty-note">暂无代码或配置变更 Diff</div>
        ) : (
          <table className="router-diff-table">
            <tbody>
              {lines.map((line, idx) => {
                const targetLine = line.newLine ?? line.oldLine ?? idx + 1
                const matched = lineHasAnnotation(targetLine)
                const hasRedline = matched.some((m) => m.type === 'DELETION')
                const hasComment = matched.some((m) => m.type === 'COMMENT')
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
                    className={[
                      'router-diff-row',
                      `is-${line.kind}`,
                      hasRedline ? 'has-redline' : '',
                      hasComment ? 'has-comment' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    data-line-start={targetLine}
                    data-line-end={targetLine}
                  >
                    <td className="router-diff-num" aria-hidden="true">
                      {line.oldLine ?? ''}
                    </td>
                    <td className="router-diff-num" aria-hidden="true">
                      {line.newLine ?? ''}
                    </td>
                    <td className="router-diff-sign" aria-hidden="true">
                      {prefix}
                    </td>
                    <td className="router-diff-code">{line.text}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </RouterAnnotatableSurface>
  )
}

export function RouterAnnotationTray({
  title,
  annotations,
  globalNote,
  actionLabel,
  busy,
  onGlobalNoteChange,
  onRemove,
  onClearAll,
  onSubmitRevise,
}: {
  title: string
  annotations: RouterAnnotation[]
  globalNote: string
  actionLabel: string
  busy?: boolean
  onGlobalNoteChange: (val: string) => void
  onRemove: (id: string) => void
  onClearAll: () => void
  onSubmitRevise: () => void
}) {
  if (annotations.length === 0 && !globalNote) return null

  return (
    <div className="router-annotation-tray">
      <div className="router-annotation-tray-head">
        <span className="router-annotation-tray-title">
          {title} · {annotations.length} 条批注
        </span>
        <div className="router-annotation-tray-actions">
          {annotations.length > 0 ? (
            <button type="button" className="router-mini-btn" onClick={onClearAll}>
              清空批注
            </button>
          ) : null}
          <button
            type="button"
            className="router-primary-btn"
            disabled={busy}
            onClick={onSubmitRevise}
          >
            {actionLabel}
          </button>
        </div>
      </div>
      {annotations.length > 0 ? (
        <div className="router-annotation-items">
          {annotations.map((ann) => {
            const targetTag =
              ann.target === 'diff'
                ? 'Diff'
                : ann.target === 'report'
                  ? '执行报告'
                  : 'Mandate'
            return (
              <div
                key={ann.id}
                className={`router-annotation-card is-${ann.type.toLowerCase()}`}
              >
                <div className="router-annotation-card-top">
                  <span className="router-annotation-kind">
                    [{targetTag}] {ann.type === 'DELETION' ? '划掉 Redline' : '批注 Comment'} · L
                    {ann.lineStart}
                    {ann.lineEnd > ann.lineStart ? `-${ann.lineEnd}` : ''}
                  </span>
                  <button
                    type="button"
                    className="router-annotation-del"
                    title="移除此条批注"
                    onClick={() => onRemove(ann.id)}
                  >
                    ×
                  </button>
                </div>
                <div className="router-annotation-quote">“{ann.quote}”</div>
                {ann.comment ? (
                  <div className="router-annotation-note">→ {ann.comment}</div>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
      <div className="router-annotation-global">
        <input
          type="text"
          className="router-input"
          placeholder="可选：补充一句整体返工说明（随行内批注一并发送给 Agent）…"
          value={globalNote}
          onChange={(e) => onGlobalNoteChange(e.target.value)}
        />
      </div>
    </div>
  )
}
