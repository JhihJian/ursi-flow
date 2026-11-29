import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  formatDuration,
  formatTime,
  Markdown,
  projectReadingTurns,
  ReadingOutline,
  useActiveReadingTurn,
} from 'pi-agent-trajectory-viewer'
import { tpsTone } from '../chat/stream-rate'

/**
 * 对话页专用的阅读流组件（与轨迹页的 ReadingView 分离）：
 * - 保留左侧 ReadingOutline 大纲树，方便在长对话中快速回顾与跳转 Turn；
 * - 去掉轨迹分析台的 Toolbar、副标题栏与右侧 480px 详情抽屉；
 * - 将同一轮中连续调用的 tool call（含跨步骤、无文本输出的中间工具调用步）汇聚到同一个折叠区域，
 *   区域与单次 tool call 默认均折叠，按需就地展开查看单次调用的参数与结果。
 */

export interface ReadingCell {
  recordId?: string
  startedAt?: number | null
  timeSeconds?: number | null
  toolName?: string
  inputDetail?: string
  outputDetail?: string
  result?: string
}

export interface SubagentTaskItem {
  taskId?: string
  resultIndex?: number
  status?: string
  agent?: string
  task?: string
  summary?: string
}

export interface SubagentBatchData {
  mode: string
  status: string
  requested: SubagentTaskItem[]
  results: SubagentTaskItem[]
  evidence: { coverage: number; resultMissing?: boolean }
}

export interface ReadingCard {
  kind: 'user' | 'assistant' | 'tool' | 'context'
  cell: ReadingCell
  text?: string
  thinking?: string
  usage?: Record<string, number>
  toolCount?: number
  summary?: { title: string; summary?: string }
  batch?: SubagentBatchData | null
  skillRead?: { name: string; locationKey: string } | null
  isError?: boolean
  hasResult?: boolean
  durationSeconds?: number | null
  contextKind?: 'compaction' | 'skill-declaration' | 'goal'
  compact?: {
    kind?: string
    tokensBefore?: number
    retainedTailCount?: number
    fromHook?: boolean
    summary?: string
  }
  skill?: { name: string; locationKey?: string; sourceFile?: string }
  instruction?: string
  goal?: { kind: string; status?: string }
}

export interface ProjectedReadingTurn {
  turn: number
  status?: string
  cards: ReadingCard[]
}

export interface GroupedToolItem {
  card: ReadingCard
  /** 该工具调用所属中间步骤里附带的思考文本（若该步无正文输出则并入此处）。 */
  stepThinking?: string
}

export type ChatTurnBlock =
  | { kind: 'user'; card: ReadingCard; cardIndex: number }
  | { kind: 'assistant'; card: ReadingCard; cardIndex: number }
  | { kind: 'context'; card: ReadingCard; cardIndex: number }
  | { kind: 'tool-group'; tools: GroupedToolItem[]; firstCardIndex: number }

/**
 * 把一个 Turn 内的卡片序列聚合成对话块：
 * 连续的 tool 卡片（含中间只有工具调用、没有正文输出的 assistant 步骤）合并为同一个 `tool-group`。
 * 只有遇到 user、context 或有实际正文输出的 assistant 卡片时，才结束当前工具汇聚区。
 */
export function groupTurnCards(cards: ReadingCard[]): ChatTurnBlock[] {
  const blocks: ChatTurnBlock[] = []
  let pendingThinking: string[] = []

  for (let i = 0; i < cards.length; i++) {
    const card = cards[i]
    if (card.kind === 'assistant') {
      const hasText = Boolean(card.text && card.text.trim())
      if (!hasText && (card.toolCount ?? 0) > 0) {
        if (card.thinking && card.thinking.trim()) {
          pendingThinking.push(card.thinking.trim())
        }
        continue
      }
      const mergedCard =
        pendingThinking.length > 0
          ? { ...card, thinking: [...pendingThinking, card.thinking].filter(Boolean).join('\n\n') }
          : card
      pendingThinking = []
      blocks.push({ kind: 'assistant', card: mergedCard, cardIndex: i })
      continue
    }

    if (card.kind === 'tool') {
      const stepThinking = pendingThinking.length > 0 ? pendingThinking.join('\n\n') : undefined
      pendingThinking = []
      const last = blocks.at(-1)
      if (last && last.kind === 'tool-group') {
        last.tools.push({ card, stepThinking })
      } else {
        blocks.push({ kind: 'tool-group', tools: [{ card, stepThinking }], firstCardIndex: i })
      }
      continue
    }

    pendingThinking = []
    if (card.kind === 'user') {
      blocks.push({ kind: 'user', card, cardIndex: i })
    } else {
      blocks.push({ kind: 'context', card, cardIndex: i })
    }
  }

  return blocks
}

