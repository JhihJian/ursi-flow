import { useState } from 'react'
import {
  displayWorkspace,
  fmtDuration,
  fmtNum,
  fmtTime,
  fmtUsd,
  projectOf,
  type QaTurn,
  type SessionDetail as SessionDetailModel,
} from '../api'
import { useTrajectory } from '../lib/useTrajectory'
import { useReview } from '../store'
import { CanonicalTrajectory } from './CanonicalTrajectory'

type DetailMode = 'summary' | 'trajectory'

function Meta({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="detail-meta-item" title={title}>
      <span className="detail-meta-label">{label}</span>
      <span className="detail-meta-value">{value}</span>
    </div>
  )
}

function TurnDigestCard({ turn, agent }: { turn: QaTurn; agent: string }) {
  const [expanded, setExpanded] = useState(false)
  const hasMid = turn.replies.length > 2
  const visibleReplies = hasMid && !expanded ? [turn.replies[turn.replies.length - 1]] : turn.replies

  return (
    <article className="turn">
      {turn.prompt !== null ? (
        <div className="turn-block turn-prompt">
          <span className="turn-who">user</span>
          <pre>{turn.prompt}</pre>
        </div>
      ) : null}
      {hasMid ? (
        <div className="turn-mid-bar">
          <button
            type="button"
            className="traj-toggle"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '▾ 收起中间回复' : `▸ 展开过程 ${turn.replies.length - 1} 条回复`}
          </button>
        </div>
      ) : null}
      {visibleReplies.map((reply, rIndex) => (
        <div key={rIndex} className="turn-block turn-reply">
          <span className="turn-who">{agent}</span>
          <pre>{reply}</pre>
        </div>
      ))}
    </article>
  )
}

/** 会话详情。支持「问答摘要」快速浏览与「完整轨迹」通用渲染切换。 */
export function SessionDetail({
  detail,
  error,
  selected,
  onClose,
}: {
  detail: SessionDetailModel | null
  error: string | null
  selected: string | null
  onClose: () => void
}) {
  const { api } = useReview()
  const [mode, setMode] = useState<DetailMode>('summary')
  const { state: trajectory, reload } = useTrajectory(api, selected, mode === 'trajectory')

  if (!selected) {
    return (
      <div className="detail-empty">
        <p className="empty-state">点一个会话看正文与完整轨迹</p>
      </div>
    )
  }

  const unsampled = detail ? Math.max(0, detail.llm.requests - detail.llm.sampled) : 0

  return (
    <>
      <header className="detail-header">
        <div className="detail-heading">
          <h2
            className="detail-title"
            title={detail ? `${displayWorkspace(detail.workspace)} · ${detail.id}` : undefined}
          >
            {detail ? (
              <>
                <span className="tag">{detail.agent}</span> {projectOf(detail.workspace)}
              </>
            ) : (
              '加载中…'
            )}
          </h2>
          <div className="detail-tabs" role="tablist" aria-label="详情视图">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'summary'}
              className={`btn btn-sm detail-tab${mode === 'summary' ? ' is-active' : ''}`}
              onClick={() => setMode('summary')}
            >
              问答摘要
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'trajectory'}
              className={`btn btn-sm detail-tab${mode === 'trajectory' ? ' is-active' : ''}`}
              onClick={() => setMode('trajectory')}
            >
              完整轨迹
            </button>
          </div>
          {mode === 'trajectory' ? (
            <button type="button" className="btn btn-sm" onClick={() => void reload()}>
              重读
            </button>
          ) : null}
          <button type="button" className="btn btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>
        {detail ? (
          <div className="detail-meta">
            <Meta
              label="时间"
              value={`${fmtTime(detail.startedAt)} – ${fmtTime(detail.lastActivityAt)}`}
            />
            <Meta label="请求" value={String(detail.llm.requests)} />
            <Meta label="平均上下文" value={fmtNum(detail.llm.avgContextTokens)} />
            <Meta label="平均延迟" value={fmtDuration(detail.llm.avgDurationMs)} />
            <Meta label="正文" value={`${fmtNum(detail.contentChars || null)} 字符`} />
            <Meta label="token" value={fmtNum(detail.llm.totalTokens)} />
            <Meta label="成本" value={fmtUsd(detail.llm.totalCostUsd)} />
            {detail.title ? <Meta label="标题" value={detail.title} title={detail.title} /> : null}
            {detail.parentId ? (
              <Meta
                label={detail.agent === 'pi' ? 'fork 自' : '派生自'}
                value={detail.parentId.slice(0, 8)}
                title={detail.parentId}
              />
            ) : null}
            {unsampled > 0 ? <Meta label="无 usage" value={`${unsampled} 次`} /> : null}
          </div>
        ) : null}
      </header>

      {mode === 'trajectory' ? (
        <div className="detail-trajectory">
          {trajectory.status === 'error' ? (
            <p className="notice danger detail-notice">{trajectory.message}</p>
          ) : trajectory.status === 'indexing' || trajectory.status === 'idle' ? (
            <p className="notice detail-notice">读取会话索引…</p>
          ) : (
            <CanonicalTrajectory
              turns={trajectory.turns}
              loading={trajectory.status === 'loading'}
              loaded={trajectory.status === 'loading' ? trajectory.loaded : 1}
              total={trajectory.status === 'loading' ? trajectory.total : 1}
            />
          )}
        </div>
      ) : (
        <div className="detail-scroll">
          {error ? <p className="notice danger">{error}</p> : null}
          {!detail && !error ? <p className="notice">读取中…</p> : null}
          {detail ? (
            <section className="turns">
              {detail.turns.map((turn, index) => (
                <TurnDigestCard key={index} turn={turn} agent={detail.agent} />
              ))}
              {detail.turns.length === 0 ? (
                <p className="notice">没有提取到文本消息</p>
              ) : null}
            </section>
          ) : null}
        </div>
      )}
    </>
  )
}
