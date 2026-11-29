import { useEffect, useRef, useState } from 'react'
import { DayList } from './components/DayList'
import { SessionDetail } from './components/SessionDetail'
import { SessionTable } from './components/SessionTable'
import type { SessionSummary } from './api'
import { ReviewProvider, useReview, useSessionDetail } from './store'

/** 从地址栏读初始状态，刷新与分享链接都靠它。独立入口专有，进工作区外壳后由外壳管路由。 */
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

function groupCountsOf(sessions: SessionSummary[] | null): Map<string, number> {
  const counts = new Map<string, number>()
  for (const session of sessions ?? []) counts.set(session.cwd, (counts.get(session.cwd) ?? 0) + 1)
  return counts
}

/** 独立入口：三栏铺满视口，日期、会话表、正文并排。 */
function StandalonePage({ initialSession }: { initialSession: string | null }) {
  const { days, daysError, day, pickDay, sessions, sessionsError } = useReview()
  const [selected, setSelected] = useState<string | null>(initialSession)
  const { detail, detailError } = useSessionDetail(selected)
  const groupCounts = groupCountsOf(sessions)

  // 换日期后旧会话不再属于当天。
  useEffect(() => {
    if (!sessions || !selected) return
    if (!sessions.some((item) => item.id === selected)) setSelected(null)
  }, [sessions, selected])

  useEffect(() => {
    writeQuery(day, selected)
  }, [day, selected])

  return (
    <div className={`review-module review-app${selected ? ' has-selection' : ''}`}>
      <aside className="panel-sidebar">
        <div className="sidebar">
          <header className="sidebar-head">
            <h1 className="sidebar-title">review</h1>
          </header>
          <DayList days={days} day={day} error={daysError} onPick={pickDay} />
        </div>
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
      {selected ? (
        <section className="panel-detail">
          <SessionDetail
            detail={detail}
            error={detailError}
            selected={selected}
            onClose={() => setSelected(null)}
          />
        </section>
      ) : null}
    </div>
  )
}

export function App() {
  const initial = useRef(readQuery())
  return (
    <ReviewProvider apiBaseUrl="/api" initialDay={initial.current.day}>
      <StandalonePage initialSession={initial.current.session} />
    </ReviewProvider>
  )
}
