import { useMemo, useState } from 'react'
import {
  useExternalTrajectory,
  type CanonicalStep,
  type CanonicalTurn,
} from '../lib/trajectory'

type FilterMode = 'all' | 'dialog' | 'tools'

export function TrajectoryPanel(props: {
  apiBaseUrl: string
  runtimeDir: string
  runId: string
  stepId: string | undefined
  sessionId: string | undefined
  sessionDir: string | undefined
  logDir: string | undefined
}) {
  const [filter, setFilter] = useState<FilterMode>('all')
  const { index, turns, loading, loadingMore, hasMore, error, loadEarlier } =
    useExternalTrajectory(props)

  const filteredTurns = useMemo(() => {
    if (filter === 'all') return turns
    return turns
      .map((turn): CanonicalTurn => ({
        ...turn,
        steps: turn.steps.filter((step) => {
          if (filter === 'dialog') {
            return (
              step.kind === 'user' ||
              (step.kind === 'assistant' && step.text.length > 0)
            )
          }
          return (
            step.kind === 'tool_result' ||
            (step.kind === 'assistant' && step.toolCalls.length > 0)
          )
        }),
      }))
      .filter((t) => t.steps.length > 0)
  }, [turns, filter])

  if (!props.stepId && !props.sessionId) {
    return <p className="flow-empty">请选择一个已执行的 Agent 节点或步骤查看会话轨迹。</p>
  }

  return (
    <div className="flow-traj">
      <div className="flow-traj-toolbar">
        <div className="flow-traj-meta">
          {index ? (
            <>
              <span className="flow-chip" title={index.sessionId}>
                session: {index.sessionId.slice(0, 12)}
              </span>
              <span className="flow-count">
                {index.turns.length} 轮 · {(index.len / 1024).toFixed(1)} KB
              </span>
            </>
          ) : null}
        </div>
        <div className="flow-traj-filters">
          {(
            [
              ['all', '全部'],
              ['dialog', '仅对话'],
              ['tools', '仅工具'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`flow-tab${filter === key ? ' is-active' : ''}`}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {loading ? <p className="flow-empty">正在加载会话轨迹...</p> : null}
      {error ? <p className="flow-error">{error}</p> : null}

      {!loading && !error && filteredTurns.length === 0 ? (
        <p className="flow-empty">暂无匹配的会话内容。</p>
      ) : null}

      {hasMore ? (
        <div className="flow-traj-more">
          <button
            type="button"
            className="flow-link"
            disabled={loadingMore}
            onClick={() => void loadEarlier()}
          >
            {loadingMore ? '加载中...' : '加载更早的轮次'}
          </button>
        </div>
      ) : null}

      <div className="flow-traj-scroll">
        {filteredTurns.map((turn) => (
          <div key={turn.turn} className="flow-traj-turn">
            <div className="flow-traj-turn-head">
              <span>{turn.turn === 0 ? '前置上下文' : `Turn #${turn.turn}`}</span>
              {turn.at ? (
                <span className="flow-traj-time">
                  {new Date(turn.at).toLocaleTimeString('zh-CN', { hour12: false })}
                </span>
              ) : null}
            </div>
            <div className="flow-traj-steps">
              {turn.steps.map((step, idx) => (
                <StepItem key={step.id ?? `${turn.turn}-${idx}`} step={step} filter={filter} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

function StepItem({ step, filter }: { step: CanonicalStep; filter: FilterMode }) {
  const [showThinking, setShowThinking] = useState(false)
  const [showToolResult, setShowToolResult] = useState(false)

  if (step.kind === 'user') {
    return (
      <div className="flow-traj-step is-user">
        <div className="flow-traj-role">User</div>
        <pre className="flow-traj-pre">{step.text}</pre>
      </div>
    )
  }

  if (step.kind === 'assistant') {
    const tokenSummary = step.tokens?.total
      ? `${step.tokens.total.toLocaleString()} tok`
      : null
    return (
      <div className="flow-traj-step is-assistant">
        <div className="flow-traj-role">
          <span>Assistant</span>
          <span className="flow-traj-badges">
            {step.model ? <span className="flow-chip">{step.model}</span> : null}
            {tokenSummary ? <span className="flow-count">{tokenSummary}</span> : null}
          </span>
        </div>

        {filter !== 'tools' && step.thinking.length > 0 ? (
          <div className="flow-traj-collapse">
            <button
              type="button"
              className="flow-traj-toggle"
              onClick={() => setShowThinking((v) => !v)}
            >
              {showThinking ? '▾' : '▸'} thinking ({step.thinking.join('').length} 字符)
            </button>
            {showThinking ? (
              <pre className="flow-traj-pre is-thinking">{step.thinking.join('\n\n')}</pre>
            ) : null}
          </div>
        ) : null}

        {filter !== 'tools' && step.text.length > 0 ? (
          <pre className="flow-traj-pre">{step.text.join('\n\n')}</pre>
        ) : null}

        {filter !== 'dialog' && step.toolCalls.length > 0 ? (
          <ul className="flow-traj-calls">
            {step.toolCalls.map((tc, i) => (
              <li key={i} className="flow-traj-call">
                <code>{tc.name}</code>
                {tc.argsSummary ? <span className="flow-traj-args">{tc.argsSummary}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    )
  }

  if (step.kind === 'tool_result') {
    return (
      <div className={`flow-traj-step is-tool${step.isError ? ' is-error' : ''}`}>
        <button
          type="button"
          className="flow-traj-toggle"
          onClick={() => setShowToolResult((v) => !v)}
        >
          {showToolResult ? '▾' : '▸'} {step.toolName}
          {step.isError ? ' [error]' : ''} ({step.totalChars} 字符)
        </button>
        {showToolResult ? <pre className="flow-traj-pre">{step.preview}</pre> : null}
      </div>
    )
  }

  return (
    <div className="flow-traj-step is-system">
      <div className="flow-traj-role">{step.label}</div>
      {step.text ? <pre className="flow-traj-pre">{step.text}</pre> : null}
    </div>
  )
}
