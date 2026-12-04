import { basename, parse } from '@ursi/location'
import {
  applyFrame as applyGenericFrame,
  parseFrame,
  type Collection,
  type CollectionFrame,
} from '@ursi/session-collection'
import type { AgentCarrier, AgentSessionCardModel, AgentSessionPhase, AgentSessionTokens } from './types'

/**
 * pi-web 活跃会话数据源适配器。
 *
 * 消费 pi-web 的 `GET /api/sessions` 与 `GET /api/sessions/events`（SSE 集合流），
 * 将 PiSession 投影转换成通用的 `AgentSessionCardModel`。
 */

export interface PiRawRuntime {
  origin: 'local' | 'process'
  status: 'idle' | 'running'
  host: string
  pid: number
  updatedAt: number
  activity?: {
    tool?: string
    toolDetail?: string | null
    toolStartedAt?: number
    retry?: { attempt: number; maxAttempts: number }
    compacting?: boolean
  }
}

export interface PiRawSession {
  id: string
  kind?: string
  filePath?: string | null
  cwd?: string
  title?: string | null
  firstMessage?: string | null
  latestMessage?: string | null
  telemetry?: {
    startedAt?: number
    completedTurns?: number
    tokens?: Partial<AgentSessionTokens>
    phase?: AgentSessionPhase
    tmuxPane?: string | null
  }
  disk?: {
    firstMessage?: string
    createdAt?: number
    updatedAt?: number
    projectName?: string
  } | null
  state?: string
  runtimes?: PiRawRuntime[]
  model?: { provider: string; modelId: string; thinkingLevel?: string } | null
  originated?: 'web' | null
  seenAt?: number
  capabilities?: {
    occupied?: boolean
  }
}

export type PiCollectionFrame = CollectionFrame<AgentSessionCardModel>

export type PiCollectionState = Collection<AgentSessionCardModel>

function toLocationUri(cwd: string): { uri: string; projectName: string } {
  if (!cwd || !cwd.trim()) {
    return { uri: 'file:///', projectName: '未指定目录' }
  }
  try {
    const loc = parse(cwd)
    return {
      uri: loc.uri,
      projectName: basename(loc) || loc.path,
    }
  } catch {
    const fallbackName = cwd.split('/').filter(Boolean).pop() ?? cwd
    return {
      uri: cwd.startsWith('/') ? `file://${cwd}` : cwd,
      projectName: fallbackName,
    }
  }
}

function resolveCarrier(raw: PiRawSession): AgentCarrier {
  if (raw.kind === 'task') return 'task'
  if (raw.kind === 'subagent') return 'subagent'
  if (raw.originated === 'web' || raw.kind === 'chat') {
    const hasLocal = (raw.runtimes ?? []).some((r) => r.origin === 'local')
    if (hasLocal || raw.originated === 'web') return 'web'
  }
  return 'cli'
}

function normalizeTokens(raw: Partial<AgentSessionTokens> | undefined): AgentSessionTokens {
  const input = typeof raw?.input === 'number' && Number.isFinite(raw.input) ? raw.input : 0
  const output = typeof raw?.output === 'number' && Number.isFinite(raw.output) ? raw.output : 0
  const cacheRead = typeof raw?.cacheRead === 'number' && Number.isFinite(raw.cacheRead) ? raw.cacheRead : 0
  const cacheWrite = typeof raw?.cacheWrite === 'number' && Number.isFinite(raw.cacheWrite) ? raw.cacheWrite : 0
  const total =
    typeof raw?.total === 'number' && Number.isFinite(raw.total) && raw.total > 0
      ? raw.total
      : input + output + cacheRead + cacheWrite
  const contextTokens =
    typeof raw?.contextTokens === 'number' && Number.isFinite(raw.contextTokens) ? raw.contextTokens : null
  return { input, output, cacheRead, cacheWrite, total, contextTokens }
}

function fallbackPhase(raw: PiRawSession, startedAt: number): AgentSessionPhase {
  const runtimes = raw.runtimes ?? []
  const local = runtimes.find((r) => r.origin === 'local')
  const isRunning = raw.state === 'running' || runtimes.some((r) => r.status === 'running')
  if (local?.activity?.tool) {
    return {
      category: 'wait',
      substate: 'wait_tool',
      since: local.activity.toolStartedAt ?? startedAt,
      toolName: local.activity.tool,
      toolDetail: local.activity.toolDetail ?? null,
    }
  }
  if (isRunning) {
    return {
      category: 'wait',
      substate: 'wait_llm',
      since: startedAt,
    }
  }
  return {
    category: 'wait',
    substate: 'wait_user',
    since: startedAt,
    interactionKind: 'idle',
  }
}

export function toPiSessionCard(raw: PiRawSession): AgentSessionCardModel {
  const cwd = raw.cwd ?? ''
  const { uri, projectName } = toLocationUri(cwd)
  const runtimes = raw.runtimes ?? []
  const primaryRuntime = runtimes.find((r) => r.origin === 'local') ?? runtimes[0]
  const startedAt =
    raw.telemetry?.startedAt ??
    raw.disk?.createdAt ??
    raw.seenAt ??
    primaryRuntime?.updatedAt ??
    Date.now()
  const updatedAt =
    raw.disk?.updatedAt ??
    primaryRuntime?.updatedAt ??
    raw.seenAt ??
    startedAt

  const firstPrompt = (raw.firstMessage ?? raw.disk?.firstMessage ?? '').trim()
  const latestPrompt = (raw.latestMessage ?? firstPrompt).trim()
  const explicitTitle = (raw.title ?? '').trim()

  const title = explicitTitle || (firstPrompt ? (firstPrompt.length > 64 ? `${firstPrompt.slice(0, 64).trimEnd()}…` : firstPrompt) : '新会话')
  const description =
    latestPrompt && latestPrompt !== title
      ? latestPrompt
      : firstPrompt && firstPrompt !== title
        ? firstPrompt
        : latestPrompt || '等待输入用户指令…'

  const model =
    raw.model && raw.model.provider && raw.model.modelId
      ? `${raw.model.provider}/${raw.model.modelId}`
      : null

  return {
    cardId: `pi:${raw.id}`,
    sessionId: raw.id,
    agentType: 'pi',
    carrier: resolveCarrier(raw),
    model,
    title,
    description,
    firstPrompt: firstPrompt || title,
    cwd,
    locationUri: uri,
    projectName: raw.disk?.projectName || projectName,
    startedAt,
    updatedAt,
    completedTurns: Math.max(0, Math.floor(raw.telemetry?.completedTurns ?? 0)),
    tokens: normalizeTokens(raw.telemetry?.tokens),
    phase: raw.telemetry?.phase ?? fallbackPhase(raw, startedAt),
    host: primaryRuntime?.host || 'localhost',
    pid: primaryRuntime?.pid ?? 0,
    tmuxPane: raw.telemetry?.tmuxPane ?? null,
    occupied: raw.capabilities?.occupied === true,
  }
}

export function parsePiCollectionFrame(rawText: string): PiCollectionFrame | null {
  return parseFrame(rawText, (item) => toPiSessionCard(item as PiRawSession))
}

export function applyPiCollectionFrame(
  current: PiCollectionState | null,
  frame: PiCollectionFrame,
): PiCollectionState | null {
  return applyGenericFrame(current, frame, { idOf: (card) => card.sessionId })
}