/** 汇聚区顶栏的工具摘要：按出现顺序合并同名工具计数，如 `read ×3 · grep · bash`。 */
export function summarizeToolGroup(tools: GroupedToolItem[]): string {
  if (tools.length === 0) return ''
  if (tools.length === 1) {
    const only = tools[0].card
    const title = only.summary?.title || only.cell.toolName || 'tool'
    return only.summary?.summary ? `${title} · ${only.summary.summary}` : title
  }
  const counts = new Map<string, number>()
  for (const item of tools) {
    const name = item.card.summary?.title || item.card.cell.toolName || 'tool'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return [...counts.entries()].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(' · ')
}

const STATUS_LABELS: Record<string, string> = {
  complete: 'Complete',
  running: 'Running',
  waiting: 'Waiting',
  failed: 'Failed',
  aborted: 'Aborted',
  context: 'Context',
}

const GOAL_LABELS: Record<string, string> = {
  start: 'Goal mode started',
  update: 'Goal objective updated',
  resume: 'Goal resumed',
  continuation: 'Automatic goal continuation',
}

function firstLineOf(value: unknown, limit = 80): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit) || ''
}

function buildOutline(readingTurns: ProjectedReadingTurn[], title: string) {
  return {
    title,
    turns: readingTurns.map((readingTurn) => {
      const user = readingTurn.cards.find((card) => card.kind === 'user')
      const assistant = readingTurn.cards.find((card) => card.kind === 'assistant' && card.text?.trim())
      const turnTitle = firstLineOf(user?.text) || firstLineOf(assistant?.text) || '(no readable text)'
      return {
        turn: readingTurn.turn,
        status: readingTurn.status,
        title: turnTitle,
        context: readingTurn.cards
          .filter((card) => card.kind === 'context')
          .map((card) => ({
            kind: card.contextKind ?? 'context',
            label:
              card.contextKind === 'compaction'
                ? `Compaction${Number.isFinite(card.compact?.tokensBefore) ? ` · ${card.compact?.tokensBefore} tokens` : ''}`
                : card.contextKind === 'skill-declaration'
                  ? `Skill · ${card.skill?.name ?? 'unnamed'}`
                  : 'Goal control message',
          })),
        subagentCount: readingTurn.cards.filter((card) => card.batch).length,
        compaction: readingTurn.cards.some((card) => card.contextKind === 'compaction'),
      }
    }),
  }
}

function turnEndTop(pane: HTMLElement, anchorPrefix: string, turn: number): number {
  const next = document.getElementById(`${anchorPrefix}-turn-${turn + 1}`)
  if (!next) return pane.scrollHeight
  return Math.max(0, next.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - 32)
}

function StatusPill({ status }: { status?: string }) {
  if (!status || status === 'context') return null
  return (
    <span className="status-pill" data-status={status}>
      <span className="status-dot" aria-hidden="true" />
      {STATUS_LABELS[status] || status}
    </span>
  )
}

function Thinking({ value }: { value?: string }) {
  if (!value) return null
  return (
    <details className="reading-thinking">
      <summary>Thinking</summary>
      <div className="reading-thinking-body">{value}</div>
    </details>
  )
}

