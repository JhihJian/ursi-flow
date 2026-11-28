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

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * 相对时间：一分钟内算现在，一天内按分钟/小时，一周内按天，
 * 再往前直接给日期。会话列表里「多久以前」比精确时刻更好扫读。
 */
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

/** 精确时刻固定成 `YYYY-MM-DD HH:mm`：等宽字体下对齐，且不受浏览器语言影响。 */
export function formatWhen(ms: number): string {
  if (!Number.isFinite(ms)) return '—'
  const date = new Date(ms)
  const pad = (value: number) => `${value}`.padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 会话是否活着：有任一运行态（本进程装配或其它进程心跳）就算。 */
export function isAlive(row: SessionRow): boolean {
  return row.runtimes.length > 0
}

/**
 * 组内的会话森林：把「显示更多」切片后的行按分叉链挂成树。
 *
 * parentFile 是父会话文件的绝对路径；parentId 取父文件名里内嵌的 uuid（pi 的
 * 文件名就是会话头里的 id），不做路径比对：父不在切片（被日期、搜索或切片筛掉，
 * 或在另一个项目组）时子升级为根，带着自己的子链，视觉上是一棵无头树。
 */
export interface SessionForestNode {
  row: SessionRow
  /** 渲染层级：根为 0，子节点父级 +1。 */
  depth: number
  children: SessionForestNode[]
}

/** 会话文件路径推会话 id：pi 的会话文件名内嵌会话 id（`<ts>_<uuid>.jsonl`）。 */
export function sessionIdOfPath(path: string): string | null {
  const match = path.match(/(?:^|_)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)
  return match ? match[1].toLowerCase() : null
}

export function buildSessionForest(rows: readonly SessionRow[]): SessionForestNode[] {
  const idByPath = new Map(rows.filter((row) => row.path).map((row) => [row.path, row.id]))
  const nodes = new Map<string, SessionForestNode>(
    rows.map((row) => [row.id, { row, depth: 0, children: [] }]),
  )
  const roots: SessionForestNode[] = []
  // 先把每个有父的行挂到父下，父不在切片的升级为根。
  for (const row of rows) {
    const node = nodes.get(row.id)
    if (!node) continue
    const parentId = row.parentFile ? idByPath.get(row.parentFile) ?? sessionIdOfPath(row.parentFile) : null
    const parent = parentId ? nodes.get(parentId) : undefined
    if (parent && parent !== node) parent.children.push(node)
    else roots.push(node)
  }
  // 深度随链下沉；子行按修改时间倒序，与组内平铺时的顺序一致。
  const order = (a: SessionForestNode, b: SessionForestNode) => b.row.modified - a.row.modified
  const walk = (node: SessionForestNode, depth: number): void => {
    node.depth = depth
    node.children.sort(order)
    for (const child of node.children) walk(child, depth + 1)
  }
  roots.sort(order)
  for (const root of roots) walk(root, 0)
  return roots
}

/**
 * 默认折叠哪些组：只有包含选中会话的组展开，其余收起。
 * 会话可能有上千条，一次全展开会让侧栏长到无法扫读；而「展开第一组」在数据上
 * 并不成立：全部项目按活动倒序，第一组可能是个几百条的一次性目录。
 * 用户点过的组由调用方按用户选择覆盖。
 */
export function defaultFoldedGroups(
  groups: readonly SessionGroup[],
  activeId: string | null,
): Set<string> {
  const folded = new Set<string>()
  groups.forEach((group) => {
    const open = activeId !== null && group.sessions.some((row) => row.id === activeId)
    if (!open) folded.add(group.key)
  })
  return folded
}

/** 行下方的次要信息：消息数与体积，明细还没读到时给省略号。 */
export function sessionMeta(row: SessionRow): string {
  const count = row.detailsPending ? '…' : `${row.messageCount} 条`
  return `${count} · ${formatBytes(row.size)}`
}

/** 搜索按空格分词，每个词都要命中标题、首条消息、项目路径或 id。 */
export function matchesQuery(row: SessionRow, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const haystack = [sessionTitle(row), row.firstMessage, row.projectName, row.cwd, row.projectDir, row.id, row.name ?? '']
    .join(' ')
    .toLowerCase()
  return words.every((word) => haystack.includes(word))
}

/**
 * 会话的本地日历日，`YYYY-MM-DD`。按天聚合与筛选都用它，
 * 因此界面显示的日期与聚合用的日期始终一致。
 */
export function dayKey(modified: number): string {
  const date = new Date(modified)
  const pad = (value: number) => `${value}`.padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export interface DayBucket {
  /** `YYYY-MM-DD`，筛选用的键 */
  key: string
  /** 界面上的短标签 `MM-DD` */
  label: string
  count: number
}

/** 条形区覆盖的天数：固定看最近这么多天，含今天。 */
export const DAY_BUCKET_DAYS = 7

/** 今天（本地日历日）的键，默认筛选与「回到今天」都用它。 */
export function todayKey(now: number = Date.now()): string {
  return dayKey(now)
}

/**
 * 从 `now` 所在的本地日历日往前数 `days` 天，最旧在前、今天在最后。
 * 按年月日构造而不是按毫秒累减，跨月、跨年与夏令时都不会偏一天。
 */
export function recentDayKeys(days = DAY_BUCKET_DAYS, now: number = Date.now()): string[] {
  const today = new Date(now)
  const keys: string[] = []
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    keys.push(dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset).getTime()))
  }
  return keys
}

