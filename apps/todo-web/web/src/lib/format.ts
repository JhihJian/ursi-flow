import type { DayCount, Priority, Task, TaskStatus } from '@/api/types'

const prioritySymbols: Record<Priority, string> = {
  high: '!',
  medium: '-',
  low: '○',
}

export const STATUS_LABELS: Record<TaskStatus, string> = {
  pending: 'pending',
  in_progress: 'in_progress',
  done: 'done',
}

export function prioritySymbol(priority: Priority): string {
  return prioritySymbols[priority]
}

export function formatTime(minutes: number | null | undefined): string {
  if (!minutes || minutes <= 0) return '0m'
  const hours = Math.floor(minutes / 60)
  const rest = Math.round(minutes % 60)
  if (hours === 0) return `${rest}m`
  if (rest === 0) return `${hours}h`
  return `${hours}h ${rest}m`
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '-'
  return date.toLocaleDateString('zh-CN')
}

export function formatShortDate(value: string | null | undefined): string {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '-'
  return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
}

export function elapsedMinutes(
  startedAt: string | null | undefined,
  now = Date.now(),
): number | null {
  if (!startedAt) return null
  const started = new Date(startedAt).getTime()
  if (Number.isNaN(started)) return null
  return Math.max(0, Math.round((now - started) / 60_000))
}

export function formatTaskTime(task: Task, now = Date.now()): string {
  const start = task.started_at ?? task.created_at
  const date = formatShortDate(start)
  let duration = '-'
  if (task.status === 'done' && task.started_at && task.finished_at) {
    const elapsed =
      (new Date(task.finished_at).getTime() - new Date(task.started_at).getTime()) / 60_000
    duration = formatTime(Math.max(0, Math.round(elapsed)))
  } else if (task.status === 'in_progress' && task.started_at) {
    duration = formatTime(elapsedMinutes(task.started_at, now) ?? 0)
  }
  return `${date} · ${duration}`
}

export function taskTimeInfo(task: Task): string {
  const parts = [`Created: ${formatDate(task.started_at ?? task.created_at)}`]
  if (task.started_at) parts.push(`Started: ${formatDate(task.started_at)}`)
  if (task.finished_at) parts.push(`Finished: ${formatDate(task.finished_at)}`)
  return parts.join(' | ')
}

/** 今天（本地日历日）的键，形如 `2026-11-26`，与后端按创建日期筛选的格式一致。 */
export function todayKey(now: number = Date.now()): string {
  const date = new Date(now)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** 昨天（本地日历日）的键。 */
export function yesterdayKey(now: number = Date.now()): string {
  const date = new Date(now)
  date.setDate(date.getDate() - 1)
  return todayKey(date.getTime())
}

/** 把 ISO 时间字符串转成本地日历日 `YYYY-MM-DD`。 */
export function localDateKey(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso.slice(0, 10)
  return todayKey(ms)
}

/** 泳道日期分界线文案：今天、昨天或 `MM-DD`。 */
export function formatDayDividerLabel(dateKey: string, now: number = Date.now()): string {
  if (dateKey === todayKey(now)) return `今天 · ${dateKey.slice(5)}`
  if (dateKey === yesterdayKey(now)) return `昨天 · ${dateKey.slice(5)}`
  return dateKey.slice(5)
}

/** 统计全量任务在最近 `days` 天（含今天）每天的新建数量。 */
export function buildRecentDayCounts(
  tasks: Task[],
  days = 7,
  now: number = Date.now(),
): DayCount[] {
  const counts = new Map<string, number>()
  for (const task of tasks) {
    const key = localDateKey(task.created_at)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const result: DayCount[] = []
  const base = new Date(now)
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const d = new Date(base)
    d.setDate(base.getDate() - offset)
    const key = todayKey(d.getTime())
    result.push({ date: key, count: counts.get(key) ?? 0 })
  }
  return result
}
