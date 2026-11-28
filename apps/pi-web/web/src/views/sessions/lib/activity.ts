import type { SessionRow } from '../api'

/**
 * 一行会话的进展文案：侧栏与状态栏共用。
 *
 * 优先报正在发生的事（工具、重试、压缩），其次报运行态。只看本进程运行时：
 * 别的进程开着这条会话，这里只知道它活着，不知道它在干什么。
 */
export function activityText(row: SessionRow): string {
  const activity = row.activity
  if (activity) {
    if (activity.compacting) return '压缩中'
    if (activity.retry) return `重试中（${activity.retry.attempt}/${activity.retry.maxAttempts}）`
    if (activity.tool) return `正在执行 ${activity.tool}`
  }
  const local = row.runtimes.find((item) => item.origin === 'local')
  if (local?.status === 'running') return '运行中'
  if (row.state === 'failed') return '出错'
  return row.runtimes.some((item) => item.status === 'running') ? '运行中（别的进程）' : '空闲'
}