function Usage({ usage, timeSeconds }: { usage?: Record<string, number>; timeSeconds?: number | null }) {
  const pairs: Array<[string, string]> = [
    ['input', 'in'],
    ['output', 'out'],
    ['cacheRead', 'cache'],
    ['think', 'reasoning'],
  ]
  const active = pairs.filter(([key]) => Number.isFinite(usage?.[key]))
  const avgTps =
    Number.isFinite(usage?.output) &&
    usage!.output > 0 &&
    Number.isFinite(timeSeconds) &&
    timeSeconds! > 0
      ? usage!.output / timeSeconds!
      : null
  if (active.length === 0 && avgTps === null) return null
  return (
    <span className="reading-usage">
      {active.map(([key, label]) => (
        <span key={key}>
          {label} {usage![key]}
        </span>
      ))}
      {avgTps !== null ? (
        <span className="reading-usage-tps" data-tone={tpsTone(avgTps)} title="平均输出速率">
          {avgTps.toFixed(1)} t/s
        </span>
      ) : null}
    </span>
  )
}

function UserCard({ card }: { card: ReadingCard }) {
  return (
    <section className="reading-card" data-role="user" role="listitem" data-record-id={card.cell.recordId}>
      <div className="reading-card-label">
        <span className="reading-card-role">User</span>
        <em>{formatTime(card.cell.startedAt)}</em>
      </div>
      <div className="reading-body">
        <Markdown value={card.text ?? ''} />
      </div>
    </section>
  )
}

function AssistantCard({ card }: { card: ReadingCard }) {
  return (
    <section className="reading-card" data-role="assistant" role="listitem" data-record-id={card.cell.recordId}>
      <div className="reading-card-label">
        <span className="reading-card-role">Assistant</span>
        <Usage usage={card.usage} timeSeconds={card.cell.timeSeconds} />
        {Number.isFinite(card.cell.timeSeconds) ? <em>{formatDuration(card.cell.timeSeconds)}</em> : null}
        <em>{formatTime(card.cell.startedAt)}</em>
      </div>
      <Thinking value={card.thinking} />
      {card.text ? (
        <div className="reading-body">
          <Markdown value={card.text} />
        </div>
      ) : null}
    </section>
  )
}

function SubagentBatch({ batch }: { batch: SubagentBatchData }) {
  const tasks = batch.results.length ? batch.results : batch.requested
  return (
    <div className="reading-batch">
      <div className="reading-batch-head">
        <span className="reading-batch-mode">{batch.mode}</span>
        <span className="status-pill" data-status={batch.status}>
          {batch.status.replaceAll('_', ' ')}
        </span>
        <em>
          {batch.results.length}/{batch.requested.length} returned · coverage{' '}
          {Math.round(batch.evidence.coverage * 100)}%
        </em>
      </div>
      {tasks.map((task, index) => (
        <div
          key={task.taskId || task.resultIndex || index}
          className="reading-batch-task"
          data-status={task.status || 'requested'}
        >
          <span className="reading-batch-status">{task.status || 'requested'}</span>
          <strong>{task.agent}</strong>
          <span className="reading-batch-summary" title={task.task || task.summary || ''}>
            {firstLineOf(task.task || task.summary || '', 160) || '—'}
          </span>
        </div>
      ))}
      {batch.evidence.resultMissing ? (
        <div className="reading-batch-missing">Not every requested task has a recorded result.</div>
      ) : null}
    </div>
  )
}

/** 单次工具调用展开后的详情：思考（若有）、入参、子代理批次与返回结果。 */
function ToolItemDetail({ item }: { item: GroupedToolItem }) {
  const { card, stepThinking } = item
  const input = card.cell.inputDetail?.trim()
  const hasInput = Boolean(input && input !== '{}' && input !== 'undefined' && input !== 'null')
  const output = card.cell.outputDetail || card.cell.result || ''

  return (
    <div className="pichat-tool-detail-panel">
      {stepThinking ? (
        <div className="pichat-tool-detail-section">
          <div className="pichat-tool-detail-label">思考</div>
          <pre className="pichat-tool-detail-pre is-thinking">{stepThinking}</pre>
        </div>
      ) : null}
      {hasInput ? (
        <div className="pichat-tool-detail-section">
          <div className="pichat-tool-detail-label">参数</div>
          <pre className="pichat-tool-detail-pre">{input}</pre>
        </div>
      ) : null}
      {card.batch ? <SubagentBatch batch={card.batch} /> : null}
      <div className="pichat-tool-detail-section">
        <div className="pichat-tool-detail-label">{card.isError ? '错误输出' : '结果'}</div>
        <pre className={`pichat-tool-detail-pre${card.isError ? ' is-error' : ''}`}>
          {output || (card.hasResult ? '（空结果）' : '（无返回结果）')}
        </pre>
      </div>
    </div>
  )
}

