import type http from 'node:http'
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { listAgentProfiles } from '../config/agents.ts'
import { HomeError } from '../shared/pi-home.ts'
import { profileRevisionOf } from '../config/registry.ts'
import { CHAT_IDLE_MS, CHAT_UI_TIMEOUT_MS, MAX_CHATS as MAX_CHATS_VALUE } from '../config.ts'
import {
  detachRuntime,
  getEntity,
  markWebOriginated,
  syncRuntime,
  transition,
  type RuntimeActivity,
  type SessionPhase,
  type SessionTokens,
} from '../sessions/registry.ts'
import { loadSdk } from '../shared/sdk.ts'
import { catalogCwd, readCachedCatalog } from '../config/models-runtime.ts'
import {
  assembleSession,
  disposeSession,
  resolveCwd,
  sessionRoot,
  type AgentSession,
  type AssembledSession,
  type ThinkingLevel,
} from './session-runtime.ts'

/**
 * 交互对话的运行时。
 *
 * 对话与一次性任务共用 `session-runtime.ts` 的装配与释放规则；区别只在于会话
 * 保持存活、事件转发给浏览器、可以一直发消息。
 *
 * 传输用 SSE：事件单向，发送用普通 POST，反代与鉴权都按普通 HTTP 处理。
 * 首帧回放会话行文本（与 pi 会话文件同形状），浏览器用同一个 `parsePiJsonl`
 * 解析，因此对话与会话浏览共用一份渲染。
 *
 * 进程内状态不落盘：重启后浏览器按 `sessionId` 续聊（会话文件由实体给出）。
 */

export type ChatState = 'idle' | 'running' | 'error'

export interface ChatInfo {
  /** 正在执行的工具调用（服务端快照）：前端计时与渲染的权威，多工具并行时按开始时刻排。 */
  tools: Array<ToolRun & { id: string }>
  sessionId: string
  home: string
  cwd: string
  model: string | null
  thinkingLevel: string | null
  sessionFile: string | null
  name: string | null
  state: ChatState
  isStreaming: boolean
  partial: string
  /** 当前流式中的思考文本；没有则为空串。 */
  partialThinking: string
  /** 当前流式助手消息的唯一标识（用于前端跨重连/切会话对齐 TPS 起点）。 */
  streamMessageKey?: string | null
  pendingCount: number
  error: string | null
  startedAt: number
  updatedAt: number
}

interface UiRequest {
  kind: 'confirm' | 'select' | 'input'
  /** 重连时原样重发的帧，浏览器据此重建对话框。 */
  frame: Record<string, unknown>
  resolve: (value: unknown) => void
  timer: NodeJS.Timeout
  signal?: AbortSignal
  onAbort?: () => void
}

export interface ChatRecord extends ChatInfo {
  /** 最近一次收到的用户消息：还没名字的会话在 agent_start 时拿它命名。 */
  lastPrompt: string
  /** 首条用户消息摘要。 */
  firstPrompt: string | null
  /** 运行时实例标识：心跳与释放都按它比对，同一会话不同实例互不干扰。 */
  instanceId: string
  /** 从哪条会话分叉来的；不是分叉的为 null。续接接口靠它做幂等：源会话再续接拿回这一份。 */
  forkedFrom: string | null
  /** 会话头里的分叉链（父文件绝对路径）；非分叉为 null。实体靠它补 parentFile。 */
  parentFile: string | null
  session: AgentSession
  unsubscribe: () => void
  transcript: string
  subscribers: Set<http.ServerResponse>
  uiPending: Map<string, UiRequest>
  pendingDelta: string
  pendingThinkingDelta: string
  streamSeq: number
  streamMessageKey: string | null
  flushTimer: NodeJS.Timeout | null
  telemetryTimer: NodeJS.Timeout | null
  lastTelemetrySyncAt: number
  streamStartedAt: number | null
  streamingOutputTokens: number
  currentToolCallName: string | null
  completedTurns: number
  tokens: SessionTokens
  phase: SessionPhase
  /** 中止扩展 UI 对话框：按 Esc 不该被一个等确认的扩展拖住两分钟。 */
  stopController: AbortController
  lastActivity: number
  /** 此刻在做什么：正在跑的工具、重试、压缩。工具可以并行，所以是一组。 */
  activity: ChatActivity
}

/** 一次正在执行的工具调用：参数摘要与开始时刻随事件走，前端计时以它为准。 */
export interface ToolRun {
  name: string
  /** 参数摘要（首个类路径/命令参数，折叠空白截 120 字）；提不出来为 null。 */
  detail: string | null
  /** 服务端收到 tool_execution_start 的时刻（epoch 毫秒）。 */
  startedAt: number
}

export interface ChatActivity {
  tools: Map<string, ToolRun>
  retry: { attempt: number; maxAttempts: number } | null
  compacting: boolean
}

const MAX_CHATS = MAX_CHATS_VALUE
const IDLE_MS = CHAT_IDLE_MS
const UI_TIMEOUT_MS = CHAT_UI_TIMEOUT_MS
const DELTA_FLUSH_MS = 50
const TELEMETRY_SYNC_THROTTLE_MS = 800

const CJK_PATTERN = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}\uac00-\ud7af]/u

function estimateChunkTokens(text: string): number {
  let cjk = 0
  let rest = 0
  for (const ch of text) {
    if (CJK_PATTERN.test(ch)) cjk++
    else rest++
  }
  return cjk + rest / 4
}

function normalizePromptSummary(raw: string): string | null {
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (!compact) return null
  return compact.length > 120 ? `${compact.slice(0, 120).trimEnd()}…` : compact
}

function extractUserContentText(content: unknown): string | null {
  if (typeof content === 'string') return normalizePromptSummary(content)
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const item of content) {
    if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
      const text = (item as { text?: unknown }).text
      if (typeof text === 'string' && text.trim()) parts.push(text.trim())
    }
  }
  return normalizePromptSummary(parts.join(' '))
}

