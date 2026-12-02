import { useMemo, useState } from 'react'
import { fmtNum, fmtTime } from '../api'
import type { CanonicalStep, CanonicalTurn } from '../lib/useTrajectory'

type StepFilter = 'all' | 'dialog' | 'tools'

function StepItem({ step }: { step: CanonicalStep }) {
  const [openThinking, setOpenThinking] = useState(false)
  const [openToolResult, setOpenToolResult] = useState(false)

  if (step.kind === 'user') {
    return (
      <div className="traj-step traj-user">
        <div className="traj-step-head">
          <span className="traj-role">user</span>
          <span className="traj-at">{fmtTime(step.at)}</span>
        </div>
        <pre className="traj-pre">{step.text}</pre>
      </div>
    )
  }

  if (step.kind === 'assistant') {
    return (
      <div className="traj-step traj-assistant">
        <div className="traj-step-head">
          <span className="traj-role">assistant</span>
          {step.model ? <span className="tag">{step.model}</span> : null}
          {step.tokens ? (
            <span className="traj-tok">
              in {fmtNum(step.tokens.input)} · out {fmtNum(step.tokens.output)}
              {step.tokens.cacheRead > 0 ? ` · cache ${fmtNum(step.tokens.cacheRead)}` : ''}
            </span>
          ) : null}
          <span className="traj-at">{fmtTime(step.at)}</span>
        </div>

        {step.thinking ? (
          <div className="traj-sub">
            <button
              type="button"
              className="traj-toggle"
              onClick={() => setOpenThinking((v) => !v)}
            >
              {openThinking ? '▾' : '▸'} thinking ({fmtNum(step.thinking.length)} 字符)
            </button>
            {openThinking ? <pre className="traj-pre traj-muted">{step.thinking}</pre> : null}
          </div>
        ) : null}

        {step.text ? <pre className="traj-pre">{step.text}</pre> : null}

        {step.toolCalls.length > 0 ? (
          <ul className="traj-calls">
            {step.toolCalls.map((tc, idx) => (
              <li key={idx} className="traj-call">
                <span className="traj-call-name">{tc.name}</span>
                {tc.argsSummary ? <span className="traj-call-args">{tc.argsSummary}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    )
  }

  if (step.kind === 'tool_result') {
    return (
      <div className={`traj-step traj-tool${step.isError ? ' is-error' : ''}`}>
        <div className="traj-step-head">
          <button
            type="button"
            className="traj-toggle"
            onClick={() => setOpenToolResult((v) => !v)}
          >
            {openToolResult ? '▾' : '▸'} {step.toolName ?? 'tool_result'}
            {step.isError ? ' [error]' : ''} ({fmtNum(step.totalChars)} 字符)
          </button>
          <span className="traj-at">{fmtTime(step.at)}</span>
        </div>
        {openToolResult && step.preview ? <pre className="traj-pre traj-muted">{step.preview}</pre> : null}
      </div>
    )
  }

  return (
    <div className={`traj-step traj-sys${step.kind === 'error' ? ' is-error' : ''}`}>
      <div className="traj-step-head">
        <span className="traj-role">{step.label}</span>
        <span className="traj-at">{fmtTime(step.at)}</span>
      </div>
      <pre className="traj-pre traj-muted">{step.text}</pre>
    </div>
  )
}

/** 通用多 Agent 轨迹视图：只消费 CanonicalTurn / CanonicalStep，与底层日志格式解耦。 */
export function CanonicalTrajectory({
  turns,
  loading,
  loaded,
  total,
}: {
  turns: CanonicalTurn[]
  loading: boolean
  loaded: number
  total: number
}) {
  const [filter, setFilter] = useState<StepFilter>('all')

  const visibleTurns = useMemo(() => {
    if (filter === 'all') return turns
    return turns
      .map((t) => ({
        ...t,
        steps: t.steps.filter((s) =>
          filter === 'dialog'
            ? s.kind === 'user' || (s.kind === 'assistant' && Boolean(s.text))
            : s.kind === 'tool_result' || (s.kind === 'assistant' && s.toolCalls.length > 0),
        ),
      }))
      .filter((t) => t.steps.length > 0)
  }, [turns, filter])

  return (
    <div className="traj-view">
      <div className="traj-toolbar">
        <div className="traj-filters" role="group" aria-label="轨迹筛选">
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
              className={`btn btn-sm${filter === key ? ' is-active' : ''}`}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="traj-progress">
          {loading && total > 0
            ? `已加载 ${Math.round((loaded / total) * 100)}%`
            : `${turns.length} 轮`}
        </span>
      </div>

      <div className="traj-scroll">
        {visibleTurns.length === 0 ? (
          <p className="notice">{loading ? '加载轨迹中…' : '暂无轨迹内容'}</p>
        ) : (
          visibleTurns.map((turn) => (
            <section key={turn.turn} className="traj-turn">
              <header className="traj-turn-head">
                <span>{turn.turn === 0 ? '前置上下文' : `Turn #${turn.turn}`}</span>
                <span>{fmtTime(turn.at)}</span>
              </header>
              <div className="traj-turn-steps">
                {turn.steps.map((step) => (
                  <StepItem key={step.line} step={step} />
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  )
}