/** 汇聚区内的单条工具调用：默认折叠成一行，点击按需展开本次调用的参数与结果。 */
function ToolGroupItem({ item }: { item: GroupedToolItem }) {
  const [open, setOpen] = useState(false)
  const { card } = item
  const state = !card.hasResult ? 'pending' : card.isError ? 'error' : 'ok'
  const title = card.summary?.title || card.cell.toolName || 'tool'

  return (
    <div className="pichat-tool-item" role="listitem" data-record-id={card.cell.recordId}>
      <button
        type="button"
        className="pichat-tool-item-head"
        data-state={state}
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="pichat-tool-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span className="status-dot" data-state={state} aria-hidden="true" />
        <span className="reading-tool-title">{title}</span>
        {card.summary?.summary ? (
          <span className="reading-tool-summary" title={card.summary.summary}>
            {card.summary.summary}
          </span>
        ) : null}
        {card.skillRead ? (
          <span className="reading-skill-badge" title={card.skillRead.locationKey}>
            skill
          </span>
        ) : null}
        {Number.isFinite(card.durationSeconds) ? (
          <span className="reading-tool-duration">{formatDuration(card.durationSeconds)}</span>
        ) : null}
        {state !== 'ok' ? (
          <span className="reading-tool-state">{state === 'pending' ? '未返回' : '错误'}</span>
        ) : null}
      </button>
      {open ? <ToolItemDetail item={item} /> : null}
    </div>
  )
}

/**
 * 连续工具调用的汇聚区：
 * 默认折叠为一行摘要（显示调用次数、工具分布与总耗时），点击展开汇聚清单，
 * 清单内每条工具调用同样默认折叠，按需点击展开单次调用详情。
 */
function ToolGroupCard({ tools }: { tools: GroupedToolItem[] }) {
  const [open, setOpen] = useState(false)
  const count = tools.length
  const errorCount = tools.filter((t) => t.card.isError).length
  const pendingCount = tools.filter((t) => !t.card.hasResult).length
  const groupState = errorCount > 0 ? 'error' : pendingCount > 0 ? 'pending' : 'ok'
  const summary = useMemo(() => summarizeToolGroup(tools), [tools])
  const hasDuration = tools.some((t) => Number.isFinite(t.card.durationSeconds))
  const totalDuration = hasDuration
    ? tools.reduce((acc, t) => acc + (Number.isFinite(t.card.durationSeconds) ? Number(t.card.durationSeconds) : 0), 0)
    : null
  const hasSkill = tools.some((t) => Boolean(t.card.skillRead))

  return (
    <section className={`pichat-tool-group${open ? ' is-open' : ''}`} role="listitem" data-state={groupState}>
      <button
        type="button"
        className="pichat-tool-group-head"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="pichat-tool-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span className="status-dot" data-state={groupState} aria-hidden="true" />
        <span className="pichat-tool-group-label">工具调用 · {count} 次</span>
        {summary ? (
          <span className="pichat-tool-group-summary" title={summary}>
            {summary}
          </span>
        ) : null}
        {hasSkill ? <span className="reading-skill-badge">skill</span> : null}
        {totalDuration !== null ? (
          <span className="reading-tool-duration">{formatDuration(totalDuration)}</span>
        ) : null}
        {errorCount > 0 ? <span className="reading-tool-state">{errorCount} 失败</span> : null}
      </button>
      {open ? (
        <div className="pichat-tool-group-list" role="list">
          {tools.map((item, idx) => (
            <ToolGroupItem key={item.card.cell.recordId || idx} item={item} />
          ))}
        </div>
      ) : null}
    </section>
  )
}