function summarizeAgentSession(session: AgentSession): {
  firstPrompt: string | null
  latestPrompt: string | null
  completedTurns: number
  tokens: SessionTokens
  startedAt: number | null
} {
  let firstPrompt: string | null = null
  let latestPrompt: string | null = null
  let completedTurns = 0
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let total = 0
  let contextTokens: number | null = null
  let startedAt: number | null = null

  try {
    const header = session.sessionManager.getHeader()
    if (header?.timestamp) {
      const parsed = Date.parse(header.timestamp)
      if (Number.isFinite(parsed)) startedAt = parsed
    }
  } catch {
    /* ignore */
  }

  try {
    const usage = session.getContextUsage?.()
    if (usage && typeof usage.tokens === 'number' && Number.isFinite(usage.tokens)) {
      contextTokens = usage.tokens
    }
  } catch {
    /* ignore */
  }

  try {
    let hasAssistantInTurn = false
    for (const entry of session.sessionManager.getEntries()) {
      if (entry.type !== 'message') continue
      const message = (entry as { message?: { role?: unknown; content?: unknown; usage?: unknown } }).message
      if (!message) continue
      if (message.role === 'user') {
        if (hasAssistantInTurn) {
          completedTurns += 1
          hasAssistantInTurn = false
        }
        const text = extractUserContentText(message.content)
        if (text) {
          if (!firstPrompt) firstPrompt = text
          latestPrompt = text
        }
      } else if (message.role === 'assistant') {
        hasAssistantInTurn = true
        const u = message.usage as
          | { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number }
          | undefined
        if (u && typeof u === 'object') {
          const uIn = typeof u.input === 'number' && Number.isFinite(u.input) ? u.input : 0
          const uOut = typeof u.output === 'number' && Number.isFinite(u.output) ? u.output : 0
          const uCr = typeof u.cacheRead === 'number' && Number.isFinite(u.cacheRead) ? u.cacheRead : 0
          const uCw = typeof u.cacheWrite === 'number' && Number.isFinite(u.cacheWrite) ? u.cacheWrite : 0
          const uTot =
            typeof u.totalTokens === 'number' && Number.isFinite(u.totalTokens) && u.totalTokens > 0
              ? u.totalTokens
              : uIn + uOut + uCr + uCw
          input += uIn
          output += uOut
          cacheRead += uCr
          cacheWrite += uCw
          total += uTot
          if (uIn + uCr + uCw > 0) contextTokens = uIn + uCr + uCw
        }
      }
    }
    if (hasAssistantInTurn && !session.isStreaming) {
      completedTurns += 1
    }
  } catch {
    /* ignore */
  }

  return {
    firstPrompt,
    latestPrompt: latestPrompt ?? firstPrompt,
    completedTurns,
    tokens: { input, output, cacheRead, cacheWrite, total, contextTokens },
    startedAt,
  }
}

function refreshChatStats(chat: ChatRecord): void {
  const stats = summarizeAgentSession(chat.session)
  if (stats.firstPrompt && !chat.firstPrompt) chat.firstPrompt = stats.firstPrompt
  if (stats.latestPrompt && !chat.lastPrompt) chat.lastPrompt = stats.latestPrompt
  chat.completedTurns = stats.completedTurns
  chat.tokens = stats.tokens
}

function computeChatOutputTps(chat: ChatRecord, now: number): number | null {
  if (chat.streamStartedAt === null || chat.streamingOutputTokens <= 0) return null
  const elapsedSec = (now - chat.streamStartedAt) / 1000
  if (elapsedSec < 0.4) return null
  return Math.round((chat.streamingOutputTokens / elapsedSec) * 10) / 10
}

function scheduleTelemetrySync(chat: ChatRecord): void {
  const now = Date.now()
  const elapsed = now - chat.lastTelemetrySyncAt
  if (elapsed >= TELEMETRY_SYNC_THROTTLE_MS) {
    if (chat.telemetryTimer) {
      clearTimeout(chat.telemetryTimer)
      chat.telemetryTimer = null
    }
    chat.lastTelemetrySyncAt = now
    syncEntity(chat)
    return
  }
  if (chat.telemetryTimer) return
  chat.telemetryTimer = setTimeout(() => {
    chat.telemetryTimer = null
    chat.lastTelemetrySyncAt = Date.now()
    syncEntity(chat)
  }, TELEMETRY_SYNC_THROTTLE_MS - elapsed)
  chat.telemetryTimer.unref?.()
}

const chats = new Map<string, ChatRecord>()

export function chatCapacity(): { open: number; limit: number } {
  return { open: chats.size, limit: MAX_CHATS }
}

