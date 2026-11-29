import { Suspense, lazy, useEffect, useState } from 'react'
import { fmtDuration, fmtNum, fmtTime, fmtUsd, projectOf, type SessionExtract } from '../api'
import { useTrajectory } from '../lib/useTrajectory'
import { useReview } from '../store'

const TrajectoryViewerLazy = lazy(() =>
  import('pi-agent-trajectory-viewer').then((module) => ({ default: module.TrajectoryViewer })),
)

type DetailMode = 'summary' | 'trajectory'

function Meta({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="detail-meta-item" title={title}>
      <span className="detail-meta-label">{label}</span>
      <span className="detail-meta-value">{value}</span>
    </div>
  )
}

/** 会话详情。支持「问答摘要」快速浏览与「完整轨迹」多维分析切换。 */
export function SessionDetail({
  detail,
  error,
  selected,
  onClose,
}: {
  detail: SessionExtract | null
  error: string | null
  selected: string | null
  onClose: () => void
}) {
  const { api } = useReview()
  const [mode, setMode] = useState<DetailMode>('summary')
  const { state: trajectory, reload } = useTrajectory(api, selected, mode === 'trajectory')
  const [revision, setRevision] = useState(0)
  const turnCount =
    trajectory.status === 'loading' || trajectory.status === 'done' ? trajectory.turns.length : 0

  useEffect(() => {
    if (trajectory.status === 'loading' || trajectory.status === 'done') {
      setRevision((current) => current + 1)
    }
  }, [selected, turnCount, trajectory.status])

  if (!selected) {
    return (
      <div className="detail-empty">
        <p className="empty-state">点一个会话看正文、skills 与完整轨迹</p>
      </div>
    )
  }

  return (
    <>
      <header className="detail-header">
        <div className="detail-heading">
          <h2 className="detail-title">{detail ? projectOf(detail.cwd) : '加载中…'}</h2>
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
              value={`${fmtTime(detail.firstMessageAt)} – ${fmtTime(detail.lastMessageAt)}`}
            />
            <Meta label="请求" value={String(detail.llm.requests)} />
            <Meta label="平均上下文" value={fmtNum(detail.llm.avgContextTokens)} />
            <Meta label="平均延迟" value={fmtDuration(detail.llm.avgDurationMs)} />
            <Meta label="正文" value={`${fmtNum(detail.contentChars || null)} 字符`} />
            <Meta label="token" value={fmtNum(detail.llm.totalTokens || null)} />
            <Meta
              label="成本"
              value={detail.llm.sampled > 0 ? fmtUsd(detail.llm.totalCostUsd) : '-'}
            />
            <Meta label="版本" value={detail.piVersion === null ? '-' : String(detail.piVersion)} />
            <Meta label="id" value={detail.id.slice(0, 8)} title={detail.id} />
            <Meta label="cwd" value={detail.cwd} title={detail.cwd} />
            {detail.parentSession ? <Meta label="fork 自" value={detail.parentSession.slice(0, 8)} /> : null}
            {detail.llm.unsampled > 0 ? (
              <Meta label="无 usage" value={`${detail.llm.unsampled} 次`} />
            ) : null}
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
            <div className="trajectory-ledger review-trajectory-host">
              <Suspense fallback={<p className="notice detail-notice">加载轨迹视图…</p>}>
                <TrajectoryViewerLazy
                  turns={trajectory.turns}
                  rows={[]}
                  diagnostics={[]}
                  sessionRevision={revision}
                />
              </Suspense>
            </div>
          )}
        </div>
      ) : (
        <div className="detail-scroll">
          {error ? <p className="notice danger">{error}</p> : null}
          {!detail && !error ? <p className="notice">读取中…</p> : null}
          {detail ? (
            <>
              <section className="skills">
                <div>
                  <h3 className="block-title">skills 清单</h3>
                  {detail.skillsListed.length === 0 ? (
                    <p className="notice">无记录</p>
                  ) : (
                    <ul className="chip-list">
                      {detail.skillsListed.map((skill) => (
                        <li key={skill.name} title={skill.location}>
                          {skill.name}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div>
                  <h3 className="block-title">实际读取</h3>
                  {detail.skillsRead.length === 0 ? (
                    <p className="notice">无</p>
                  ) : (
                    <ul className="chip-list">
                      {detail.skillsRead.map((path) => (
                        <li key={path} title={path}>
                          {path.split('/').slice(-2, -1)[0] ?? path}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
              <section className="turns">
                {detail.replies.map((reply, index) => (
                  <article key={index} className="turn">
                    {detail.prompts[index] !== undefined ? (
                      <div className="turn-block turn-prompt">
                        <span className="turn-who">user</span>
                        <pre>{detail.prompts[index]}</pre>
                      </div>
                    ) : null}
                    <div className="turn-block turn-reply">
                      <span className="turn-who">assistant</span>
                      <pre>{reply}</pre>
                    </div>
                  </article>
                ))}
                {detail.prompts.length > detail.replies.length ? (
                  <article className="turn">
                    <div className="turn-block turn-prompt">
                      <span className="turn-who">user</span>
                      <pre>{detail.prompts.at(-1)}</pre>
                    </div>
                  </article>
                ) : null}
              </section>
            </>
          ) : null}
        </div>
      )}
    </>
  )
}