function ContextCard({ card, anchor }: { card: ReadingCard; anchor: string }) {
  if (card.contextKind === 'compaction') {
    const compact = card.compact ?? {}
    const meta = [
      Number.isFinite(compact.tokensBefore) ? `${compact.tokensBefore} tokens before` : '',
      Number.isFinite(compact.retainedTailCount) ? `${compact.retainedTailCount} retained` : '',
      compact.fromHook ? 'from hook' : '',
    ]
      .filter(Boolean)
      .join(' · ')
    return (
      <section
        className="reading-context"
        data-context="compaction"
        role="listitem"
        id={anchor}
        data-record-id={card.cell.recordId}
      >
        <span className="reading-context-icon" aria-hidden="true">
          C
        </span>
        <div className="reading-context-content">
          <div className="reading-context-head">
            <span className="reading-context-title">
              {compact.kind === 'pi_compaction' ? 'Pi context compaction' : 'Context summary'}
            </span>
            <em>{meta}</em>
          </div>
          <div className="reading-context-body">
            {compact.summary ? (
              <Markdown value={compact.summary} />
            ) : (
              <span className="reading-context-missing">This compaction event carries no summary text.</span>
            )}
          </div>
        </div>
      </section>
    )
  }
  if (card.contextKind === 'skill-declaration') {
    return (
      <section
        className="reading-context"
        data-context="skill"
        role="listitem"
        id={anchor}
        data-record-id={card.cell.recordId}
      >
        <span className="reading-context-icon" aria-hidden="true">
          S
        </span>
        <div className="reading-context-content">
          <div className="reading-context-head">
            <span className="reading-context-title">Skill instruction block</span>
            <em>{card.skill?.sourceFile}</em>
          </div>
          <div className="reading-skill-name">{card.skill?.name}</div>
          {card.instruction ? (
            <details className="reading-skill-instruction">
              <summary>Skill instruction</summary>
              <div>
                <Markdown value={card.instruction} />
              </div>
            </details>
          ) : null}
        </div>
      </section>
    )
  }
  return (
    <section
      className="reading-context"
      data-context="goal"
      role="listitem"
      id={anchor}
      data-record-id={card.cell.recordId}
    >
      <span className="reading-context-icon" aria-hidden="true">
        G
      </span>
      <div className="reading-context-content">
        <div className="reading-context-head">
          <span className="reading-context-title">
            {GOAL_LABELS[card.goal?.kind ?? ''] || 'Goal control message'}
          </span>
          <em>{card.goal?.status || card.goal?.kind}</em>
        </div>
        <div className="reading-context-missing">
          Automatic goal-mode control prompt; shown as context instead of user input.
        </div>
      </div>
    </section>
  )
}

function ChatTurn({
  readingTurn,
  anchorPrefix,
}: {
  readingTurn: ProjectedReadingTurn
  anchorPrefix: string
}) {
  const blocks = useMemo(() => groupTurnCards(readingTurn.cards), [readingTurn.cards])

  return (
    <section
      className="reading-turn"
      id={`${anchorPrefix}-turn-${readingTurn.turn}`}
      data-outline-turn={readingTurn.turn}
    >
      <div className="reading-turn-head">
        <span className="reading-turn-title">Turn {readingTurn.turn}</span>
        <StatusPill status={readingTurn.status} />
      </div>
      <div role="list">
        {blocks.map((block, index) => {
          if (block.kind === 'user') return <UserCard key={index} card={block.card} />
          if (block.kind === 'assistant') return <AssistantCard key={index} card={block.card} />
          if (block.kind === 'tool-group') return <ToolGroupCard key={index} tools={block.tools} />
          return (
            <ContextCard
              key={index}
              card={block.card}
              anchor={`${anchorPrefix}-card-${readingTurn.turn}-${block.cardIndex}`}
            />
          )
        })}
      </div>
    </section>
  )
}

const LazyChatTurn = memo(function LazyChatTurn({
  readingTurn,
  eager,
  anchorPrefix,
}: {
  readingTurn: ProjectedReadingTurn
  eager: boolean
  anchorPrefix: string
}) {
  const [shown, setShown] = useState(() => eager || typeof IntersectionObserver === 'undefined')
  const ref = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (eager || shown || typeof IntersectionObserver === 'undefined') return
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShown(true)
          io.disconnect()
        }
      },
      { rootMargin: '100% 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [eager, shown])

  if (!shown) {
    return (
      <section
        className="reading-turn reading-turn-placeholder"
        id={`${anchorPrefix}-turn-${readingTurn.turn}`}
        data-outline-turn={readingTurn.turn}
        ref={ref}
        style={{ minHeight: 160 }}
        aria-busy="true"
      >
        <div className="reading-turn-head">
          <span className="reading-turn-title">Turn {readingTurn.turn}</span>
        </div>
      </section>
    )
  }

  return <ChatTurn readingTurn={readingTurn} anchorPrefix={anchorPrefix} />
})