export function listChats(home?: string): ChatInfo[] {
  const all = [...chats.values()]
  return (home ? all.filter((chat) => chat.home === home) : all)
    .map(publicInfo)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export function getChat(sessionId: string): ChatInfo | null {
  const chat = chats.get(sessionId)
  return chat ? publicInfo(chat) : null
}

/**
 * 没名字的会话用首条用户消息命名。走 SDK 的 setSessionName 把名字写进会话文件，
 * 列表扫描、会话页标题、/name 改名都从同一处读。此时用户消息已入树，有父节点可挂。
 */
export function nameIfUnnamed(chat: Pick<ChatRecord, "name" | "lastPrompt" | "session">): void {
  if (chat.name || !chat.lastPrompt) return
  const title = chat.lastPrompt.replace(/\s+/g, ' ').slice(0, 60).trim()
  if (!title) return
  chat.session.setSessionName(title)
}

/**
 * 对话自身的运行态：只在这里改，实体状态由 `syncEntity` 按它投影。
 * 本包不动对话内部的状态机，只把写入口收敛成一个。
 */
function setChatState(chat: ChatRecord, next: ChatState): void {
  if (chat.state === next) return
  chat.state = next
}

/** 把运行时快照写进会话实体：state、队列、模型、错误都由这里同步。 */
function syncEntity(chat: ChatRecord): void {
  const latestSummary = chat.lastPrompt ? normalizePromptSummary(chat.lastPrompt) : null
  const firstSummary = chat.firstPrompt ?? latestSummary
  syncRuntime({
    sessionId: chat.sessionId,
    kind: 'chat',
    homePath: chat.home,
    filePath: chat.sessionFile,
    cwd: chat.cwd,
    parentFile: chat.parentFile,
    title: chat.name,
    firstMessage: firstSummary,
    latestMessage: latestSummary ?? firstSummary,
    telemetry: {
      startedAt: chat.startedAt,
      completedTurns: chat.completedTurns,
      tokens: chat.tokens,
      phase: chat.phase,
    },
    toState: chat.state === 'running' ? 'running' : chat.state === 'error' ? 'failed' : 'ready',
    model: parseModelRef(chat.model, chat.thinkingLevel),
    queue: chat.pendingCount,
    interactions: chat.uiPending.size,
    error: chat.error ? { message: chat.error, phase: 'turn' } : null,
    profileRevision: profileRevisionOf(chat.home),
    instanceId: chat.instanceId,
    activity: activityView(chat.activity),
  })
}

/** `provider/modelId` 拆成实体上的模型事实；拆不开的引用返回 null。 */
export function parseModelRef(
  model: string | null,
  thinkingLevel: string | null,
): { provider: string; modelId: string; thinkingLevel: string } | null {
  if (!model) return null
  const at = model.indexOf('/')
  if (at <= 0) return null
  return {
    provider: model.slice(0, at),
    modelId: model.slice(at + 1),
    thinkingLevel: thinkingLevel ?? '',
  }
}

/** 当前会话的权威行文本：轨迹接口与事件流首帧共用同一份。 */
export function chatTranscript(sessionId: string): string | null {
  const chat = chats.get(sessionId)
  return chat ? chat.transcript : null
}

/**
 * 活的对话运行时。
 *
 * 公开给同域的运行事实投影用：它要的是运行时对象本身（会话管理器、活跃工具），
 * 对外的 `ChatInfo` 不够。不在对话表里就是 null。
 */
export function liveChat(sessionId: string): ChatRecord | null {
  return chats.get(sessionId) ?? null
}

/**
 * 这条会话在本进程有没有运行时，包括从它分叉出来的那一份。
 * 分叉出来的运行时挂在另一个 id 上，但用户点的是源会话，续接要幂等地拿回同一份。
 */
export function runtimeFor(sessionId: string): ChatInfo | null {
  const own = chats.get(sessionId)
  if (own) return publicInfo(own)
  for (const chat of chats.values()) {
    if (chat.forkedFrom === sessionId) return publicInfo(chat)
  }
  return null
}

function publicInfo(chat: ChatRecord): ChatInfo {
  return {
    tools: toolsView(chat.activity),
    sessionId: chat.sessionId,
    home: chat.home,
    cwd: chat.cwd,
    model: chat.model,
    thinkingLevel: chat.thinkingLevel,
    sessionFile: chat.sessionFile,
    name: chat.name,
    state: chat.state,
    isStreaming: chat.session.isStreaming,
    partial: chat.partial,
    partialThinking: chat.partialThinking,
    streamMessageKey: chat.streamMessageKey,
    pendingCount: chat.pendingCount,
    error: chat.error,
    startedAt: chat.startedAt,
    updatedAt: chat.updatedAt,
  }
}

// ---------------------------------------------------------------------------
// 对话可选项：模型、默认值、agent 清单、会话根
// ---------------------------------------------------------------------------

export interface ChatModelOption {
  provider: string
  providerName: string
  id: string
  name: string
  reasoning: boolean
  images: boolean
  /** 该模型接受的思考档位；与 pi 的 `getSupportedThinkingLevels` 同一口径。 */
  thinkingLevels: string[]
  thinkingLevelMap: Record<string, string | null> | null
}

export interface ChatOptionsView {
  models: ChatModelOption[]
  /** `enabledModels` 真的限定了范围（解析出至少一个模型）时为 true。 */
  isScoped: boolean
  scopeWarnings: string[]
  defaultModel: string | null
  defaultThinkingLevel: string | null
  /** `enabledModels` 里用 `:level` 钉住的档位，按 `provider/modelId` 索引。 */
  thinkingLevelPins: Record<string, string>
  agents: string[]
  sessionRoot: string
  sessionRootExists: boolean
  defaultCwd: string
  /** 运行时目录采集时间；null 表示还没采集过。 */
  catalogFetchedAt: number | null
}

/**
 * 对话可选项。
 *
 * 模型候选跟 pi 的 `/model` 选择器同一份口径：`enabledModels` 决定可见范围
 * （支持 glob、模糊匹配与 `:thinkingLevel` 后缀，解析不到时回退到全部可用），
 * 不在范围内的模型不返回。思考档位按模型给，不再是一张全局表。
 */
export async function chatOptions(home: string): Promise<ChatOptionsView> {
  const sdk = await loadSdk()
  const cwd = catalogCwd()
  // 与真实会话同一份合并规则：全局 settings.json 叠加项目级 .pi/settings.json。
  const settings = sdk.SettingsManager.create(cwd, home)
  const catalog = readCachedCatalog(home)
  const all = catalog?.models ?? []
  const provider = settings.getDefaultProvider() ?? ''
  const modelId = settings.getDefaultModel() ?? ''
  const savedDefault = provider && modelId ? `${provider}/${modelId}` : null

  // 目录未采集时只能回默认值：界面提示去管理台刷新目录，不编造候选。
  if (all.length === 0) {
    const root = sessionRoot(home)
    return {
      models: [],
      isScoped: false,
      scopeWarnings: [],
      defaultModel: savedDefault,
      defaultThinkingLevel: settings.getDefaultThinkingLevel() ?? null,
      thinkingLevelPins: {},
      agents: listAgentProfiles(home).map((profile) => profile.file.replace(/\.md$/i, '')),
      sessionRoot: root,
      sessionRootExists: existsSync(root) && statSync(root).isDirectory(),
      defaultCwd: resolveCwd(undefined),
      catalogFetchedAt: catalog?.fetchedAt ?? null,
    }
  }

  // 范围解析只用模型表本身（provider / id / name），不需要再起一次运行时。
  const patterns = (settings.getEnabledModels() ?? []).map((item) => item.trim()).filter(Boolean)
  const scope =
    patterns.length > 0
      ? await sdk.resolveModelScopeWithDiagnostics(patterns, {
          getAvailable: async () => all,
        } as never)
      : { scopedModels: [], diagnostics: [] }
  const isScoped = scope.scopedModels.length > 0
  const visible = isScoped ? scope.scopedModels.map((scoped) => scoped.model) : all
  const pins = new Map<string, string>()
  for (const scoped of scope.scopedModels) {
    if (scoped.thinkingLevel) pins.set(modelRef(scoped.model), scoped.thinkingLevel)
  }

  const providerNames = new Map((catalog?.providers ?? []).map((entry) => [entry.id, entry.name]))
  const byRef = new Map(all.map((model) => [modelRef(model), model]))
  const models: ChatModelOption[] = visible.map((model) => {
    const ref = modelRef(model)
    const meta = byRef.get(ref)
    return {
      provider: model.provider,
      providerName: providerNames.get(model.provider) ?? model.provider,
      id: model.id,
      name: meta?.name ?? model.id,
      reasoning: meta?.reasoning ?? false,
      images: meta?.images ?? false,
      // 老缓存没有逐模型档位：按 reasoning 退回 pi 的基础档位（xhigh/max 需要显式映射）。
      thinkingLevels: meta?.thinkingLevels ?? (meta?.reasoning ? ['off', 'minimal', 'low', 'medium', 'high'] : ['off']),
      thinkingLevelMap: meta?.thinkingLevelMap ?? null,
    }
  })

  // 默认模型：settings 的默认值在范围内才生效，否则用范围首项，再退到首个可见模型。
  const defaultModel =
    savedDefault && models.some((model) => modelRef(model) === savedDefault)
      ? savedDefault
      : (visible[0] ? modelRef(visible[0]) : null)

  // 思考级别：`:level` 钉住 > 该模型的单独设置 > 全局默认，与 pi 启动时一致。
  // 再按该模型支持的档位收一下就得到服务端实际会用的值，界面与服务端不出现两个数。
  const [defaultProvider, defaultModelId] = defaultModel ? splitModelRef(defaultModel) : ['', '']
  const defaultThinkingLevel = defaultModel
    ? clampThinking(
        pins.get(defaultModel) ??
          settings.getModelThinkingLevel(defaultProvider, defaultModelId) ??
          settings.getDefaultThinkingLevel() ??
          '',
        byRef.get(defaultModel)?.thinkingLevels ?? [],
      )
    : (settings.getDefaultThinkingLevel() ?? null)

  const root = sessionRoot(home)
  return {
    models,
    isScoped,
    scopeWarnings: scope.diagnostics.map((diagnostic) => diagnostic.message),
    defaultModel,
    defaultThinkingLevel,
    thinkingLevelPins: Object.fromEntries(pins),
    agents: listAgentProfiles(home).map((profile) => profile.file.replace(/\.md$/i, '')),
    sessionRoot: root,
    sessionRootExists: existsSync(root) && statSync(root).isDirectory(),
    defaultCwd: resolveCwd(undefined),
    catalogFetchedAt: catalog?.fetchedAt ?? null,
  }
}

/** 拆 `provider/modelId`：只按第一个斜杠拆，modelId 本身可以含斜杠。 */
function splitModelRef(ref: string): [string, string] {
  const slash = ref.indexOf('/')
  return slash <= 0 ? ['', ''] : [ref.slice(0, slash), ref.slice(slash + 1)]
}

function modelRef(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`
}

/** 档位收就：与 pi 的 `clampThinkingLevel` 同一顺序（先向上找，再向下找）。 */
const THINKING_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function clampThinking(level: string, supported: readonly string[]): string | null {
  if (!level) return supported[0] ?? null
  if (supported.length === 0 || supported.includes(level)) return level
  const index = THINKING_ORDER.indexOf(level)
  if (index === -1) return supported[0] ?? null
  for (let i = index; i < THINKING_ORDER.length; i += 1) {
    if (supported.includes(THINKING_ORDER[i])) return THINKING_ORDER[i]
  }
  for (let i = index - 1; i >= 0; i -= 1) {
    if (supported.includes(THINKING_ORDER[i])) return THINKING_ORDER[i]
  }
  return supported[0] ?? null
}

// ---------------------------------------------------------------------------
// 扩展 UI 桥接
// ---------------------------------------------------------------------------

/**
 * 扩展的交互请求（确认、选择、输入）转成帧，等浏览器回执。
 *
 * `ExtensionUIContext` 有二十多个成员，TUI 专属能力做成 headless stub（静默丢弃
 * 或降级成通知）；只有对话框类方法需要真正实现。
 *
 * 超时规则：扩展给了正的有限值就取它与服务端上限的较小值，其余（没有、
 * `Infinity`、负数）一律用服务端上限。取消/超时都广播 `extension_ui_closed`，
 * 浏览器据此移除对话框；重连时 `attachChatStream` 会把仍然挂着的请求重发。
 */
function createUiContext(getChatId: () => string | null) {
  const request = (
    kind: 'confirm' | 'select' | 'input',
    title: string,
    payload: Record<string, unknown>,
    opts?: { signal?: AbortSignal; timeout?: number },
  ): Promise<unknown> => {
    const chatId = getChatId()
    const chat = chatId ? chats.get(chatId) : null
    if (!chat) return Promise.reject(new Error('对话已结束'))
    const requestId = randomUUID()
    const requested = opts?.timeout
    const timeoutMs =
      typeof requested === 'number' && Number.isFinite(requested) && requested > 0
        ? Math.min(requested, UI_TIMEOUT_MS)
        : UI_TIMEOUT_MS
    return new Promise((resolve) => {
      const finish = (value: unknown): void => {
        const pending = chat.uiPending.get(requestId)
        if (!pending) return
        chat.uiPending.delete(requestId)
        clearTimeout(pending.timer)
        if (pending.onAbort) pending.signal?.removeEventListener('abort', pending.onAbort)
        if (chat.uiPending.size === 0) {
          const [tool] = chat.activity.tools.values()
          chat.phase =
            chat.state === 'running'
              ? tool
                ? {
                    category: 'wait',
                    substate: 'wait_tool',
                    since: tool.startedAt,
                    toolName: tool.name,
                    toolDetail: tool.detail,
                  }
                : { category: 'wait', substate: 'wait_llm', since: Date.now() }
              : { category: 'wait', substate: 'wait_user', since: Date.now(), interactionKind: 'idle' }
        } else {
          const [nextPending] = chat.uiPending.values()
          chat.phase = {
            category: 'wait',
            substate: 'wait_user',
            since: Date.now(),
            interactionKind: nextPending.kind,
          }
        }
        syncEntity(chat)
        broadcast(chat, { type: 'extension_ui_closed', requestId })
        resolve(value)
      }
      const cancelValue = kind === 'confirm' ? false : undefined
      const timer = setTimeout(() => finish(cancelValue), timeoutMs)
      // 会话级 stop 信号（Esc / abort）与扩展自己的信号任何一个触发都视为取消。
      const signal = opts?.signal
        ? AbortSignal.any([opts.signal, chat.stopController.signal])
        : chat.stopController.signal
      const onAbort = () => finish(cancelValue)
      if (signal.aborted) {
        clearTimeout(timer)
        resolve(cancelValue)
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      const frame = { type: 'extension_ui_request', requestId, kind, title, timeoutMs, ...payload }
      chat.uiPending.set(requestId, { kind, frame, resolve: finish, timer, signal, onAbort })
      chat.phase = {
        category: 'wait',
        substate: 'wait_user',
        since: Date.now(),
        interactionKind: kind,
      }
      syncEntity(chat)
      broadcast(chat, frame)
    })
  }

  const notify = (message: string, type?: string): void => {
    const chatId = getChatId()
    const chat = chatId ? chats.get(chatId) : null
    if (chat) broadcast(chat, { type: 'notify', message, level: type ?? 'info' })
  }

  // 只实现 headless 环境有意义的成员，其余为 no-op；调用方按 ExtensionUIContext 使用。
  const stub = {
    select: (title: string, options: string[], opts?: { signal?: AbortSignal; timeout?: number }) =>
      request('select', title, { options }, opts) as Promise<string | undefined>,
    confirm: (title: string, message: string, opts?: { signal?: AbortSignal; timeout?: number }) =>
      request('confirm', title, { message }, opts) as Promise<boolean>,
    input: (title: string, placeholder?: string, opts?: { signal?: AbortSignal; timeout?: number }) =>
      request('input', title, { placeholder }, opts) as Promise<string | undefined>,
    notify,
    onTerminalInput: () => () => undefined,
    setStatus: () => undefined,
    setWorkingMessage: () => undefined,
    setWorkingVisible: () => undefined,
    setWorkingIndicator: () => undefined,
    setHiddenThinkingLabel: () => undefined,
    setWidget: () => undefined,
    setFooter: () => undefined,
    setHeader: () => undefined,
    setTitle: () => undefined,
    custom: () => Promise.reject(new Error('对话界面不支持自定义组件')),
    pasteToEditor: () => undefined,
    setEditorText: () => undefined,
    getEditorText: () => '',
    editor: (title: string, prefill?: string, opts?: { signal?: AbortSignal; timeout?: number }) =>
      request('input', title, { placeholder: prefill ?? '' }, opts) as Promise<string | undefined>,
    addAutocompleteProvider: () => undefined,
    setEditorComponent: () => undefined,
    getTheme: () => undefined,
    getAllThemes: () => [],
    getToolsExpanded: () => false,
    setToolsExpanded: () => undefined,
  }
  return stub
}

// ---------------------------------------------------------------------------
// 建会话
// ---------------------------------------------------------------------------

export interface CreateChatOptions {
  home: string
  cwd?: string
  model?: string
  thinkingLevel?: string
  subagent?: string | null
  /** 续写同一文件。 */
  sessionFile?: string | null
  /** 源会话正被别的进程写着：复制成新会话再装配。 */
  forkFrom?: { sessionId: string; file: string; cwd: string } | null
}

export async function createChat(options: CreateChatOptions): Promise<ChatInfo> {
  if (chats.size >= MAX_CHATS) {
    throw new HomeError(
      `同时打开的对话已达上限 ${MAX_CHATS}，先关掉一个再开`,
      429,
      'too_many_chats',
    )
  }

  // 续聊：装配期间先把实体标成「装配中」，并发请求据此拿 409 而不是又装一份。
  // 文件名就是会话 id，装配后再按真实 id 补一次（幂等），两种口径都不漏。
  // 能不能续、要不要分叉由续接接口判定，这里只管装配。
  const resumeId = options.sessionFile ? sessionIdOfFile(options.sessionFile) : null
  if (resumeId) transition(resumeId, 'loading')

  let chatId: string | null = null
  const uiContext = createUiContext(() => chatId)

  let assembled: AssembledSession
  try {
    assembled = await assembleSession({
      home: options.home,
      cwd: options.cwd,
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      subagent: options.subagent,
      sessionFile: options.sessionFile,
      forkFrom: options.forkFrom && { file: options.forkFrom.file, cwd: options.forkFrom.cwd },
      uiContext: uiContext as never,
      abortHandler: () => {
        if (chatId) void abortChat(chatId)
      },
    })
  } catch (error) {
    // 装配失败要离开「装配中」，否则实体永远卡在 loading，连删除都做不了。
    if (resumeId) {
      transition(resumeId, 'failed', {
        error: { message: error instanceof Error ? error.message : String(error), phase: 'assemble' },
      })
    }
    throw error
  }

  const existing = chats.get(assembled.sessionId)
  if (existing) {
    // 同一会话文件不能有两个运行时并行追加：丢掉这份新装配的会话，接到已有对话上。
    await disposeSession(assembled.session, options.home)
    existing.lastActivity = Date.now()
    // 接回已有运行时：实体按它的真实状态回到 ready（正在跑就保持 running），
    // 否则一次并发续聊会把实体永久卡在 loading。
    if (existing.state !== 'running') transition(assembled.sessionId, 'ready')
    return { ...publicInfo(existing), fallbackMessage: null } as ChatInfo & {
      fallbackMessage: string | null
    }
  }

  // 装配前的 loading 是按文件名推的 id，这里按会话头里的真实 id 再对一次。
  transition(assembled.sessionId, 'loading')

  chatId = assembled.sessionId
  // 界面发起的对话：这次真的开了一份新会话文件，记一笔来源，侧栏行与会话页据此打标。
  // 续聊已有文件不记（发起来源不因后来续聊而改变），占用分叉出的新会话要记。
  if (!options.sessionFile) markWebOriginated(assembled.sessionId)
  const initialStats = summarizeAgentSession(assembled.session)
  const now = Date.now()
  const chat: ChatRecord = {
    instanceId: randomUUID(),
    sessionId: assembled.sessionId,
    home: options.home,
    cwd: assembled.cwd,
    model: assembled.model,
    thinkingLevel: assembled.thinkingLevel,
    sessionFile: assembled.sessionFile,
    forkedFrom: options.forkFrom?.sessionId ?? null,
    /** 分叉链：装配好的会话头里有就用，syncEntity 靠它给实体补 parentFile。 */
    parentFile: parentFileOfSession(assembled.session),
    name: assembled.session.sessionManager.getSessionName() ?? null,
    firstPrompt: initialStats.firstPrompt,
    lastPrompt: initialStats.latestPrompt ?? '',
    state: 'idle',
    isStreaming: false,
    partial: '',
    partialThinking: '',
    pendingCount: 0,
    error: null,
    startedAt: initialStats.startedAt ?? now,
    updatedAt: now,
    /** 占位：ChatInfo 契约要求此字段；真源是 activity，publicInfo 每次重新投影。 */
    tools: [],
    session: assembled.session,
    unsubscribe: () => undefined,
    transcript: transcriptOf(assembled.session),
    subscribers: new Set(),
    uiPending: new Map(),
    pendingDelta: '',
    pendingThinkingDelta: '',
    streamSeq: 0,
    streamMessageKey: null,
    flushTimer: null,
    telemetryTimer: null,
    lastTelemetrySyncAt: now,
    streamStartedAt: null,
    streamingOutputTokens: 0,
    currentToolCallName: null,
    completedTurns: initialStats.completedTurns,
    tokens: initialStats.tokens,
    phase: { category: 'wait', substate: 'wait_user', since: now, interactionKind: 'idle' },
    stopController: new AbortController(),
    lastActivity: now,
    activity: { tools: new Map(), retry: null, compacting: false },
  }
  chat.unsubscribe = assembled.session.subscribe((event) => handleEvent(chat, event))
  chats.set(chat.sessionId, chat)
  syncEntity(chat)
  ensureReaper()
  return { ...publicInfo(chat), fallbackMessage: assembled.fallbackMessage } as ChatInfo & {
    fallbackMessage: string | null
  }
}

/** 会话文件的行文本：运行事实投影与轨迹接口都从同一份行重建。 */
export function transcriptOf(session: AgentSession): string {
  const header = session.sessionManager.getHeader()
  const entries = session.sessionManager.getEntries()
  const lines: string[] = []
  if (header) lines.push(JSON.stringify(header))
  for (const entry of entries) lines.push(JSON.stringify(entry))
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

/** 装配好的会话头里的分叉链；非分叉或头部还没写出时为 null。 */
function parentFileOfSession(session: AgentSession): string | null {
  const header = session.sessionManager.getHeader()
  return typeof header?.parentSession === 'string' && header.parentSession ? header.parentSession : null
}

/** 会话文件路径推会话 id：pi 的会话文件名就是会话头里的 id。 */
function sessionIdOfFile(filePath: string): string {
  return basename(filePath).replace(/\.jsonl$/i, '')
}

// ---------------------------------------------------------------------------
// 事件转发
// ---------------------------------------------------------------------------

function handleEvent(chat: ChatRecord, event: { type: string } & Record<string, unknown>): void {
  const now = Date.now()
  chat.updatedAt = now
  chat.lastActivity = now
  switch (event.type) {
    case 'agent_start':
      setChatState(chat, 'running')
      chat.error = null
      chat.streamStartedAt = null
      chat.streamingOutputTokens = 0
      chat.currentToolCallName = null
      if (!chat.firstPrompt && chat.lastPrompt) {
        chat.firstPrompt = normalizePromptSummary(chat.lastPrompt)
      }
      chat.phase = { category: 'wait', substate: 'wait_llm', since: now }
      nameIfUnnamed(chat)
      refreshChatStats(chat)
      syncEntity(chat)
      broadcast(chat, { type: 'agent_start' })
      break
    case 'agent_settled':
      flushDelta(chat)
      if (chat.telemetryTimer) {
        clearTimeout(chat.telemetryTimer)
        chat.telemetryTimer = null
      }
      setChatState(chat, 'idle')
      chat.partial = ''
      chat.partialThinking = ''
      chat.streamMessageKey = null
      chat.streamStartedAt = null
      chat.streamingOutputTokens = 0
      chat.currentToolCallName = null
      // 被中止的工具不会再发 end：回合结束就是进展清零的地方。
      chat.activity.tools.clear()
      chat.activity.retry = null
      chat.activity.compacting = false
      chat.phase = { category: 'wait', substate: 'wait_user', since: now, interactionKind: 'idle' }
      refreshChatStats(chat)
      refreshTranscript(chat)
      syncEntity(chat)
      broadcast(chat, { type: 'agent_settled', aborted: event.aborted === true })
      break
    case 'message_start': {
      // 只有助手消息才重置流式文本：用户消息与工具结果的 message_start
      // 不能把正在流的那段抹掉。
      const message = event.message as { role?: string } | undefined
      const isAssistant = message?.role === 'assistant'
      if (isAssistant) {
        chat.partial = ''
        chat.partialThinking = ''
        chat.streamStartedAt = null
        chat.streamingOutputTokens = 0
        chat.currentToolCallName = null
        chat.streamMessageKey = `${chat.sessionId}:${++chat.streamSeq}`
      } else if (message?.role === 'user') {
        refreshChatStats(chat)
        syncEntity(chat)
      }
      broadcast(chat, {
        type: 'message_start',
        role: message?.role ?? null,
        streamMessageKey: isAssistant ? chat.streamMessageKey : null,
      })
      break
    }
    case 'message_update': {
      const assistant = event.assistantMessageEvent as
        | {
            type?: string
            delta?: string
            contentIndex?: number
            toolCall?: { name?: string }
            partial?: { content?: Array<{ type?: string; name?: string }> }
            [key: string]: unknown
          }
        | undefined
      if (assistant?.type) {
        let nextSubstate: 'thinking' | 'talking' | 'tool_calling' | null = null
        if (assistant.type === 'text_delta' || assistant.type === 'text_start') {
          nextSubstate = 'talking'
          if (assistant.type === 'text_delta' && typeof assistant.delta === 'string') {
            chat.partial += assistant.delta
            chat.pendingDelta += assistant.delta
            chat.streamStartedAt ??= now
            chat.streamingOutputTokens += estimateChunkTokens(assistant.delta)
            scheduleDelta(chat)
          }
        } else if (assistant.type === 'thinking_delta' || assistant.type === 'thinking_start') {
          nextSubstate = 'thinking'
          if (assistant.type === 'thinking_delta' && typeof assistant.delta === 'string') {
            chat.partialThinking += assistant.delta
            chat.pendingThinkingDelta += assistant.delta
            chat.streamStartedAt ??= now
            chat.streamingOutputTokens += estimateChunkTokens(assistant.delta)
            scheduleDelta(chat)
          }
        } else if (
          assistant.type === 'toolcall_start' ||
          assistant.type === 'toolcall_delta' ||
          assistant.type === 'toolcall_end'
        ) {
          nextSubstate = 'tool_calling'
          if (assistant.type === 'toolcall_delta' && typeof assistant.delta === 'string') {
            chat.streamStartedAt ??= now
            chat.streamingOutputTokens += estimateChunkTokens(assistant.delta)
          }
          if (assistant.type === 'toolcall_end' && typeof assistant.toolCall?.name === 'string') {
            chat.currentToolCallName = assistant.toolCall.name
          } else if (Array.isArray(assistant.partial?.content)) {
            for (let i = assistant.partial.content.length - 1; i >= 0; i--) {
              const block = assistant.partial.content[i]
              if (block?.type === 'toolCall' && typeof block.name === 'string' && block.name) {
                chat.currentToolCallName = block.name
                break
              }
            }
          }
        }

        if (nextSubstate) {
          const substateChanged =
            chat.phase.category !== 'output' || chat.phase.substate !== nextSubstate
          const since = substateChanged ? now : chat.phase.since
          chat.phase = {
            category: 'output',
            substate: nextSubstate,
            since,
            ...(nextSubstate === 'tool_calling' && chat.currentToolCallName
              ? { toolName: chat.currentToolCallName }
              : {}),
            metrics: {
              inputTokens: chat.tokens.contextTokens ?? chat.tokens.input,
              outputTps: computeChatOutputTps(chat, now),
              streamingOutputTokens: Math.round(chat.streamingOutputTokens),
            },
          }
          if (substateChanged) {
            chat.lastTelemetrySyncAt = now
            syncEntity(chat)
          } else {
            scheduleTelemetrySync(chat)
          }
        }
      }
      // 去掉 `partial`：它每个 delta 都带一遍完整半截消息，文本流会变成 O(n²) 带宽。
      if (assistant) {
        const { partial: _partial, ...framed } = assistant
        broadcast(chat, { type: 'message_update', assistant: framed })
      }
      break
    }
    case 'message_end':
      flushDelta(chat)
      chat.partial = ''
      chat.partialThinking = ''
      chat.streamMessageKey = null
      chat.streamStartedAt = null
      chat.streamingOutputTokens = 0
      chat.currentToolCallName = null
      refreshChatStats(chat)
      refreshTranscript(chat)
      syncEntity(chat)
      broadcast(chat, { type: 'message_end' })
      break
    case 'turn_end':
      refreshChatStats(chat)
      refreshTranscript(chat)
      syncEntity(chat)
      broadcast(chat, { type: 'turn_end' })
      break
    case 'entry_appended':
      // SDK 目前并不总是发这个事件，落盘后仍以 refreshTranscript 的整段回放为准。
      flushDelta(chat)
      refreshChatStats(chat)
      refreshTranscript(chat)
      break
    case 'queue_update': {
      const steering = Array.isArray(event.steering) ? event.steering : []
      const followUp = Array.isArray(event.followUp) ? event.followUp : []
      chat.pendingCount = steering.length + followUp.length
      syncEntity(chat)
      broadcast(chat, { type: 'queue_update', steering, followUp })
      break
    }
    case 'thinking_level_changed':
      chat.thinkingLevel = typeof event.level === 'string' ? event.level : chat.thinkingLevel
      syncEntity(chat)
      broadcast(chat, { type: 'thinking_level_changed', level: event.level })
      break
    case 'session_info_changed':
      chat.name = typeof event.name === 'string' ? event.name : null
      syncEntity(chat)
      broadcast(chat, { type: 'session_info_changed', name: event.name ?? null })
      break
    case 'agent_end':
      break
    case 'tool_execution_start':
    case 'tool_execution_end':
    case 'compaction_start':
    case 'compaction_end':
    case 'auto_retry_start':
    case 'auto_retry_end': {
      applyActivity(chat.activity, event)
      const [firstTool] = chat.activity.tools.values()
      if (firstTool) {
        chat.phase = {
          category: 'wait',
          substate: 'wait_tool',
          since: firstTool.startedAt,
          toolName: firstTool.name,
          toolDetail: firstTool.detail,
        }
      } else if (chat.state === 'running') {
        chat.phase = {
          category: 'wait',
          substate: 'wait_llm',
          since: now,
        }
      }
      if (event.type === 'compaction_end') {
        refreshChatStats(chat)
        refreshTranscript(chat)
      }
      syncEntity(chat)
      broadcast(chat, { ...event })
      break
    }
    default:
      // 工具的 update 与摘要重试事件平铺转发：前端要 toolName、toolCallId 与
      // durationMs，多套一层 `event` 没有意义。它们不改变实体上的进展。
      broadcast(chat, { ...event })
  }
}

/**
 * 参数摘要：取第一个类路径或命令样子的字符串参数（path/file_path/command/pattern/…），
 * 折叠空白后截到 120 字。只是给用户指个方向，不追求完整还原参数。
 * 与 web/src/views/chat/tool-summary.ts 同构镜像：server 与 web 不互相 import，两份同步改。
 */
const TOOL_DETAIL_MAX = 120
const PATH_LIKE_KEY = /^(path|file_?path|dir_?path|command|cmd|pattern|query|url|skill|prompt)$/i
export function summarizeToolArgs(args: unknown): string | null {
  if (typeof args !== 'object' || args === null) return null
  let fallback: string | null = null
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string' || !value.trim()) continue
    const text = value.replace(/\s+/g, ' ').trim()
    const clamped = text.length > TOOL_DETAIL_MAX ? `${text.slice(0, TOOL_DETAIL_MAX)}…` : text
    if (PATH_LIKE_KEY.test(key)) return clamped
    fallback ??= clamped
  }
  return fallback
}

/**
 * 进展只在这一个函数里改：工具可以并行，所以是一组；重试与压缩同一时刻最多一个。
 * 被中止的工具不会再发 `tool_execution_end`，回合结束（`agent_settled`）时统一清零。
 */
export function applyActivity(
  activity: ChatActivity,
  event: { type: string } & Record<string, unknown>,
): void {
  switch (event.type) {
    case 'tool_execution_start': {
      if (typeof event.toolName !== 'string') break
      const id = typeof event.toolCallId === 'string' && event.toolCallId ? event.toolCallId : event.toolName
      activity.tools.set(id, {
        name: event.toolName,
        detail: summarizeToolArgs(event.args),
        startedAt: Date.now(),
      })
      break
    }
    case 'tool_execution_end': {
      const id = typeof event.toolCallId === 'string' && event.toolCallId ? event.toolCallId : null
      if (id && activity.tools.has(id)) {
        activity.tools.delete(id)
        break
      }
      // 没有 id 兜底按名字删（事件缺 id 或老形状）；同名并行时删最早开始的那个。
      if (typeof event.toolName === 'string') {
        for (const [key, run] of activity.tools) {
          if (run.name === event.toolName) {
            activity.tools.delete(key)
            break
          }
        }
      }
      break
    }
    case 'compaction_start':
      activity.compacting = true
      break
    case 'compaction_end':
      activity.compacting = false
      break
    case 'auto_retry_start':
      activity.retry = {
        attempt: Number(event.attempt) || 0,
        maxAttempts: Number(event.maxAttempts) || 0,
      }
      break
    case 'auto_retry_end':
      activity.retry = null
      break
  }
}

/** 进展投影到实体上的形状；没有进展时只剩 `compacting: false`。 */
export function activityView(activity: ChatActivity): RuntimeActivity {
  const [tool] = activity.tools.values()
  return {
    ...(tool ? { tool: tool.name, toolDetail: tool.detail, toolStartedAt: tool.startedAt } : {}),
    ...(activity.retry ? { retry: activity.retry } : {}),
    compacting: activity.compacting,
  }
}

/** 全部在跑的工具：state 帧与对话信息接口用它，前端据此渲染与计时。 */
export function toolsView(activity: ChatActivity): Array<ToolRun & { id: string }> {
  return [...activity.tools].map(([id, run]) => ({ id, ...run }))
}

/**
 * 比较新旧行文本：严格追加返回增量，其它（压缩、外部重写、变短）回全量。
 * 追加是每轮对话的常态，全量是例外；判错的方向只有一个，把非追加当追加会丢内容，
 * 把追加当全量只是多传一遍。先比长度是快路径：没变长就不可能是追加。
 */
export function transcriptDelta(
  previous: string,
  next: string,
): { kind: 'append' | 'full'; jsonl: string } | null {
  if (next === previous) return null
  if (next.length > previous.length && next.startsWith(previous)) {
    return { kind: 'append', jsonl: next.slice(previous.length) }
  }
  return { kind: 'full', jsonl: next }
}

/**
 * 用会话管理器里的条目重建整段行文本并推给浏览器。
 *
 * 不依赖 `entry_appended`（实测不触发）：消息落盘后一次性把整段文本发过去，
 * 浏览器仍然用同一个 `parsePiJsonl` 解析，与大文件回放走同一条路径。
 * 追加型变化只发增量帧（transcript_append），压缩等重写回全量帧；
 * 事件流首帧始终是全量，客户端拿它无条件重置本地文本，重连不会翻倍。
 */
function refreshTranscript(chat: ChatRecord): void {
  const next = transcriptOf(chat.session)
  const delta = transcriptDelta(chat.transcript, next)
  if (!delta) return
  chat.transcript = next
  if (delta.kind === 'append') broadcast(chat, { type: 'transcript_append', jsonl: delta.jsonl })
  else broadcast(chat, { type: 'transcript', jsonl: next })
}

function scheduleDelta(chat: ChatRecord): void {
  if (chat.flushTimer) return
  chat.flushTimer = setTimeout(() => {
    chat.flushTimer = null
    flushDelta(chat)
  }, DELTA_FLUSH_MS)
}

function flushDelta(chat: ChatRecord): void {
  if (chat.pendingDelta) {
    const text = chat.pendingDelta
    chat.pendingDelta = ''
    broadcast(chat, { type: 'delta', text })
  }
  if (chat.pendingThinkingDelta) {
    const text = chat.pendingThinkingDelta
    chat.pendingThinkingDelta = ''
    broadcast(chat, { type: 'thinking_delta', text })
  }
}

function broadcast(chat: ChatRecord, frame: Record<string, unknown>): void {
  const payload = `data: ${JSON.stringify(frame)}\n\n`
  for (const subscriber of chat.subscribers) {
    try {
      subscriber.write(payload)
    } catch {
      chat.subscribers.delete(subscriber)
    }
  }
}

// ---------------------------------------------------------------------------
// 操作
// ---------------------------------------------------------------------------

export type PromptDisposition = 'started' | 'queued' | 'handled'

/**
 * 发一条消息。只等“是否受理”的预检，不等整轮跑完。
 *
 * SDK 的 `prompt()` 会持续到回合结束；如果 API 也等它，一个长回合会把 HTTP
 * 请求括住几分钟，前端也分不清“提交失败”与“运行中出错”。运行期错误改走 SSE
 * 的 `error` 帧。
 */
export async function promptChat(
  sessionId: string,
  text: string,
  mode?: 'steer' | 'followUp',
): Promise<{ disposition: PromptDisposition }> {
  const chat = requireChat(sessionId)
  const trimmed = text.trim()
  if (!trimmed) throw new HomeError('消息不能为空', 400, 'invalid_request')
  chat.lastActivity = Date.now()
  chat.lastPrompt = trimmed

  const accepted = new Promise<{ disposition: PromptDisposition }>((resolve, reject) => {
    const run = chat.session.prompt(trimmed, {
      // 流式期间 SDK 要求显式指定排队方式，缺了会直接抛错。
      ...(chat.session.isStreaming || chat.pendingCount > 0
        ? { streamingBehavior: mode ?? 'followUp' }
        : {}),
      preflightResult: (disposition) => resolve({ disposition }),
    })
    run.catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      chat.error = message
      setChatState(chat, 'error')
      syncEntity(chat)
      broadcast(chat, { type: 'error', message })
      reject(new HomeError(message, 400, 'prompt_failed'))
    })
  })
  return await accepted
}

export async function abortChat(sessionId: string): Promise<{ steering: string[]; followUp: string[] }> {
  const chat = requireChat(sessionId)
  // 先取消挂着等回执的扩展对话框：`session.abort()` 会等空闲，而一个
  // `await ui.confirm()` 的扩展会让“按 Esc”实际卡到超时。
  chat.stopController.abort()
  chat.stopController = new AbortController()
  const cleared = chat.session.clearQueue()
  await chat.session.abort()
  chat.pendingCount = 0
  if (!chat.session.isStreaming && chat.state === 'running') {
    // 兜底：若底层会话已结束流式但状态仍停在 running（如异常中断未触发 agent_settled），立即收敛到 idle。
    flushDelta(chat)
    if (chat.telemetryTimer) {
      clearTimeout(chat.telemetryTimer)
      chat.telemetryTimer = null
    }
    setChatState(chat, 'idle')
    chat.partial = ''
    chat.partialThinking = ''
    chat.streamMessageKey = null
    chat.streamStartedAt = null
    chat.streamingOutputTokens = 0
    chat.currentToolCallName = null
    chat.activity.tools.clear()
    chat.activity.retry = null
    chat.activity.compacting = false
    chat.phase = { category: 'wait', substate: 'wait_user', since: Date.now(), interactionKind: 'idle' }
    refreshChatStats(chat)
    refreshTranscript(chat)
    broadcast(chat, { type: 'agent_settled', aborted: true })
  }
  syncEntity(chat)
  broadcast(chat, { type: 'queue_update', steering: [], followUp: [] })
  return { steering: [...(cleared.steering ?? [])], followUp: [...(cleared.followUp ?? [])] }
}

export async function setChatModel(
  sessionId: string,
  provider: string,
  modelId?: string,
  thinkingLevel?: string,
): Promise<ChatInfo> {
  const chat = requireChat(sessionId)
  const current = chat.session.model
  const targetId = modelId ?? current?.id
  if (!targetId) throw new HomeError('modelId 必填', 400, 'invalid_request')
  const model = chat.session.modelRuntime.getModel(provider, targetId)
  if (!model) {
    throw new HomeError(`该 pi home 里没有这个模型：${provider}/${targetId}`, 404, 'model_not_found')
  }
  await chat.session.setModel(model)
  if (thinkingLevel) chat.session.setThinkingLevel(thinkingLevel as ThinkingLevel)
  chat.model = `${model.provider}/${model.id}`
  chat.thinkingLevel = chat.session.thinkingLevel ?? chat.thinkingLevel
  chat.updatedAt = Date.now()
  syncEntity(chat)
  return publicInfo(chat)
}

export function answerUiRequest(sessionId: string, requestId: string, value: unknown): void {
  const chat = requireChat(sessionId)
  const pending = chat.uiPending.get(requestId)
  if (!pending) throw new HomeError(`没有这个待回答的请求：${requestId}`, 404, 'ui_request_not_found')
  pending.resolve(value)
}

export async function closeChat(sessionId: string): Promise<void> {
  const chat = chats.get(sessionId)
  if (!chat) return
  await disposeChat(chat)
}

export async function disposeAllChats(): Promise<void> {
  await Promise.all([...chats.values()].map((chat) => disposeChat(chat)))
}

async function disposeChat(chat: ChatRecord): Promise<void> {
  chats.delete(chat.sessionId)
  chat.stopController.abort()
  for (const pending of chat.uiPending.values()) {
    clearTimeout(pending.timer)
    pending.resolve(pending.kind === 'confirm' ? false : undefined)
  }
  chat.uiPending.clear()
  if (chat.flushTimer) clearTimeout(chat.flushTimer)
  if (chat.telemetryTimer) clearTimeout(chat.telemetryTimer)
  chat.unsubscribe()
  for (const subscriber of chat.subscribers) {
    try {
      subscriber.end()
    } catch {
      /* 已断开 */
    }
  }
  chat.subscribers.clear()
  await disposeSession(chat.session, chat.home)
  detachRuntime(chat.sessionId, chat.instanceId)
}

function requireChat(sessionId: string): ChatRecord {
  const chat = chats.get(sessionId)
  if (!chat) throw new HomeError(`没有这个对话：${sessionId}`, 404, 'chat_not_found')
  return chat
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

export function attachChatStream(
  sessionId: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options?: { omitTranscript?: boolean },
): void {
  const chat = requireChat(sessionId)
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    // 反代上不要缓冲，否则流式变成一次性输出。
    'X-Accel-Buffering': 'no',
  })
  const send = (frame: Record<string, unknown>) => {
    res.write(`data: ${JSON.stringify(frame)}\n\n`)
  }
  // 首帧回放已落盘内容（客户端已从轨迹页加载完历史并带 omitTranscript=1 时跳过，避免重复传输大文件），
  // 第二帧补当前状态（含流式中的半截文本与思考），然后把仍然挂着的扩展 UI 请求重发一遍。
  if (!options?.omitTranscript) {
    send({ type: 'transcript', jsonl: chat.transcript })
  }
  send({ type: 'state', ...publicInfo(chat) })
  for (const pending of chat.uiPending.values()) send(pending.frame)
  chat.subscribers.add(res)

  const ping = setInterval(() => {
    try {
      // 用数据帧而不是 SSE 注释：EventSource 看不到注释，半开连接就检测不到。
      send({ type: 'heartbeat', at: Date.now() })
    } catch {
      /* 忽略 */
    }
  }, 15_000)
  ping.unref?.()

  const cleanup = () => {
    clearInterval(ping)
    chat.subscribers.delete(res)
  }
  req.on('close', cleanup)
  res.on('close', cleanup)
}

// ---------------------------------------------------------------------------
// 空闲回收
// ---------------------------------------------------------------------------

let reaper: NodeJS.Timeout | null = null

function ensureReaper(): void {
  if (reaper) return
  reaper = setInterval(() => {
    const now = Date.now()
    for (const chat of [...chats.values()]) {
      if (now - chat.lastActivity < IDLE_MS) continue
      if (chat.session.isStreaming) continue
      void disposeChat(chat)
    }
  }, 60_000)
  reaper.unref?.()
}
