export interface LlmTelemetry {
  requests: number
  sampled: number
  avgContextTokens: number | null
  totalTokens: number | null
  avgDurationMs: number | null
  totalCostUsd: number | null
}

export interface SessionSummary {
  id: string
  agent: string
  workspace: string
  parentId: string | null
  title: string | null
  startedAt: number | null
  lastActivityAt: number | null
  /** 首条 user 消息原文，服务端截断到 200 字符。 */
  firstPrompt: string | null
  /** prompts 与 replies 的字符总数，等于详情接口的正文规模。 */
  contentChars: number
  turnCount: number
  replyCount: number
  llm: LlmTelemetry
}

export interface QaTurn {
  prompt: string | null
  replies: string[]
}

export interface SessionDetail {
  id: string
  agent: string
  workspace: string
  parentId: string | null
  title: string | null
  startedAt: number | null
  lastActivityAt: number | null
  turns: QaTurn[]
  llm: LlmTelemetry
  turnCount: number
  replyCount: number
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
  agent: string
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
  one: (day: string, id: string) => Promise<SessionDetail>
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
      get<SessionDetail>(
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

/** 去掉 `file://` 等前缀便于展示。 */
export function displayWorkspace(workspace: string): string {
  if (workspace.startsWith('file://')) return workspace.slice('file://'.length)
  return workspace
}

/** workspace 的末段，作为项目名。 */
export function projectOf(workspace: string): string {
  const path = displayWorkspace(workspace)
  const parts = path.split('/').filter(Boolean)
  return parts.at(-1) ?? path
}

/** 日期行的短标签 `MM-DD`。 */
export function fmtDay(day: string): string {
  return day.slice(5)
}
