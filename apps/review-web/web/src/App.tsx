import { useEffect, useMemo, useState } from 'react'
import { api, fmtNum, fmtTime, type SessionExtract, type SessionSummary } from './api'

type Day = { day: string; sessions: number }

export function App() {
  const [days, setDays] = useState<Day[]>([])
  const [day, setDay] = useState<string | null>(null)
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [detail, setDetail] = useState<SessionExtract | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api
      .days()
      .then((d) => {
        setDays(d)
        setDay((cur) => cur ?? d.at(-1)?.day ?? null)
      })
      .catch((e) => setError(String(e)))
  }, [])

  useEffect(() => {
    if (!day) return
    setSessions(null)
    setSelected(null)
    setDetail(null)
    api
      .sessions(day)
      .then(setSessions)
      .catch((e) => setError(String(e)))
  }, [day])

  useEffect(() => {
    if (!day || !selected) return
    setDetail(null)
    api
      .one(day, selected)
      .then(setDetail)
      .catch((e) => setError(String(e)))
  }, [day, selected])

  const grouped = useMemo(() => {
    if (!sessions) return null
    const byCwd = new Map<string, SessionSummary[]>()
    for (const s of sessions) {
      const list = byCwd.get(s.cwd) ?? []
      list.push(s)
      byCwd.set(s.cwd, list)
    }
    return [...byCwd.entries()].sort((a, b) => b[1].length - a[1].length)
  }, [sessions])

  const totals = useMemo(() => {
    if (!sessions) return null
    let requests = 0
    let tokens = 0
    let ctxSum = 0
    let ctxN = 0
    let durSum = 0
    let durN = 0
    for (const s of sessions) {
      requests += s.llm.requests
      tokens += s.llm.totalTokens
      if (s.llm.avgContextTokens !== null) {
        ctxSum += s.llm.avgContextTokens * s.llm.sampled
        ctxN += s.llm.sampled
      }
      if (s.llm.avgDurationMs !== null) {
        durSum += s.llm.avgDurationMs * s.llm.requests
        durN += s.llm.requests
      }
    }
    return { requests, tokens, ctx: ctxN ? ctxSum / ctxN : null, dur: durN ? durSum / durN : null }
  }, [sessions])

  return (
    <div className="layout">
      <aside className="days">
        <h1>review-web</h1>
        {error && <p className="error">{error}</p>}
        <ul>
          {days
            .slice()
            .reverse()
            .map((d) => (
              <li key={d.day} className={d.day === day ? 'active' : ''} onClick={() => setDay(d.day)}>
                <span className="day">{d.day}</span>
                <span className="n">{d.sessions}</span>
              </li>
            ))}
        </ul>
      </aside>
      <section className="list">
        {day && (
          <>
            <header>
              <strong>{day}</strong>
              {sessions && (
                <span className="muted">
                  {sessions.length} 个会话 · {totals?.requests} 次请求 · {fmtNum(totals?.tokens ?? null)} tokens · 平均上下文{' '}
                  {fmtNum(totals?.ctx ?? null)} · 平均延迟 {totals?.dur != null ? `${(totals.dur / 1000).toFixed(1)}s` : '-'}
                </span>
              )}
            </header>
            {sessions === null && <p className="muted">提取中…</p>}
            {grouped?.map(([cwd, list]) => (
              <div key={cwd} className="group">
                <div className="cwd">{cwd}</div>
                {list.map((s) => (
                  <div
                    key={s.id}
                    className={`row ${s.id === selected ? 'active' : ''}`}
                    onClick={() => setSelected(s.id)}
                  >
                    <span className="time">{fmtTime(s.firstMessageAt)}</span>
                    <span className="time">{fmtTime(s.lastMessageAt)}</span>
                    <span className="id">{s.id.slice(0, 8)}</span>
                    {s.parentSession && <span className="tag">fork</span>}
                    <span className="muted">
                      {s.prompts} 问 {s.replies} 答
                    </span>
                    <span className="muted">{s.llm.requests} 次</span>
                    <span className="muted">{fmtNum(s.llm.totalTokens || null)} tok</span>
                  </div>
                ))}
              </div>
            ))}
          </>
        )}
      </section>
      <section className="detail">
        {selected && !detail && <p className="muted">加载中…</p>}
        {detail && (
          <>
            <header>
              <div className="cwd">{detail.cwd}</div>
              <div className="muted">
                {fmtTime(detail.firstMessageAt)} 到 {fmtTime(detail.lastMessageAt)} · {detail.llm.requests} 次请求 · 平均上下文{' '}
                {fmtNum(detail.llm.avgContextTokens)} · 平均延迟{' '}
                {detail.llm.avgDurationMs != null ? `${(detail.llm.avgDurationMs / 1000).toFixed(1)}s` : '-'} ·{' '}
                {fmtNum(detail.llm.totalTokens || null)} tokens
                {detail.llm.unsampled > 0 && <span className="tag"> {detail.llm.unsampled} 次无 usage</span>}
              </div>
            </header>
            <div className="skills">
              <div>
                <strong>skills 清单</strong>
                <ul>
                  {detail.skillsListed.length === 0 && <li className="muted">无记录</li>}
                  {detail.skillsListed.map((s) => (
                    <li key={s.name} title={s.location}>
                      {s.name}
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <strong>实际读取</strong>
                <ul>
                  {detail.skillsRead.length === 0 && <li className="muted">无</li>}
                  {detail.skillsRead.map((p) => (
                    <li key={p} title={p}>
                      {p.split('/').slice(-2, -1)[0] ?? p}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
            <div className="turns">
              {detail.replies.map((r, i) => (
                <div key={i} className="turn">
                  {detail.prompts[i] !== undefined && (
                    <div className="prompt">
                      <span className="who">user</span>
                      <pre>{detail.prompts[i]}</pre>
                    </div>
                  )}
                  <div className="reply">
                    <span className="who">assistant</span>
                    <pre>{r}</pre>
                  </div>
                </div>
              ))}
              {detail.prompts.length > detail.replies.length && (
                <div className="prompt">
                  <span className="who">user</span>
                  <pre>{detail.prompts.at(-1)}</pre>
                </div>
              )}
            </div>
          </>
        )}
        {!selected && <p className="muted">点一个会话看详情</p>}
      </section>
    </div>
  )
}
