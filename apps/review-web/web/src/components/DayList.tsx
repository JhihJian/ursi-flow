import { useMemo } from 'react'
import { fmtDay, type DaySummary } from '../api'
import { cx } from '../lib/ui'

/**
 * 日期栏。review-web 的日期是主导航键：有且只有一天选中，不做「全部」或多选。
 * 每行右侧的细条按当天会话数占最大值的比例画，给出密度感而不必读数字。
 */
export function DayList({
  days,
  day,
  error,
  onPick,
}: {
  days: DaySummary[] | null
  day: string | null
  error: string | null
  onPick: (day: string) => void
}) {
  const rows = useMemo(() => (days ? days.slice().reverse() : null), [days])
  const peak = useMemo(() => Math.max(1, ...(days ?? []).map((d) => d.sessions)), [days])
  const total = useMemo(() => (days ?? []).reduce((sum, d) => sum + d.sessions, 0), [days])

  return (
    <div className="sidebar">
      <header className="sidebar-head">
        <h1 className="sidebar-title">review</h1>
      </header>
      {error ? <p className="notice danger">{error}</p> : null}
      {rows === null && !error ? <p className="notice">读取日期…</p> : null}
      <ul className="day-list">
        {(rows ?? []).map((item) => (
          <li key={item.day}>
            <button
              type="button"
              className={cx('day-row', item.day === day && 'is-active')}
              onClick={() => onPick(item.day)}
              title={item.day}
            >
              <span className="day-label">{fmtDay(item.day)}</span>
              <span className="day-count">{item.sessions}</span>
              <span className="day-meter" aria-hidden="true">
                <span className="day-meter-fill" style={{ width: `${(item.sessions / peak) * 100}%` }} />
              </span>
            </button>
          </li>
        ))}
      </ul>
      {rows && rows.length === 0 ? <p className="notice">没有会话记录</p> : null}
      {rows && rows.length > 0 ? (
        <dl className="sidebar-status">
          <div>
            <dt>天数</dt>
            <dd>{rows.length}</dd>
          </div>
          <div>
            <dt>会话次数</dt>
            <dd>{total}</dd>
          </div>
        </dl>
      ) : null}
    </div>
  )
}