/**
 * 投影对话轮次并校准运行态：只有会话仍在运行且是最后一轮时才保留 `running`；
 * 会话已停止或已进入后续轮次时，停在 `toolUse` / 未返回结果的轮次改为 `aborted`。
 */
export function projectChatReadingTurns(turns: unknown[], isRunning = false): ProjectedReadingTurn[] {
  const projected = projectReadingTurns(turns) as ProjectedReadingTurn[]
  return projected.map((turn, index) => {
    const isLast = index === projected.length - 1
    if (turn.status === 'running' && (!isRunning || !isLast)) {
      return { ...turn, status: 'aborted' }
    }
    return turn
  })
}

export function ChatReadingView({
  turns,
  title = 'Session',
  isRunning = false,
  children,
}: {
  turns: unknown[]
  title?: string
  isRunning?: boolean
  /** 挂在对话流末尾（.reading-thread 内部底部）的流式实时内容，共用同一个 .view-pane 滚动层。 */
  children?: ReactNode
}) {
  const readingTurns = useMemo(
    () => projectChatReadingTurns(turns, isRunning),
    [turns, isRunning],
  )
  const outline = useMemo(() => buildOutline(readingTurns, title), [readingTurns, title])
  const anchorPrefix = useId().replace(/[^a-zA-Z0-9-]/g, '')
  const paneRef = useRef<HTMLDivElement | null>(null)
  const retargetRef = useRef<number | null>(null)
  const activeTurn = useActiveReadingTurn(paneRef, anchorPrefix, readingTurns.length, true)

  useEffect(() => {
    return () => {
      if (retargetRef.current !== null) clearInterval(retargetRef.current)
    }
  }, [])

  const jumpTo = (turn: number | null, cardIndex: number | null = null, mode: string | null = null) => {
    const pane = paneRef.current
    if (!pane) return
    const aimTop = () => {
      if (turn == null && cardIndex == null) return 0
      if (turn != null && cardIndex == null && mode === 'end') return turnEndTop(pane, anchorPrefix, turn)
      const target = document.getElementById(
        cardIndex == null ? `${anchorPrefix}-turn-${turn}` : `${anchorPrefix}-card-${turn}-${cardIndex}`,
      )
      if (!target) return null
      return Math.max(0, target.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - 24)
    }
    const top = aimTop()
    if (top == null) return
    if (retargetRef.current !== null) clearInterval(retargetRef.current)
    pane.scrollTo({ top, behavior: 'auto' })
    let last: number | null = null
    let stable = 0
    const startedAt = performance.now()
    const timer = window.setInterval(() => {
      const next = aimTop()
      if (next == null || performance.now() - startedAt >= 1600) {
        clearInterval(timer)
        retargetRef.current = null
        return
      }
      pane.scrollTo({ top: next, behavior: 'auto' })
      stable = last !== null && Math.abs(next - last) <= 1 && Math.abs(next - pane.scrollTop) <= 1 ? stable + 1 : 0
      last = next
      if (stable >= 2) {
        clearInterval(timer)
        retargetRef.current = null
        pane.dispatchEvent(new Event('scroll'))
      }
    }, 120)
    retargetRef.current = timer
  }

  return (
    <div className="view-pane pichat-chat-pane" ref={paneRef}>
      <div className="reading-layout">
        <ReadingOutline outline={outline} activeTurn={activeTurn} onJump={jumpTo} />
        <div className="reading-thread">
          {readingTurns.map((readingTurn, i) => (
            <LazyChatTurn
              key={readingTurn.turn}
              readingTurn={readingTurn}
              eager={i >= readingTurns.length - 2}
              anchorPrefix={anchorPrefix}
            />
          ))}
          {children}
        </div>
      </div>
    </div>
  )
}
