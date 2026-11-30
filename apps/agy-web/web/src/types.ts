export type OutputSubstate = 'thinking' | 'talking' | 'tool_calling'
export type WaitSubstate = 'wait_tool' | 'wait_user' | 'wait_llm'

export type AgySessionPhase =
  | {
      category: 'output'
      substate: OutputSubstate
      since: number
      toolName?: string | null
      metrics: {
        inputTokens: number
        outputTps: number | null
        streamingOutputTokens: number
      }
    }
  | {
      category: 'wait'
      substate: WaitSubstate
      since: number
      toolName?: string | null
      toolDetail?: string | null
      interactionKind?: 'idle' | 'confirm' | 'select' | 'input' | 'editor' | 'custom'
    }

export interface AgySessionTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  contextTokens: number | null
}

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
export type AgyModeId = '' | 'auto' | 'accept-edits' | 'plan'

export interface AgyModelOption {
  id: string
  label: string
  effortSuffix: AgyEffortLevel | null
}

export interface AgyModeOption {
  id: AgyModeId
  label: string
}

export interface AgyCliConfig {
  settings: {
    model: string | null
    toolPermission: string | null
    mode: string | null
    colorScheme: string | null
  }
  models: AgyModelOption[]
  modes: AgyModeOption[]
  efforts: Array<'' | AgyEffortLevel>
  defaults: {
    model: string | null
    mode: AgyModeId
    effort: '' | AgyEffortLevel
  }
}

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

export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count >= 1_000_000) {
    const m = count / 1_000_000
    return `${m >= 10 ? m.toFixed(1) : m.toFixed(2).replace(/\.?0+$/, '')}M`
  }
  if (count >= 1_000) {
    const k = count / 1_000
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`
  }
  return String(Math.round(count))
}

export function formatPhaseSummary(phase: AgySessionPhase): string {
  if (phase.category === 'output') {
    const tps =
      phase.metrics.outputTps !== null && Number.isFinite(phase.metrics.outputTps)
        ? ` · ${phase.metrics.outputTps.toFixed(1)} t/s`
        : ''
    switch (phase.substate) {
      case 'thinking':
        return `OUTPUT · thinking${tps}`
      case 'tool_calling':
        return `OUTPUT · tool_calling${phase.toolName ? ` (${phase.toolName})` : ''}${tps}`
      case 'talking':
      default:
        return `OUTPUT · talking${tps}`
    }
  }
  switch (phase.substate) {
    case 'wait_tool':
      return `WAIT · ${phase.toolName ?? 'tool'}`
    case 'wait_llm':
      return 'WAIT · llm'
    case 'wait_user':
    default:
      return phase.interactionKind && phase.interactionKind !== 'idle'
        ? `WAIT · user (${phase.interactionKind})`
        : 'IDLE'
  }
}
