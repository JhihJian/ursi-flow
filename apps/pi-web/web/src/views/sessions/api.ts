/**
 * 会话接口的客户端封装。列表与删除带 `root`（当前 home 的 sessions/），
 * 轨迹与详情按会话 id 定位。
 *
 * 接口前缀由宿主注入（嵌入工作区时是 /api/pi-sessions，独立入口是 /api），
 * 因此这里导出工厂而不是写死路径的函数。
 */

import type { CollectionFrame } from './collection'

/** 只有 pi 格式：首行是 `{"type":"session"}`。别的工具落在同一目录的文件不收。 */
export type SessionFormat = 'pi'

/**
 * 一条会话的运行态。本进程装配的与其它进程心跳合流后挂在实体上，
 * 是「这条会话现在是否活着」的唯一来源。
 */
export interface SessionRuntime {
  origin: 'local' | 'process'
  status: 'idle' | 'running'
  host: string
  pid: number
  updatedAt: number
  /** 本进程运行时此刻在做什么；心跳进程没有这个字段。 */
  activity?: { tool?: string; toolDetail?: string | null; toolStartedAt?: number; retry?: { attempt: number; maxAttempts: number }; compacting: boolean }
}

export type SessionState = 'discovered' | 'loading' | 'ready' | 'running' | 'failed' | 'evicted'

/** 能力由服务端按状态派生，前端只看不算。 */
export interface SessionCapabilities {
  canLoad: boolean
  canTurn: boolean
  canEvict: boolean
  canDelete: boolean
  canContinue: boolean
  /** 同机别的 pi 进程正开着它：续接会分叉成新会话。 */
  occupied: boolean
  reason?: string
}

/** 本进程运行时此刻在做什么；心跳进程给不出，恒为空。 */
/** 本进程运行时此刻在做什么：工具、重试、压缩。字段含义见 HTTP.md 的 activity。 */
export interface SessionActivity {
  tool: string | null
  retry: { attempt: number; maxAttempts: number } | null
  compacting: boolean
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
  /** 实体种类：chat / task / cli / subagent；轨迹页按它决定能否订阅会话流。 */
  kind: string
  path: string
  projectDir: string
  projectKey: string
  projectName: string
  cwd: string
  /** 分叉链：父会话文件的绝对路径（fork 头或心跳占位）；非分叉为 null。渲染时的 parentId 由它推导。 */
  parentFile: string | null
  name?: string
  firstMessage: string
  latestMessage: string
  telemetry: SessionTelemetry
  created: number
  modified: number
  size: number
  format: SessionFormat
  /** 只有头部元信息，消息数与首条消息还在后台补 */
  /** 本进程装配与其它进程心跳合流后的运行态；空数组表示没人在用它。 */
  runtimes: SessionRuntime[]
  /** 最近一次运行用的模型（会话级事实），侧栏存活会话旁显示。 */
  model: string | null
  /** 从 pi-web 界面发起的会话；`null` 表示未知（CLI 起头或来源清单里没有）。 */
  originated: 'web' | null
  /** 实体状态机：续接前看它，`loading` 中不发请求。 */
  state: SessionState
  capabilities: SessionCapabilities
  /** 本进程运行时的进展；没有本地运行时为 null。 */
  activity: SessionActivity | null
}

/** 还没有清单时的空列表：稳定的引用，下游 useMemo 不会因为空数组每次新建而重算。 */
export const NO_ROWS: SessionRow[] = []

export interface Listing {
  root: string
  sessions: SessionRow[]
  /** 集合版本号，下次轮询带上它做未变更快路径。 */
  revision: number
  /** 心跳插件是否装在任一 home：没装时任何会话都不会有 `origin: 'process'` 的运行态。 */
  heartbeatDetected: boolean
}

export interface SessionDetail extends SessionRow {
  tooLarge: boolean
}

/** 服务端会话实体（与 server/src/sessions/registry.ts 的 PiSession 同构）。 */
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
  /** 分叉链：父会话文件的绝对路径；非分叉为 null。 */
  parentFile: string | null
  /** 从 pi-web 界面发起的会话；`null` 表示未知。 */
  originated: 'web' | null
  persistence: 'memory' | 'file'
  /** 装配或回合阶段的失败信息；`failed` 状态时才有。 */
  error: { message: string; phase: string } | null
  capabilities: SessionCapabilities
  model: { provider: string; modelId: string; thinkingLevel: string } | null
  /** 实体被注册表记录的时刻；还没落盘的新会话只有这个时间。 */
  seenAt: number
  origin: { kind: 'home'; homeId: string; homePath: string } | { kind: 'external'; rootPath: string }
  disk: {
    size: number
    mtime: number
    format: SessionFormat
      firstMessage: string
    createdAt: number
    updatedAt: number
    projectKey: string
    projectName: string
    projectDir: string
  } | null
  runtimes: SessionRuntime[]
}