/**
 * 最近 `days` 天每天一个格子，最旧在前，条形图从左往右读时间。
 * 没有会话的那天也保留（计数为 0、只占最小宽度）：这样七根条代表七个连续的
 * 日子，而不是「七根有活动的条」，读起来才分得清哪天是空的。
 */
export function dailyBuckets(
  rows: readonly SessionRow[],
  { days = DAY_BUCKET_DAYS, now = Date.now() }: { days?: number; now?: number } = {},
): DayBucket[] {
  const counts = new Map<string, number>()
  for (const row of rows) {
    const key = dayKey(row.modified)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return recentDayKeys(days, now).map((key) => ({
    key,
    label: key.slice(5),
    count: counts.get(key) ?? 0,
  }))
}

/** 会话是否落在选中的某一天；没有选中任何一天时不筛。 */
export function matchesDays(row: SessionRow, days: ReadonlySet<string>): boolean {
  if (days.size === 0) return true
  return days.has(dayKey(row.modified))
}

/**
 * 按项目分组：组按组内最新活动倒序，组内会话同样倒序，命不中搜索的会话和
 * 因此空掉的组都不出现。
 *
 * 活着的会话豁免日期筛选：空闲挂着的会话不写盘，活动时间停在开它那天，
 * 但它今天还活着，按日期筛掉会让人以为它已经没了。搜索仍然照常生效。
 */
export function groupSessions(
  rows: readonly SessionRow[],
  query = '',
  days: ReadonlySet<string> = new Set(),
): SessionGroup[] {
  const groups = new Map<string, SessionGroup>()
  for (const row of rows) {
    if (!isAlive(row) && !matchesDays(row, days)) continue
    if (!matchesQuery(row, query)) continue
    const group = groups.get(row.projectKey)
    if (group) {
      group.sessions.push(row)
      group.newest = Math.max(group.newest, row.modified)
    } else {
      groups.set(row.projectKey, {
        key: row.projectKey,
        name: row.projectName,
        label: row.projectName,
        sessions: [row],
        newest: row.modified,
      })
    }
  }
  const list = [...groups.values()]
  for (const group of list) group.sessions.sort((a, b) => b.modified - a.modified)
  list.sort((a, b) => b.newest - a.newest || a.name.localeCompare(b.name))
  // 组头显示相对最长公共目录前缀的路径：692 个项目里 --data-dev-* 一族占大头，
  // 只看 basename 分不清，全路径又太长。
  const prefix = commonDirPrefix(list.map((group) => group.key))
  for (const group of list) group.label = relativeLabel(group.key, prefix)
  return list
}

/** 一组路径的最长公共目录前缀。按段比而不按字符：/data/dev/x 与 /data/dev-2/y 的公共是 data。 */
export function commonDirPrefix(paths: readonly string[]): string {
  if (paths.length === 0) return ''
  let common = pathSegments(paths[0])
  for (const path of paths.slice(1)) {
    const parts = pathSegments(path)
    let i = 0
    while (i < common.length && i < parts.length && common[i] === parts[i]) i++
    common = common.slice(0, i)
  }
  // 保留开头的斜杠，与 key 同一形态，方便直接做 startsWith。
  return paths[0].startsWith('/') ? `/${common.join('/')}` : common.join('/')
}

function pathSegments(path: string): string[] {
  return path.split(/[\\/]/).filter(Boolean)
}

function relativeLabel(key: string, prefix: string): string {
  // 没有公共前缀就给全路径：去掉开头的斜杠会让人以为是相对路径。
  if (!prefix || prefix === '/' || !key.startsWith(prefix)) return key
  return key.slice(prefix.length).replace(/^[\\/]+/, '') || key
}

/**
 * 把分组拆成「特别关注」与其余两段。关注段按用户设定的顺序（关注得越晚越靠上），
 * 只保留当前根目录里确实存在的项目；其余保持按活动排序的原样。
 */
export function splitPinnedGroups(
  groups: readonly SessionGroup[],
  pinnedKeys: readonly string[],
): { pinned: SessionGroup[]; rest: SessionGroup[] } {
  const byKey = new Map(groups.map((group) => [group.key, group]))
  const pinned: SessionGroup[] = []
  const taken = new Set<string>()
  for (const key of pinnedKeys) {
    const group = byKey.get(key)
    if (!group || taken.has(key)) continue
    pinned.push(group)
    taken.add(key)
  }
  return { pinned, rest: groups.filter((group) => !taken.has(group.key)) }
}

/** 当前选中会话所在的组，折叠侧边栏时用它的最新会话做一行摘要。 */
export function groupOfKey(groups: readonly SessionGroup[], key: string | null): SessionGroup | null {
  if (!key) return null
  return groups.find((group) => group.key === key) ?? null
}

/** 根路径的显示形式：保留末两段，前面用 … 省略，避免长路径挤掉会话列表。 */
export function shortRoot(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 2) return trimmed || root
  return `…/${parts.slice(-2).join('/')}`
}
