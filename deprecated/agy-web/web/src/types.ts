import type { SessionPhase, SessionTokens } from '@ursi/session-contract'

export { formatPhaseSummary, formatTokenCount } from '@ursi/session-contract'

export type AgySessionPhase = SessionPhase
export type AgySessionTokens = SessionTokens

export interface AgyRuntimeFact {
  instanceId: string
  origin: 'local' | 'process'
  host: string
  pid: number
  status: 'running' | 'idle'
  updatedAt: number
}

export interface AgySession {
  id: string
  agentType: 'agy'
  kind: 'chat' | 'task' | 'cli' | 'subagent'
  originated: 'web' | null
  cwd: string
  locationUri: string
  projectName: string
  title: string | null
  firstMessage: string | null
  latestMessage: string | null
  parentConversationId: string | null
  state: 'running' | 'idle' | 'ready' | 'failed'
  model: { provider: string; modelId: string; thinkingLevel?: string } | null
  telemetry: {
    startedAt: number
    completedTurns: number
    tmuxPane: string | null
    tokens: AgySessionTokens
    phase: AgySessionPhase
  }
  disk: {
    firstMessage?: string
    createdAt: number
    updatedAt: number
    projectName: string
    stepCount: number
    brainDir: string | null
  } | null
  runtimes: AgyRuntimeFact[]
  capabilities: {
    occupied: boolean
    hasTmux: boolean
    tmuxSession: string
    canAttachTui: boolean
  }
  execution?: {
    timeoutMs: number
    outcome: 'running' | 'ok' | 'error' | 'cancelled'
    outputLength: number
    lastText: string
  } | null
}

export type AgyEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface AgyPromptOptions {
  instruct: string
  cwd?: string
  model?: string
  effort?: AgyEffortLevel
  mode?: 'auto' | 'accept-edits' | 'plan'
  agent?: string
  jsonSchema?: Record<string, unknown> | string
  timeoutMs?: number
  wait?: boolean
}

export interface AgySessionTaskResult {
  sessionId: string
  instruct: string
  cwd: string
  locationUri: string
  model: string | null
  effort: string | null
  mode: string
  agent: string | null
  state: 'running' | 'done' | 'error' | 'cancelled'
  startedAt: number
  finishedAt: number | null
  answer: string | null
  structured: unknown | null
  error: string | null
  textLength: number
}

export interface AgyTerminalTab {
  sessionId: string
  isNew: boolean
  cwd: string
  title: string
  model?: string
  mode?: string
  effort?: string
  initialPrompt?: string
  status: 'connecting' | 'live' | 'ended' | 'error'
}

/** 一个额度桶：某分组在某窗口下的已用百分比。 */
export interface AgyUsageBucket {
  group: string
  /** `weekly` 或 `5h`，agy 给出未知窗口时原样保留。 */
  window: string
  usedPercent: number
  resetsAt: number | null
}

export type AgyUsageFailureKind =
  | 'missing-credentials'
  | 'no-subscription'
  | 'rate-limited'
  | 'server'
  | 'cli-unavailable'
  | 'usage-unavailable'
  | 'parse'

export interface AgyUsage {
  status: 'ok' | 'unavailable' | 'error'
  buckets: AgyUsageBucket[]
  weekly: AgyUsageBucket | null
  session: AgyUsageBucket | null
  updatedAt: number
  error: string | null
  kind: AgyUsageFailureKind | null
  retryAtMs: number | null
}

const WINDOW_LABELS: Record<string, string> = { weekly: 'W', '5h': '5h' }

export function remainingPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) return 0
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)))
}

/** 顶栏默认展示 5h 剩余额度百分比（不带窗口字眼），无 5h 时回退 weekly。 */
export function formatUsageSummary(usage: AgyUsage): string {
  const bucket = usage.session ?? usage.weekly
  if (!bucket) return '–'
  return `${remainingPercent(bucket.usedPercent)}%`
}

export function formatUsageWindow(bucket: AgyUsageBucket | null): string {
  if (!bucket) return '–'
  return `${WINDOW_LABELS[bucket.window] ?? bucket.window} ${remainingPercent(bucket.usedPercent)}%`
}

/** 胶囊悬停明细：按分组列出各窗口的剩余百分比与重置时间。 */
export function formatUsageDetail(usage: AgyUsage): string {
  if (usage.status !== 'ok') return usage.error ?? '额度不可用'
  if (usage.buckets.length === 0) return 'agy 没有报告任何额度'
  const lines: string[] = []
  for (const bucket of usage.buckets) {
    const reset = bucket.resetsAt
      ? `重置于 ${new Date(bucket.resetsAt).toLocaleString('zh-CN', { hour12: false })}`
      : '未使用'
    lines.push(
      `${bucket.group} · ${WINDOW_LABELS[bucket.window] ?? bucket.window} 剩余 ${remainingPercent(bucket.usedPercent)}% · ${reset}`,
    )
  }
  return lines.join('\n')
}