function fallbackTelemetry(entity: SessionEntity): SessionTelemetry {
  const startedAt = entity.disk?.createdAt ?? entity.seenAt ?? Date.now()
  const localAct = entity.runtimes.find((r) => r.origin === 'local')?.activity
  const isRunning = entity.state === 'running' || entity.runtimes.some((r) => r.status === 'running')
  const phase: SessionPhase = localAct?.tool
    ? {
        category: 'wait',
        substate: 'wait_tool',
        since: localAct.toolStartedAt ?? startedAt,
        toolName: localAct.tool,
        toolDetail: localAct.toolDetail ?? null,
      }
    : isRunning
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

/** 实体投影成侧栏要的行：界面不需要知道实体内部结构。 */
export function toRow(entity: SessionEntity): SessionRow {
  const firstMessage = entity.firstMessage ?? entity.disk?.firstMessage ?? ''
  return {
    id: entity.id,
    kind: entity.kind,
    path: entity.filePath ?? '',
    projectDir: entity.disk?.projectDir ?? '',
    projectKey: entity.disk?.projectKey ?? entity.cwd,
    projectName: entity.disk?.projectName ?? (entity.cwd ? entity.cwd.split('/').pop() ?? entity.cwd : ''),
    cwd: entity.cwd,
    parentFile: entity.parentFile ?? null,
    ...(entity.title ? { name: entity.title } : {}),
    firstMessage,
    latestMessage: entity.latestMessage ?? firstMessage,
    telemetry: entity.telemetry ?? fallbackTelemetry(entity),
    created: entity.disk?.createdAt ?? entity.seenAt,
    // 与服务端 modifiedOf 同一口径：活动时间看文件修改时间，还没落盘的新会话才用注册时刻，
    // 这样既不会被日期筛掉，也不会和刚扫描过的老会话并列。
    modified: entity.disk?.updatedAt ?? entity.seenAt,
    size: entity.disk?.size ?? 0,
    format: entity.disk?.format ?? 'pi',
    runtimes: entity.runtimes,
    model: entity.model ? `${entity.model.provider}/${entity.model.modelId}` : null,
    originated: entity.originated ?? null,
    state: entity.state,
    capabilities: entity.capabilities,
    activity: runtimeActivity(entity),
  }
}

/** 本进程运行时的进展：只看 `origin: 'local'` 的那条，心跳进程给不出。 */
function runtimeActivity(entity: SessionEntity): SessionActivity | null {
  const local = entity.runtimes.find((item) => item.origin === 'local')
  if (!local?.activity) return null
  return {
    tool: local.activity.tool ?? null,
    retry: local.activity.retry ?? null,
    compacting: local.activity.compacting,
  }
}

/**
 * 集合流的一帧。实体在交给 `applyFrame` 之前先过 `toRow`。
 * 解析放在这里而不是 hook 里：hook 不该知道实体的内部结构。
 */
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

/** 错误信封统一为 `{ error: { code, message } }`。 */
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
  /** `since` 等于服务端当前版本时返回 null，表示列表没变、沿用上一份。 */
  fetchSessions: (root: string, since?: number) => Promise<Listing | null>
  /** 集合流地址：带 `root` 只收该作用域。 */
  collectionStreamUrl: (root: string) => string
  fetchDetail: (root: string, id: string) => Promise<SessionDetail>
  sessionTextUrl: (root: string, id: string) => string
  deleteSession: (root: string, id: string) => Promise<{ id: string; removed: string[] }>
  fetchSessionText: (root: string, id: string) => Promise<string>
}

/**
 * 建一个指向某个前缀的客户端。前缀末尾的斜杠会去掉，
 * 这样 `/api/pi-sessions` 与 `/api/pi-sessions/` 得到同一份地址。
 */
export function createSessionsApi(apiBaseUrl = '/api'): SessionsApi {
  const base = apiBaseUrl.replace(/\/+$/, '')
  /** 相对路径 + root 参数；拼前缀的动作只在 readJson / send / fetch 里做一次。 */
  const withRoot = (path: string, root: string, extra: Record<string, string> = {}) =>
    `${path}${path.includes('?') ? '&' : '?'}root=${encodeURIComponent(root)}${Object.entries(extra)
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

  const sessionTextUrl = (root: string, id: string) =>
    `${base}${withRoot(`/api/sessions/${encodeURIComponent(id)}/trajectory`, root)}`

  return {
    baseUrl: base,
    fetchSessions: async (root, since) => {
      const payload = await readJson<{
        revision?: number
        notModified?: boolean
        sessions?: SessionEntity[]
        heartbeatDetected?: boolean
      }>(withRoot('/api/sessions', root, since === undefined ? {} : { since: String(since) }))
      if (payload.notModified) return null
      return {
        root,
        sessions: (payload.sessions ?? []).map(toRow),
        revision: payload.revision ?? 0,
        heartbeatDetected: payload.heartbeatDetected === true,
      }
    },
    fetchDetail: async (root, id) => {
      const entity = await readJson<SessionEntity>(withRoot(`/api/sessions/${encodeURIComponent(id)}`, root))
      return { ...toRow(entity), tooLarge: (entity.disk?.size ?? 0) > 64 * 1024 * 1024 }
    },
    sessionTextUrl,
    // 给 EventSource 的裸地址，fetch 里那种「发请求时才拼 base」在这里不适用，得自己拼。
    collectionStreamUrl: (root) => `${base}${withRoot('/api/sessions/events', root)}`,
    deleteSession: (root, id) =>
      send<{ id: string; removed: string[] }>(
        withRoot(`/api/sessions/${encodeURIComponent(id)}`, root),
        {
          method: 'DELETE',
        },
      ),
    fetchSessionText: async (root, id) => {
      const response = await fetch(sessionTextUrl(root, id))
      if (!response.ok) throw new RequestError(await errorMessage(response), response.status)
      // 有运行时的会话返回 JSON 包裹（带 revision 等元信息），正文在 text 字段。
      if (response.headers.get('content-type')?.includes('application/json')) {
        const payload = (await response.json()) as { text?: unknown }
        return typeof payload.text === 'string' ? payload.text : ''
      }
      return response.text()
    },
  }
}
