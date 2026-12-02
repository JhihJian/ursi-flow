import { useEffect, useMemo, useState } from 'react'
import { useAgentStore } from '../store'
import { formatTokenCount, type AgentSessionCardModel } from '../types'
import { AgentSessionCard } from './AgentSessionCard'

export interface AgentCardBoardProps {
  selectedId: string | null
  onSelect: (card: AgentSessionCardModel | null) => void
  onOpenSession?: (card: AgentSessionCardModel) => void
  onOpenDirectory?: (card: AgentSessionCardModel) => void
}

export function AgentCardBoard({
  selectedId,
  onSelect,
  onOpenSession,
  onOpenDirectory,
}: AgentCardBoardProps) {
  const {
    cards,
    filteredCards,
    loading,
    error,
    sourceMode,
    filter,
    setFilter,
    query,
    setQuery,
    reload,
  } = useAgentStore()

  // 1 秒节拍驱动等待时长与运行时长刷新
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const stats = useMemo(() => {
    let outputCount = 0
    let waitCount = 0
    let totalTokens = 0
    let totalTurns = 0
    for (const card of cards) {
      if (card.phase.category === 'output') outputCount += 1
      else waitCount += 1
      totalTokens += card.tokens.total
      totalTurns += card.completedTurns
    }
    return {
      total: cards.length,
      outputCount,
      waitCount,
      totalTokens,
      totalTurns,
    }
  }, [cards])

  return (
    <div className="agent-board">
      <header className="agent-board-header">
        <div className="agent-board-heading">
          <div className="agent-board-title-row">
            <h2 className="agent-board-title">活跃 Agent 会话</h2>
            <span className="agent-sync-badge" data-mode={sourceMode}>
              {sourceMode === 'stream' ? 'LIVE SSE' : 'POLL'}
            </span>
          </div>
          <p className="agent-board-subtitle">
            实时聚合各 Agent 运行时状态、意图摘要、轮次与 I/O 速率
          </p>
        </div>

        <div className="agent-kpi-row">
          <div className="agent-kpi">
            <span className="agent-kpi-label">活跃总数</span>
            <span className="agent-kpi-value">{stats.total}</span>
          </div>
          <div className="agent-kpi">
            <span className="agent-kpi-label">OUTPUT</span>
            <span className="agent-kpi-value is-emphasis">{stats.outputCount}</span>
          </div>
          <div className="agent-kpi">
            <span className="agent-kpi-label">WAIT</span>
            <span className="agent-kpi-value">{stats.waitCount}</span>
          </div>
          <div className="agent-kpi">
            <span className="agent-kpi-label">总轮次</span>
            <span className="agent-kpi-value">{stats.totalTurns}</span>
          </div>
          <div className="agent-kpi">
            <span className="agent-kpi-label">累计 TOKEN</span>
            <span className="agent-kpi-value">{formatTokenCount(stats.totalTokens)}</span>
          </div>
        </div>

        <div className="agent-toolbar">
          <div className="agent-filter-tabs" role="tablist" aria-label="状态筛选">
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              className={`agent-filter-tab${filter === 'all' ? ' is-active' : ''}`}
              onClick={() => setFilter('all')}
            >
              全部 ({stats.total})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'output'}
              className={`agent-filter-tab${filter === 'output' ? ' is-active' : ''}`}
              onClick={() => setFilter('output')}
            >
              输出中 ({stats.outputCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'wait'}
              className={`agent-filter-tab${filter === 'wait' ? ' is-active' : ''}`}
              onClick={() => setFilter('wait')}
            >
              等待中 ({stats.waitCount})
            </button>
          </div>

          <input
            type="search"
            className="agent-search-input"
            placeholder="过滤标题、意图、目录、模型或状态…"
            aria-label="过滤活跃会话"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />

          <button type="button" className="agent-btn" onClick={reload} title="刷新列表">
            刷新
          </button>
        </div>
      </header>

      {error ? (
        <div className="agent-notice is-error" role="alert">
          连接会话数据源失败：{error}
        </div>
      ) : null}

      <div className="agent-board-scroll">
        {loading && cards.length === 0 ? (
          <div className="agent-empty-state">正在同步活跃 Agent 会话…</div>
        ) : filteredCards.length === 0 ? (
          <div className="agent-empty-state">
            {cards.length === 0
              ? '当前没有活跃的 Agent 会话。在 Pi 对话页或终端发起会话后，卡片将实时出现在此处。'
              : '没有匹配当前筛选条件的活跃会话。'}
          </div>
        ) : (
          <div className="agent-card-grid" role="list">
            {filteredCards.map((card) => (
              <AgentSessionCard
                key={card.cardId}
                card={card}
                selected={selectedId === card.cardId}
                now={now}
                onSelect={(picked) =>
                  onSelect(selectedId === picked.cardId ? null : picked)
                }
                onOpenSession={onOpenSession}
                onOpenDirectory={onOpenDirectory}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
