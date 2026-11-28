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
}

const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }))
    throw new Error(body.error ?? res.statusText)
  }
  return res.json() as Promise<T>
}

export const api = {
  days: () => get<Array<{ day: string; sessions: number }>>(`/api/days?tz=${encodeURIComponent(tz())}`),
  sessions: (day: string) => get<SessionSummary[]>(`/api/sessions?day=${day}&tz=${encodeURIComponent(tz())}`),
  one: (day: string, id: string) =>
    get<SessionExtract>(`/api/sessions/${encodeURIComponent(id)}?day=${day}&tz=${encodeURIComponent(tz())}`),
}

export function fmtTime(ms: number | null): string {
  if (ms === null) return '-'
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function fmtNum(n: number | null): string {
  if (n === null) return '-'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return n.toFixed(0)
}
