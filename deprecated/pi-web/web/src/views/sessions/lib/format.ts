import type { SessionRow } from '../api'

export interface SessionGroup {
  key: string
  name: string
  /** 组头显示用：相对所有项目公共前缀的路径。 */
  label: string
  sessions: SessionRow[]
  /** 组内最新活动时间，组按它倒序 */
  newest: number
}

/** 一条会话显示什么名字：改名优先，其次首条用户消息，最后退到 id。 */
export function sessionTitle(row: SessionRow): string {
  const name = row.name?.trim()
  if (name) return name
  const first = row.firstMessage.replace(/\s+/g, ' ').trim()
  if (first) return first.length > 80 ? `${first.slice(0, 80).trimEnd()}…` : first
  return row.id.slice(0, 12)
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export function formatAge(modified: number, now: number = Date.now()): string {
  if (!Number.isFinite(modified)) return '—'
  const elapsed = now - modified
  if (elapsed < MINUTE) return '刚刚'
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} 分钟前`
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} 小时前`
  if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)} 天前`
  const date = new Date(modified)
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return sameYear ? `${month}-${day}` : `${date.getFullYear()}-${month}-${day}`
}

export function matchesQuery(row: SessionRow, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const haystack = [sessionTitle(row), row.firstMessage, row.projectName, row.cwd, row.id, row.name ?? '']
    .join(' ')
    .toLowerCase()
  return words.every((word) => haystack.includes(word))
}

export function groupSessions(rows: readonly SessionRow[], query = ''): SessionGroup[] {
  const groups = new Map<string, SessionGroup>()
  for (const row of rows) {
    if (!matchesQuery(row, query)) continue
    const groupKey = row.projectKey || row.cwd || 'unknown'
    const groupName = row.projectName || (row.cwd ? row.cwd.split('/').pop() ?? row.cwd : '未指定目录')
    const group = groups.get(groupKey)
    if (group) {
      group.sessions.push(row)
      group.newest = Math.max(group.newest, row.modified)
    } else {
      groups.set(groupKey, {
        key: groupKey,
        name: groupName,
        label: groupName,
        sessions: [row],
        newest: row.modified,
      })
    }
  }
  const list = [...groups.values()]
  for (const group of list) group.sessions.sort((a, b) => b.modified - a.modified)
  list.sort((a, b) => b.newest - a.newest || a.name.localeCompare(b.name))
  const prefix = commonDirPrefix(list.map((group) => group.key))
  for (const group of list) group.label = relativeLabel(group.key, prefix)
  return list
}

export function commonDirPrefix(paths: readonly string[]): string {
  if (paths.length === 0) return ''
  let common = pathSegments(paths[0])
  for (const path of paths.slice(1)) {
    const parts = pathSegments(path)
    let i = 0
    while (i < common.length && i < parts.length && common[i] === parts[i]) i++
    common = common.slice(0, i)
  }
  return paths[0].startsWith('/') ? `/${common.join('/')}` : common.join('/')
}

function pathSegments(path: string): string[] {
  return path.split(/[\\/]/).filter(Boolean)
}

function relativeLabel(key: string, prefix: string): string {
  if (!prefix || prefix === '/' || !key.startsWith(prefix)) return key
  return key.slice(prefix.length).replace(/^[\\/]+/, '') || key
}
