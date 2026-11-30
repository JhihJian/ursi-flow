import {
  formatDuration,
  formatIoTps,
  formatStartClock,
  formatTokenCount,
  phaseBadgeLabel,
  type AgentSessionCardModel,
} from '../types'

export interface AgentSessionCardProps {
  card: AgentSessionCardModel
  selected: boolean
  now: number
  onSelect: (card: AgentSessionCardModel) => void
  onOpenSession?: (card: AgentSessionCardModel) => void
  onOpenDirectory?: (card: AgentSessionCardModel) => void
}

const CARRIER_LABELS: Record<AgentSessionCardModel['carrier'], string> = {
  web: 'WEB',
  cli: 'CLI',
  task: 'TASK',
  subagent: 'SUBAGENT',
}

export function AgentSessionCard({
  card,
  selected,
  now,
  onSelect,
  onOpenSession,
  onOpenDirectory,
}: AgentSessionCardProps) {
  const isOutput = card.phase.category === 'output'
  const badge = phaseBadgeLabel(card.phase)
  const totalElapsed = formatDuration(Math.max(0, now - card.startedAt))
  const phaseElapsed = formatDuration(Math.max(0, now - card.phase.since))
  const startClock = formatStartClock(card.startedAt, now)

  const className = [
    'agent-card',
    isOutput ? 'is-output' : 'is-wait',
    `substate-${card.phase.substate.replace(/_/g, '-')}`,
    selected ? 'is-selected' : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <article
      className={className}
      data-card-id={card.cardId}
      data-phase-category={card.phase.category}
      data-phase-substate={card.phase.substate}
      tabIndex={0}
      role="button"
      aria-pressed={selected}
      aria-label={`${card.agentType.toUpperCase()} · ${card.title} · ${badge.substateLabel}`}
      onClick={() => onSelect(card)}
      onDoubleClick={() => onOpenSession?.(card)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect(card)
        }
      }}
    >
      {/* 1. 顶栏：执行的 Agent 类型（如 pi、agy）、运行载体、模型与实时一级/二级状态徽章 */}
      <header className="agent-card-head">
        <div className="agent-card-identity">
          <span className="agent-type-badge" data-agent={card.agentType}>
            {card.agentType.toUpperCase()}
          </span>
          <span className="agent-carrier-tag">{CARRIER_LABELS[card.carrier]}</span>
          {card.tmuxPane ? <span className="agent-pane-tag">tmux {card.tmuxPane}</span> : null}
          {card.model ? (
            <span className="agent-model-name" title={card.model}>
              {card.model}
            </span>
          ) : null}
        </div>
        <div className="agent-phase-pill" data-category={card.phase.category} data-substate={card.phase.substate}>
          <span className="agent-phase-dot" aria-hidden="true" />
          <span className="agent-phase-cat">{badge.categoryLabel}</span>
          <span className="agent-phase-sep">·</span>
          <span className="agent-phase-sub">{badge.substateLabel}</span>
        </div>
      </header>

      {/* 2. 会话的标题和描述（用户意图的缩写） */}
      <div className="agent-card-body">
        <h3 className="agent-card-title" title={card.title}>
          {card.title}
        </h3>
        <p className="agent-card-desc" title={card.description}>
          {card.description}
        </p>
      </div>

      {/* 4. 会话当前状态条：output 时显示 I/O TPS，wait 时显示等待对象与耗时 */}
      <div className="agent-card-live-bar" data-category={card.phase.category}>
        {card.phase.category === 'output' ? (
          <>
            <span className="agent-live-detail">{badge.detailText}</span>
            <span className="agent-io-tps" data-testid="card-io-tps">
              {formatIoTps(card.phase.metrics)}
            </span>
          </>
        ) : (
          <>
            <span className="agent-live-detail" title={badge.detailText ?? undefined}>
              {badge.detailText}
            </span>
            <span className="agent-wait-elapsed" title="当前等待状态持续时间">
              等待 {phaseElapsed}
            </span>
          </>
        )}
      </div>

      {/* 3. 会话累计状态：所在项目目录、开始时间、已完成对话轮数、已用 Token */}
      <dl className="agent-card-stats">
        <div className="agent-stat-cell is-project">
          <dt>项目目录</dt>
          <dd title={card.cwd || card.locationUri}>
            {onOpenDirectory && card.cwd ? (
              <button
                type="button"
                className="agent-project-link"
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenDirectory(card)
                }}
                title={`在文件管理器打开 ${card.cwd}`}
              >
                <span className="agent-project-name">{card.projectName}</span>
                <span className="agent-project-path">{card.cwd}</span>
              </button>
            ) : (
              <>
                <span className="agent-project-name">{card.projectName}</span>
                {card.cwd ? <span className="agent-project-path">{card.cwd}</span> : null}
              </>
            )}
          </dd>
        </div>

        <div className="agent-stat-cell">
          <dt>开始时间</dt>
          <dd title={new Date(card.startedAt).toLocaleString()}>
            <span>{startClock}</span>
            <span className="agent-stat-sub">（{totalElapsed}）</span>
          </dd>
        </div>

        <div className="agent-stat-cell">
          <dt>完成对话</dt>
          <dd>
            <span>{card.completedTurns} 轮</span>
          </dd>
        </div>

        <div className="agent-stat-cell">
          <dt>Token 用量</dt>
          <dd
            title={`总计: ${card.tokens.total.toLocaleString()} (In: ${card.tokens.input.toLocaleString()}, Out: ${card.tokens.output.toLocaleString()}, CacheRead: ${card.tokens.cacheRead.toLocaleString()})`}
          >
            <span>{formatTokenCount(card.tokens.total)}</span>
            {card.tokens.contextTokens !== null && card.tokens.contextTokens > 0 ? (
              <span className="agent-stat-sub">ctx {formatTokenCount(card.tokens.contextTokens)}</span>
            ) : null}
          </dd>
        </div>
      </dl>

      {onOpenSession ? (
        <footer className="agent-card-foot">
          <span className="agent-card-id" title={card.sessionId}>
            #{card.sessionId.slice(0, 8)}
          </span>
          <button
            type="button"
            className="agent-card-action"
            onClick={(e) => {
              e.stopPropagation()
              onOpenSession(card)
            }}
          >
            打开会话 →
          </button>
        </footer>
      ) : null}
    </article>
  )
}
