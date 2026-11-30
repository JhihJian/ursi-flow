/**
 * agy-web 会话与遥测模型。
 *
 * 与 pi-web / agent-web 的会话卡片契约保持同构，使 agent-web 可以直接消费
 * `/api/sessions` 与 `/api/sessions/events` 集合流。
 */

export type OutputSubstate = 'thinking' | 'talking' | 'tool_calling'
export type WaitSubstate = 'wait_tool' | 'wait_user' | 'wait_llm'

export type SessionPhase =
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

export interface SessionTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  contextTokens: number | null
}

export interface SessionRuntimeFact {
  instanceId: string
  origin: 'local' | 'process'
  host: string
  pid: number
  status: 'running' | 'idle'
  updatedAt: number
  activity?: {
    tool?: string
    toolDetail?: string | null
    toolStartedAt?: number
  }
}

export interface AgySessionEntity {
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
    tokens: SessionTokens
    phase: SessionPhase
  }
  disk: {
    firstMessage?: string
    createdAt: number
    updatedAt: number
    projectName: string
    stepCount: number
    brainDir: string | null
  } | null
  runtimes: SessionRuntimeFact[]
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

export type CollectionFrame =
  | {
      type: 'snapshot'
      epoch: string
      revision: number
      reason: 'connected'
      heartbeatDetected: boolean
      sessions: AgySessionEntity[]
    }
  | { type: 'upserted'; revision: number; sessions: AgySessionEntity[] }
  | { type: 'removed'; revision: number; ids: string[] }
  | { type: 'meta'; revision: number; heartbeatDetected: boolean }
  | { type: 'heartbeat'; revision: number }
