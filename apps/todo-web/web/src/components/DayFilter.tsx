import { useEffect, useRef, useState } from 'react'
import type { DayCount } from '@/api/types'
import { todayKey, yesterdayKey } from '@/lib/format'
import { cx, errorMessage } from '@/lib/ui'
import { useTodoStore } from '@/store/todo-store'

interface DragRange {
  mode: 'select' | 'deselect'
  anchorIndex: number
  currentIndex: number
  startFilter: string[]
  moved: boolean
}

export interface DayFilterProps {
  dayCounts?: DayCount[]
  dayFilter?: string[]
  onSetDayFilter?: (dates: string[]) => Promise<void> | void
  onToggleDayFilter?: (date: string) => Promise<void> | void
}

function computeRangeFilter(
  dayCounts: DayCount[],
  drag: DragRange,
): string[] {
  const lo = Math.min(drag.anchorIndex, drag.currentIndex)
  const hi = Math.max(drag.anchorIndex, drag.currentIndex)
  const rangeDates = new Set(dayCounts.slice(lo, hi + 1).map((item) => item.date))
  if (drag.mode === 'select') {
    const merged = new Set(drag.startFilter)
    for (const date of rangeDates) merged.add(date)
    return Array.from(merged)
  }
  return drag.startFilter.filter((date) => !rangeDates.has(date))
}

/**
 * 最近七天的任务分布条：每天一根，宽度按当天任务数占比分配，支持点击与拖动多选/反选。
 * 「全部」清空筛选，「今天」只看今天，「今昨」看近两天。
 */
export function DayFilter(props: DayFilterProps = {}) {
  const storeDayCounts = useTodoStore((state) => state.dayCounts)
  const storeDayFilter = useTodoStore((state) => state.dayFilter)
  const storeSetDayFilter = useTodoStore((state) => state.setDayFilter)
  const storeToggleDayFilter = useTodoStore((state) => state.toggleDayFilter)

  const dayCounts = props.dayCounts ?? storeDayCounts
  const dayFilter = props.dayFilter ?? storeDayFilter
  const setDayFilter = props.onSetDayFilter ?? storeSetDayFilter
  const toggleDayFilter = props.onToggleDayFilter ?? storeToggleDayFilter

  const [previewFilter, setPreviewFilter] = useState<string[] | null>(null)
  const dragRef = useRef<DragRange | null>(null)
  const suppressClickRef = useRef(false)
  const dayCountsRef = useRef(dayCounts)
  dayCountsRef.current = dayCounts
  const setDayFilterRef = useRef(setDayFilter)
  setDayFilterRef.current = setDayFilter

  useEffect(() => {
    const handleMove = (event: PointerEvent) => {
      const current = dragRef.current
      if (!current) return
      const el = document.elementFromPoint(event.clientX, event.clientY)
      const bar = el?.closest<HTMLElement>('[data-day-index]')
      if (!bar) return
      const index = Number(bar.dataset.dayIndex)
      if (!Number.isInteger(index)) return
      if (index === current.currentIndex && current.moved) return
      const moved = current.moved || index !== current.anchorIndex
      const next: DragRange = { ...current, currentIndex: index, moved }
      dragRef.current = next
      if (moved) {
        setPreviewFilter(computeRangeFilter(dayCountsRef.current, next))
      }
    }

    const handleUp = () => {
      const current = dragRef.current
      if (!current) return
      dragRef.current = null
      setPreviewFilter(null)
      if (!current.moved) return
      suppressClickRef.current = true
      window.setTimeout(() => {
        suppressClickRef.current = false
      }, 0)
      const next = computeRangeFilter(dayCountsRef.current, current)
      void Promise.resolve(setDayFilterRef.current(next)).catch((error) =>
        alert(errorMessage(error)),
      )
    }

    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleUp)
    window.addEventListener('pointercancel', handleUp)
    return () => {
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
      window.removeEventListener('pointercancel', handleUp)
    }
  }, [])

  if (dayCounts.length === 0) return null

  const displayedFilter = previewFilter ?? dayFilter
  const apply = (dates: string[]) => {
    void Promise.resolve(setDayFilter(dates)).catch((error) => alert(errorMessage(error)))
  }
  const first = dayCounts[0].date.slice(5)
  const last = dayCounts[dayCounts.length - 1].date.slice(5)
  const today = todayKey()
  const yesterday = yesterdayKey()
  const isTodayOnly = displayedFilter.length === 1 && displayedFilter[0] === today
  const isRecentTwo =
    displayedFilter.length === 2 &&
    displayedFilter.includes(today) &&
    displayedFilter.includes(yesterday)

  return (
    <div className="day-filter">
      <div className="day-filter-head">
        <span className="day-filter-label">按日筛选</span>
        <span className="day-filter-span">
          {first} — {last}
        </span>
        <button
          type="button"
          className={cx('day-filter-clear', displayedFilter.length === 0 && 'is-active')}
          title="不按日期筛选，显示全部任务"
          onClick={() => apply([])}
        >
          全部
        </button>
        <button
          type="button"
          className={cx('day-filter-clear', isRecentTwo && 'is-active')}
          title="只看今天与昨天创建的任务"
          onClick={() => apply([yesterday, today])}
        >
          今昨
        </button>
        <button
          type="button"
          className={cx('day-filter-clear', isTodayOnly && 'is-active')}
          title="只看今天创建的任务"
          onClick={() => apply([today])}
        >
          今天
        </button>
      </div>
      <div className="day-bars" role="group" aria-label="按任务创建日期筛选">
        {dayCounts.map(({ date, count }, index) => {
          const active = displayedFilter.includes(date)
          return (
            <button
              key={date}
              type="button"
              data-day-index={index}
              className={cx('day-bar', active && 'is-active')}
              // 宽度按当天任务数占全部的比例分配，最少留 3px 以便点中。
              style={{ flexGrow: count }}
              title={`${date} · ${count} ${count === 1 ? 'task' : 'tasks'}${active ? '（已选中）' : ''} · 可拖动多选或反选`}
              aria-pressed={active}
              onPointerDown={(event) => {
                if (event.button !== 0) return
                const isSelected = dayFilter.includes(date)
                dragRef.current = {
                  mode: isSelected ? 'deselect' : 'select',
                  anchorIndex: index,
                  currentIndex: index,
                  startFilter: [...dayFilter],
                  moved: false,
                }
              }}
              onClick={() => {
                if (suppressClickRef.current) return
                void Promise.resolve(toggleDayFilter(date)).catch((error) =>
                  alert(errorMessage(error)),
                )
              }}
            />
          )
        })}
      </div>
    </div>
  )
}
