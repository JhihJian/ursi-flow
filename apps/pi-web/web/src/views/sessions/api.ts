import type { CollectionFrame } from './collection'

export type SessionFormat = 'pi'

export interface SessionRuntime {
  origin: 'local' | 'process'
  status: 'idle' | 'running'
  host: string
  pid: number
  updatedAt: number
}

export type SessionState = 'discovered' | 'loading' | 'ready' | 'running' | 'failed'

export interface SessionCapabilities {
  occupied: boolean
}

export type SessionPhase =
  | {
      category: 'output'
      substate: 'thinking' | 'talking' | 'tool_calling'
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
      substate: 'wait_tool' | 'wait_user' | 'wait_llm'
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

export interface SessionTelemetry {
  startedAt: number
  completedTurns: number
  tokens: SessionTokens
  phase: SessionPhase
  tmuxPane: string | null
}

export interface SessionRow {
  id: string
  kind: string
  path: string
  projectKey: string
  projectName: string
  cwd: string
  parentFile: string | null
  name?: string
  firstMessage: string
  latestMessage: string
  telemetry: SessionTelemetry
  created: number
  modified: number
  runtimes: SessionRuntime[]
  model: string | null
  originated: 'web' | null
  state: SessionState
  capabilities: SessionCapabilities
}

export const NO_ROWS: SessionRow[] = []

export interface Listing {
  home: string
  sessions: SessionRow[]
  revision: number
  heartbeatDetected: boolean
}

export interface SessionEntity {
  id: string
  state: SessionState
  kind: string
  filePath: string | null
  cwd: string
  title: string | null
  firstMessage?: string | null
  latestMessage?: string | null
  telemetry?: SessionTelemetry
  parentFile: string | null
  originated: 'web' | null
  error?: { message: string; phase: string } | null
  capabilities?: SessionCapabilities
  model: { provider: string; modelId: string; thinkingLevel: string } | null
  seenAt?: number
  origin?: { kind: 'home'; homeId: string; homePath: string } | { kind: 'external'; rootPath: string }
  runtimes: SessionRuntime[]
}

function fallbackTelemetry(entity: SessionEntity): SessionTelemetry {
  const startedAt = entity.seenAt ?? Date.now()
  const isRunning = entity.state === 'running' || entity.runtimes.some((r) => r.status === 'running')
  const phase: SessionPhase = isRunning
    ? { category: 'wait', substate: 'wait_llm', since: startedAt }
    : { category: 'wait', substate: 'wait_user', since: startedAt, interactionKind: 'idle' }
  return {
    startedAt,
    completedTurns: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, contextTokens: null },
    phase,
    tmuxPane: null,
  }
}

export function toRow(entity: SessionEntity): SessionRow {
  const firstMessage = entity.firstMessage ?? ''
  const stamp = entity.seenAt ?? entity.telemetry?.startedAt ?? 0
  return {
    id: entity.id,
    kind: entity.kind,
    path: entity.filePath ?? '',
    projectKey: entity.cwd,
    projectName: entity.cwd ? entity.cwd.split('/').filter(Boolean).pop() ?? entity.cwd : '',
    cwd: entity.cwd,
    parentFile: entity.parentFile ?? null,
    ...(entity.title ? { name: entity.title } : {}),
    firstMessage,
    latestMessage: entity.latestMessage ?? firstMessage,
    telemetry: entity.telemetry ?? fallbackTelemetry(entity),
    created: entity.telemetry?.startedAt ?? stamp,
    modified: stamp,
    runtimes: entity.runtimes,
    model: entity.model ? `${entity.model.provider}/${entity.model.modelId}` : null,
    originated: entity.originated ?? null,
    state: entity.state,
    capabilities: entity.capabilities ?? { occupied: false },
  }
}

export function parseCollectionFrame(raw: string): CollectionFrame | null {
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
  const sessions = (list: unknown) =>
    Array.isArray(list) ? list.map((item) => toRow(item as SessionEntity)) : []
  const revision = Number(payload.revision ?? 0)
  switch (payload.type) {
    case 'snapshot':
      return {
        type: 'snapshot',
        epoch: String(payload.epoch ?? ''),
        revision,
        sessions: sessions(payload.sessions),
        heartbeatDetected: payload.heartbeatDetected === true,
      }
    case 'upserted':
      return { type: 'upserted', revision, sessions: sessions(payload.sessions) }
    case 'removed':
      return { type: 'removed', revision, ids: Array.isArray(payload.ids) ? payload.ids.map(String) : [] }
    case 'meta':
      return { type: 'meta', revision, heartbeatDetected: payload.heartbeatDetected === true }
    case 'heartbeat':
      return { type: 'heartbeat', revision }
    default:
      return null
  }
}

async function errorMessage(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as
    | { error?: string | { code?: string; message?: string } }
    | null
  const error = body?.error
  if (typeof error === 'string') return error
  return error?.message ?? `HTTP ${response.status}`
}

export class RequestError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'RequestError'
    this.status = status
  }
}

export interface SessionsApi {
  baseUrl: string
  fetchSessions: (home: string, since?: number) => Promise<Listing | null>
  collectionStreamUrl: (home: string) => string
  deleteSession: (id: string) => Promise<{ id: string; removed: string[] }>
}

export function createSessionsApi(apiBaseUrl = '/api'): SessionsApi {
  const base = apiBaseUrl.replace(/\/+$/, '')
  const withHome = (path: string, home: string, extra: Record<string, string> = {}) =>
    `${path}${path.includes('?') ? '&' : '?'}home=${encodeURIComponent(home)}${Object.entries(extra)
      .map(([key, value]) => `&${key}=${encodeURIComponent(value)}`)
      .join('')}`

  async function readJson<T>(path: string): Promise<T> {
    const response = await fetch(`${base}${path}`, { headers: { Accept: 'application/json' } })
    if (!response.ok) throw new RequestError(await errorMessage(response), response.status)
    return (await response.json()) as T
  }

  async function send<T>(path: string, init: RequestInit): Promise<T> {
    const response = await fetch(`${base}${path}`, init)
    if (!response.ok) throw new RequestError(await errorMessage(response), response.status)
    return (await response.json()) as T
  }

  return {
    baseUrl: base,
    fetchSessions: async (home, since) => {
      const payload = await readJson<{
        revision?: number
        notModified?: boolean
        sessions?: SessionEntity[]
        heartbeatDetected?: boolean
      }>(withHome('/api/sessions', home, since === undefined ? {} : { since: String(since) }))
      if (payload.notModified) return null
      return {
        home,
        sessions: (payload.sessions ?? []).map(toRow),
        revision: payload.revision ?? 0,
        heartbeatDetected: payload.heartbeatDetected === true,
      }
    },
    collectionStreamUrl: (home) => `${base}${withHome('/api/sessions/events', home)}`,
    deleteSession: (id) =>
      send<{ id: string; removed: string[] }>(`/api/sessions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
  }
}
