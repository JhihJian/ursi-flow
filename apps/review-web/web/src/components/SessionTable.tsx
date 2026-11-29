import { useEffect, useMemo, useRef, useState } from 'react'
import {
  fmtClock,
  fmtDuration,
  fmtNum,
  fmtUsd,
  projectOf,
  type SessionSummary,
} from '../api'
import { cx } from '../lib/ui'

/** 当日汇总。平均值按 requests 或 sampled 加权，不是各会话平均的平均。 */
function totalsOf(sessions: SessionSummary[]) {
  let requests = 0
  let sampled = 0
  let tokens = 0
  let cost = 0
  let prompts = 0
  let replies = 0
  let unsampled = 0
  let ctxWeighted = 0
  let ctxN = 0
  let durWeighted = 0
  let durN = 0
  for (const s of sessions) {
    requests += s.llm.requests
    tokens += s.llm.totalTokens
    cost += s.llm.totalCostUsd
    prompts += s.prompts
    replies += s.replies
    unsampled += s.llm.unsampled
    sampled += s.llm.sampled
    if (s.llm.avgContextTokens !== null) {
      ctxWeighted += s.llm.avgContextTokens * s.llm.sampled
      ctxN += s.llm.sampled
    }
    if (s.llm.avgDurationMs !== null) {
      durWeighted += s.llm.avgDurationMs * s.llm.requests
      durN += s.llm.requests
    }
  }
  return {
    requests,
    sampled,
    tokens,
    cost,
    prompts,
    replies,
    unsampled,
    avgContext: ctxN ? ctxWeighted / ctxN : null,
    avgDuration: durN ? durWeighted / durN : null,
  }
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="kpi">
      <span className="kpi-label">{label}</span>
      <span className="kpi-value">{value}</span>
    </div>
  )
}

interface Group {
  cwd: string
  name: string
  rows: SessionSummary[]
  latest: number
}

interface ForestNode {
  session: SessionSummary
  children: ForestNode[]
}

interface FlatRow {
  session: SessionSummary
  depth: number
  childCount: number
  open: boolean
}

function sessionIdOfParent(parent: string): string | null {
  const match = parent.match(/(?:^|_)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)
  if (match) return match[1].toLowerCase()
  return parent.trim() || null
}

function buildGroupForest(rows: SessionSummary[]): ForestNode[] {
  const nodes = new Map<string, ForestNode>(rows.map((s) => [s.id.toLowerCase(), { session: s, children: [] }]))
  const roots: ForestNode[] = []
  for (const s of rows) {
    const node = nodes.get(s.id.toLowerCase())!
    const parentId = s.parentSession ? sessionIdOfParent(s.parentSession) : null
    const parent = parentId ? nodes.get(parentId) : undefined
    if (parent && parent !== node) parent.children.push(node)
    else roots.push(node)
  }
  const byLatest = (a: ForestNode, b: ForestNode) =>
    (b.session.lastMessageAt ?? 0) - (a.session.lastMessageAt ?? 0)
  const sortTree = (node: ForestNode) => {
    node.children.sort(byLatest)
    node.children.forEach(sortTree)
  }
  roots.sort(byLatest)
  roots.forEach(sortTree)
  return roots
}

function subtreeHasSelected(node: ForestNode, selected: string | null): boolean {
  if (!selected) return false
  if (node.session.id === selected) return true
  return node.children.some((c) => subtreeHasSelected(c, selected))
}

function flattenForest(
  roots: ForestNode[],
  collapsed: ReadonlySet<string>,
  selected: string | null,
): FlatRow[] {
  const out: FlatRow[] = []
  const visit = (node: ForestNode, depth: number) => {
    const childCount = node.children.length
    const forceOpen = childCount > 0 && subtreeHasSelected(node, selected)
    const open = childCount > 0 && (forceOpen || !collapsed.has(node.session.id))
    out.push({ session: node.session, depth, childCount, open })
    if (open) {
      for (const child of node.children) visit(child, depth + 1)
    }
  }
  for (const root of roots) visit(root, 0)
  return out
}

/** 按 cwd 分组。组按该组最近一次活动排，组内按末次活动降序，与服务端的排序口径一致。 */
function groupOf(sessions: SessionSummary[]): Group[] {
  const byCwd = new Map<string, SessionSummary[]>()
  for (const s of sessions) {
    const list = byCwd.get(s.cwd) ?? []
    list.push(s)
    byCwd.set(s.cwd, list)
  }
  return [...byCwd.entries()]
    .map(([cwd, rows]) => ({
      cwd,
      name: projectOf(cwd),
      rows,
      latest: rows.reduce((max, s) => Math.max(max, s.lastMessageAt ?? 0), 0),
    }))
    .sort((a, b) => b.latest - a.latest)
}

