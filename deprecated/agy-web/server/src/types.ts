/**
 * agy-web 会话与遥测模型。
 *
 * 与 pi-web / agent-web 的会话卡片契约保持同构，使 agent-web 可以直接消费
 * `/api/sessions` 与 `/api/sessions/events` 集合流。
 */

import type {
  CollectionFrame as GenericCollectionFrame,
  SessionPhase as SessionPhaseBase,
  SessionTokens as SessionTokensBase,
} from '@ursi/session-contract'

export type SessionPhase = SessionPhaseBase
export type SessionTokens = SessionTokensBase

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

/** 服务端推的帧：在公共契约上补一个 `reason`，说明快照是为什么发的。 */
export type CollectionFrame =
  | (Extract<GenericCollectionFrame<AgySessionEntity>, { type: 'snapshot' }> & {
      reason: 'connected'
    })
  | Exclude<GenericCollectionFrame<AgySessionEntity>, { type: 'snapshot' }>
