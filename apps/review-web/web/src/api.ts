export interface LlmStats {
  requests: number
  sampled: number
  unsampled: number
  avgContextTokens: number | null
  avgDurationMs: number | null
  totalTokens: number
  totalCostUsd: number
}

export interface SessionSummary {
  id: string
  cwd: string
  parentSession: string | null
  firstMessageAt: number | null
  lastMessageAt: number | null
  /** 首条 user 消息原文，服务端截断到 200 字符。列表靠它认出是哪个会话。 */
  firstPrompt: string | null
  /** prompts 与 replies 的字符总数，等于详情接口的正文规模。 */
  contentChars: number
  prompts: number
  replies: number
  llm: LlmStats
}

export interface SkillRef {
  name: string
  location: string
}

export interface SessionExtract {
  id: string
  cwd: string
  parentSession: string | null
  piVersion: number | null
  firstMessageAt: number | null
  lastMessageAt: number | null
  prompts: string[]
  replies: string[]
  skillsListed: SkillRef[]
  skillsRead: string[]
  llm: LlmStats
  /** 提取到的回复条数。`only=user` 时 replies 为空，这里仍是真实条数。 */
  replyCount: number
  /** 与列表里的 `contentChars` 同一口径，`only=user` 时也不变。 */
  contentChars: number
}

export interface DaySummary {
  day: string
  sessions: number
}

export interface LineIndex {
  line: number
  start: number
  end: number
  kind: 'header' | 'user' | 'assistant' | 'toolresult' | 'system' | 'compaction' | 'other'
  onBranch: boolean
  turn: number
  at: number | null
}

export interface TurnIndex {
  turn: number
  firstLine: number
  lastLine: number
  start: number
  end: number
  id: string | null
  at: number | null
}

export interface TrajectoryIndex {
  sessionId: string
  revision: string
  len: number
  lines: LineIndex[]
  turns: TurnIndex[]
}

const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }))
    throw new Error(body.error ?? res.statusText)
  }
  const contentType = res.headers.get('content-type') ?? ''
  if (!contentType.includes('application/json')) {
    throw new Error(`接口 ${url} 返回了非 JSON 响应（${contentType || 'unknown'}），请检查后端服务与代理配置`)
  }
  return res.json() as Promise<T>
}

/** 接口地址由宿主注入：独立入口传 `/api`，工作区外壳传 `/api/review` 这类带模块前缀的地址。 */
export interface Api {
  days: () => Promise<DaySummary[]>
  sessions: (day: string) => Promise<SessionSummary[]>
  one: (day: string, id: string) => Promise<SessionExtract>
  trajectoryIndex: (id: string) => Promise<TrajectoryIndex>
  trajectoryRange: (id: string, start: number, end: number) => Promise<Uint8Array>
}

export function createApi(baseUrl = '/api'): Api {
  const root = baseUrl.replace(/\/$/, '')
  return {
    days: () => get<DaySummary[]>(`${root}/days?tz=${encodeURIComponent(tz())}`),
    sessions: (day) =>
      get<SessionSummary[]>(`${root}/sessions?day=${day}&tz=${encodeURIComponent(tz())}`),
    one: (day, id) =>
      get<SessionExtract>(
        `${root}/sessions/${encodeURIComponent(id)}?day=${day}&tz=${encodeURIComponent(tz())}`,
      ),
    trajectoryIndex: (id) =>
      get<TrajectoryIndex>(`${root}/sessions/${encodeURIComponent(id)}/trajectory/index`),
    trajectoryRange: async (id, start, end) => {
      const res = await fetch(
        `${root}/sessions/${encodeURIComponent(id)}/trajectory/range?start=${start}&end=${end}`,
      )
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: res.statusText }))
        throw new Error(body.error ?? res.statusText)
      }
      return new Uint8Array(await res.arrayBuffer())
    },
  }
}

export function fmtTime(ms: number | null): string {
  if (ms === null) return '-'
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** 列表里的时间列只到分钟，秒留给详情。 */
export function fmtClock(ms: number | null): string {
  if (ms === null) return '-'
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

export function fmtNum(n: number | null): string {
  if (n === null) return '-'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return n.toFixed(0)
}

export function fmtUsd(n: number | null): string {
  if (n === null) return '-'
  if (n === 0) return '$0'
  if (n < 1) return `$${n.toFixed(3)}`
  return `$${n.toFixed(2)}`
}

/** 平均延迟，毫秒转秒。 */
export function fmtDuration(ms: number | null): string {
  if (ms === null) return '-'
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/** cwd 的末段，作为项目名。空路径原样返回。 */
export function projectOf(cwd: string): string {
  const parts = cwd.split('/').filter(Boolean)
  return parts.at(-1) ?? cwd
}

/** 日期行的短标签 `MM-DD`。 */
export function fmtDay(day: string): string {
  return day.slice(5)
}