export function SessionTable({
  day,
  sessions,
  error,
  selected,
  onSelect,
  groupCounts,
}: {
  day: string | null
  sessions: SessionSummary[] | null
  error: string | null
  selected: string | null
  onSelect: (id: string) => void
  groupCounts: Map<string, number>
}) {
  const groups = useMemo(() => (sessions ? groupOf(sessions) : null), [sessions])
  const totals = useMemo(() => (sessions ? totalsOf(sessions) : null), [sessions])
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const toggleFork = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // 列数随宽度收缩。表用 table-layout: fixed 才能稳定单行截断，而固定布局下
  // display: none 的单元格仍会占列宽，所以按实测宽度决定要不要渲染整列。
  const scrollRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const node = scrollRef.current
    if (!node) return
    const observer = new ResizeObserver((entries) => setWidth(entries[0].contentRect.width))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  // 正文规模决定「值不值得点开」，所以比上下文与 token 更早出现。
  const show = {
    requests: width >= 380,
    content: width >= 420,
    ctx: width >= 480,
    tokens: width >= 540,
    cost: width >= 620,
  }
  const columns = 3 + Object.values(show).filter(Boolean).length

  return (
    <>
      <header className="list-header">
        <div className="list-heading">
          <h2 className="list-title">{day ?? '未选日期'}</h2>
          {totals ? (
            <p className="list-meta">
              {sessions?.length} 个会话 · {totals.prompts} 问 {totals.replies} 答
              {totals.unsampled > 0 ? ` · ${totals.unsampled} 次请求无 usage` : ''}
            </p>
          ) : null}
        </div>
        <div className="kpi-row">
          <Kpi label="请求" value={String(totals?.requests ?? '-')} />
          <Kpi label="平均上下文" value={fmtNum(totals?.avgContext ?? null)} />
          <Kpi label="平均延迟" value={fmtDuration(totals?.avgDuration ?? null)} />
          <Kpi label="token" value={fmtNum(totals && totals.sampled > 0 ? totals.tokens : null)} />
          <Kpi label="成本" value={fmtUsd(totals && totals.sampled > 0 ? totals.cost : null)} />
        </div>
      </header>
      <div className="list-scroll" ref={scrollRef}>
        {error ? <p className="notice danger">{error}</p> : null}
        {!day && !error ? <p className="empty-state">选一天看会话</p> : null}
        {day && sessions === null && !error ? <p className="notice">提取中…</p> : null}
        {sessions && sessions.length === 0 ? <p className="empty-state">这一天没有会话</p> : null}
        {groups && groups.length > 0 ? (
          <table className="session-table">
            <thead>
              <tr>
                <th className="col-time">时间</th>
                <th>会话</th>
                <th className="col-num">问答</th>
                {show.requests ? <th className="col-num col-requests">请求</th> : null}
                {show.content ? <th className="col-num col-content">正文</th> : null}
                {show.ctx ? <th className="col-num col-ctx">上下文</th> : null}
                {show.tokens ? <th className="col-num col-tokens">token</th> : null}
                {show.cost ? <th className="col-num col-cost">成本</th> : null}
              </tr>
            </thead>
            {groups.map((group) => (
              <tbody key={group.cwd}>
                <tr className="group-row">
                  <td colSpan={columns}>
                    <div className="group-cell">
                      <span className="group-name" title={group.cwd}>
                        {group.name}
                      </span>
                      <span className="group-path">{group.cwd}</span>
                      <span className="group-count">{groupCounts.get(group.cwd) ?? group.rows.length}</span>
                    </div>
                  </td>
                </tr>
                {flattenForest(buildGroupForest(group.rows), collapsed, selected).map(({ session: s, depth, childCount, open }) => (
                  <tr
                    key={s.id}
                    className={cx('session-row', s.id === selected && 'is-selected', depth > 0 && 'is-fork-child')}
                    onClick={() => onSelect(s.id)}
                    title={s.firstPrompt ?? s.id}
                  >
                    <td className="col-time">{fmtClock(s.lastMessageAt)}</td>
                    <td className="col-session">
                      <div className="session-cell" style={depth > 0 ? { paddingLeft: `${depth * 16}px` } : undefined}>
                        {childCount > 0 ? (
                          <button
                            type="button"
                            className="fork-toggle"
                            aria-label={open ? '收起分叉子会话' : '展开分叉子会话'}
                            aria-expanded={open}
                            onClick={(event) => {
                              event.stopPropagation()
                              toggleFork(s.id)
                            }}
                          >
                            {open ? '▾' : '▸'}
                          </button>
                        ) : depth > 0 ? (
                          <span className="fork-branch" aria-hidden="true">└</span>
                        ) : null}
                        {s.parentSession ? <span className="tag">fork</span> : null}
                        <span className="session-prompt">{s.firstPrompt ?? s.id.slice(0, 8)}</span>
                      </div>
                    </td>
                    <td className="col-num">
                      {s.prompts}/{s.replies}
                    </td>
                    {show.requests ? <td className="col-num col-requests">{s.llm.requests}</td> : null}
                    {show.content ? (
                      <td className="col-num col-content">{fmtNum(s.contentChars || null)}</td>
                    ) : null}
                    {show.ctx ? <td className="col-num col-ctx">{fmtNum(s.llm.avgContextTokens)}</td> : null}
                    {show.tokens ? (
                      <td className="col-num col-tokens">{fmtNum(s.llm.totalTokens || null)}</td>
                    ) : null}
                    {show.cost ? (
                      // 没有 usage 的请求不参与成本累计，价格未知与「花了 0 元」不是一回事。
                      <td className="col-num col-cost">
                        {s.llm.sampled > 0 ? fmtUsd(s.llm.totalCostUsd) : '-'}
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        ) : null}
      </div>
    </>
  )
}
