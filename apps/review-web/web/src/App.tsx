import { useEffect, useMemo, useRef, useState } from 'react'
import { api, type DaySummary, type SessionExtract, type SessionSummary } from './api'
import { DayList } from './components/DayList'
import { SessionDetail } from './components/SessionDetail'
import { SessionTable } from './components/SessionTable'
import { cx } from './lib/ui'

/** 从地址栏读初始状态，刷新与分享链接都靠它。 */
function readQuery(): { day: string | null; session: string | null } {
  const params = new URLSearchParams(window.location.search)
  return { day: params.get('day'), session: params.get('session') }
}

function writeQuery(day: string | null, session: string | null) {
  const params = new URLSearchParams()
  if (day) params.set('day', day)
  if (session) params.set('session', session)
  const search = params.toString()
  window.history.replaceState(null, '', search ? `?${search}` : window.location.pathname)
}

export function App() {
  const initial = useRef(readQuery())
  const [days, setDays] = useState<DaySummary[] | null>(null)
  const [daysError, setDaysError] = useState<string | null>(null)
  const [day, setDay] = useState<string | null>(initial.current.day)
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null)
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(initial.current.session)
  const [detail, setDetail] = useState<SessionExtract | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)
  // 已读过的会话不重复拉：来回点同一天里的几个会话不该每次等一次 mmap 精读。
  const cache = useRef(new Map<string, SessionExtract>())

  useEffect(() => {
    api
      .days()
      .then((list) => {
        setDays(list)
        setDay((cur) => cur ?? list.at(-1)?.day ?? null)
      })
      .catch((error: unknown) => setDaysError(error instanceof Error ? error.message : String(error)))
  }, [])

  useEffect(() => {
    if (!day) return
    setSessions(null)
    setSessionsError(null)
    api
      .sessions(day)
      .then(setSessions)
      .catch((error: unknown) => setSessionsError(error instanceof Error ? error.message : String(error)))
  }, [day])

  // 切日时丢掉不属于该日的选中项，但保留缓存：回到原日期仍命中。
  useEffect(() => {
    if (!sessions) return
    if (selected && !sessions.some((s) => s.id === selected)) {
      setSelected(null)
      setDetail(null)
      setDetailError(null)
    }
  }, [sessions, selected])

  useEffect(() => {
    if (!day || !selected) {
      setDetail(null)
      setDetailError(null)
      return
    }
    const hit = cache.current.get(selected)
    if (hit) {
      setDetail(hit)
      setDetailError(null)
      return
    }
    setDetailError(null)
    let cancelled = false
    api
      .one(day, selected)
      .then((full) => {
        cache.current.set(full.id, full)
        if (!cancelled) setDetail(full)
      })
      .catch((error: unknown) => {
        if (!cancelled) setDetailError(error instanceof Error ? error.message : String(error))
      })
    return () => {
      cancelled = true
    }
  }, [day, selected])

  useEffect(() => {
    writeQuery(day, selected)
  }, [day, selected])

  const groupCounts = useMemo(() => {
    const byCwd = new Map<string, number>()
    for (const s of sessions ?? []) byCwd.set(s.cwd, (byCwd.get(s.cwd) ?? 0) + 1)
    return byCwd
  }, [sessions])

  return (
    <div className={cx('app', selected && 'has-selection')}>
      <aside className="panel-sidebar">
        <DayList days={days} day={day} error={daysError} onPick={setDay} />
      </aside>
      <section className="panel-list">
        <SessionTable
          day={day}
          sessions={sessions}
          error={sessionsError}
          selected={selected}
          onSelect={setSelected}
          groupCounts={groupCounts}
        />
      </section>
      <section className="panel-detail">
        <SessionDetail
          detail={detail}
          error={detailError}
          selected={selected}
          onClose={() => setSelected(null)}
        />
      </section>
    </div>
  )
}
