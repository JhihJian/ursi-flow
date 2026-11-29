import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  createApiClient,
  ApiError,
  type ChatInfo,
  type ChatModelOption,
  type ChatOptions,
} from '../config/api/client'
import { summarizeToolArgs } from './tool-summary'

/**
 * 对话运行时的共享状态：哪条会话正在被装配、它的流式片段、模型与草稿。
 *
 * 数据来自服务端的对话运行时：这里不加载 SDK、不读写配置、不碰会话文件。
 * home、当前会话与新对话的目录由组合根注入（PiProvider 与 PiNav），本模块只跟随。
 *
 * 没有单独的「新建空对话」动作：发出第一条消息时才建会话，建完立刻接上事件流，
 * 因此不会留下没有消息的会话文件。页面只有一个输入框，发消息只走 submit 一处。
 */

export interface Notice {
  kind: 'info' | 'error'
  message: string
}

export interface UiRequest {
  requestId: string
  kind: 'confirm' | 'select' | 'input'
  title: string
  message?: string
  options?: string[]
  placeholder?: string
  timeoutMs: number
  expiresAt: number
}

export interface ChatDraft {
  /** 具体模型 `provider/modelId`；空串表示用该 home 的默认模型。 */
  model: string
  thinkingLevel: string
}

export interface RunningTool {
  id: string
  name: string
  /** 参数摘要（首个类路径/命令参数），来自服务端事件。 */
  detail: string | null
  /** 服务端收到工具开始事件的时刻（epoch 毫秒）：计时、重连、排序都以它为准。 */
  startedAt: number
}

export interface RetryInfo {
  attempt: number
  maxAttempts: number
  message: string
}

export interface ChatControllerOptions {
  /** 接口前缀，由宿主注入；独立入口与合并后的工作区都传空串（同源）。 */
  managerApiBaseUrl?: string
  /** 当前 pi home，由组合根注入。 */
  home: string
  /** 会话页指向的会话 id；空会话页时为 null。由 PiNav 注入。 */
  sessionId: string | null
  /** 新对话的工作目录，由 PiNav 注入；为 null 时发送禁用。 */
  cwd: string | null
  /** 新对话建好后通知宿主：页面原地填上它的 id。 */
  onChatCreated: (chat: ChatInfo) => void
  /**
   * 组合根注入的实体查询（集合流投影）；惰性分叉据此判断会话是否被别的进程占用。
   * chat 模块不直接读 sessions 的控制器，跨模块只走组合根。
   */
  rowOf?: (sessionId: string) => { capabilities: { occupied: boolean } } | null
  /**
   * 组合根注入：这条会话是否已经在轨迹页加载完完整历史。
   * 为真时连接 `/events?omitTranscript=1` 跳过首帧全量文本回放，只收增量 `transcript_append`。
   */
  hasLoadedTrajectory?: (sessionId: string) => boolean
  /** 需要用户看见的提示（宿主可接管）。 */
  onNotice?: (notice: Notice) => void
}

export interface SubmitResult {
  ok: boolean
  message?: string
}

export interface ChatController {
  api: ReturnType<typeof createApiClient>
  home: string
  options: ChatOptions | null
  optionsError: string | null
  refreshOptions: () => Promise<void>

  /** 对话页当前这条会话的运行时事实；空对话页或还没装配时为 null。 */
  active: ChatInfo | null
  /**
   * 惰性分叉：进入时被别的进程占用的会话。此时不装配运行时，页面只读展示
   * 文件轨迹；发出首条消息才装配（服务端届时分叉），分叉出的新会话接管页面。
   */
  pendingResume: { sessionId: string } | null

  transcript: string
  /** 首帧跳过全量回放时，后续每轮新增的 `transcript_append` 增量行累积在这里。 */
  appendedTranscript: string
  partial: string
  thinking: string
  /** 流式工具调用参数增量文本，用于估算输出 token 与速率。 */
  toolCallText: string
  /** 当前流式助手消息标识，供 TPS 速率表跨重连/切会话对齐起点。 */
  streamMessageKey: string | null
  streaming: boolean
  pending: number
  runningTools: RunningTool[]
  retry: RetryInfo | null
  compacting: boolean
  connectionLost: boolean
  error: string | null
  /** 关掉错误条；文本已经在输入框里，用户看一眼就够了。 */
  clearError: () => void
  notice: Notice | null
  clearNotice: () => void
  uiRequests: UiRequest[]
  /**
   * 「本次运行」面板的重取信号：transcript、state、agent_settled 帧到达时递增
   * （300ms 节流）。事实面板据此重拉 /facts，不自己开事件流。
   */
  factsTick: number

  /** 模型与思考级别的草稿。cwd 由 PiNav 持有，不在这里。 */
  draft: ChatDraft
  setDraft: (patch: Partial<ChatDraft>) => void
  /** 新对话当前会用的模型；draft 没选时取该 home 的默认值。 */
  draftModel: ChatModelOption | null
  /** 新对话当前会用的思考档位（总会落到一个该模型支持的档位）。 */
  draftThinkingLevel: string
  /** 当前对话的模型信息；会话里的模型不在候选范围时也能显示。 */
  activeModel: ChatModelOption | null
  sending: boolean

  submit: (text: string, mode?: 'steer' | 'followUp') => Promise<SubmitResult>
  /** 在会话页发消息前先装配运行时；home 由服务端按实体归属取，只传 sessionId。 */
  /**
   * 续接：装配这条会话的运行时。原会话被别的进程开着时服务端会分叉一条，用 notice 告知。
   * 原目录不存在时抛 `cwd_missing`（`details.cwd` 是原路径），带上用户重选的 `cwd` 再调一次即可。
   * 被占用而进入的对话页把装配推迟到发首条消息（惰性分叉，见 `pendingResume`），也走这里。
   */
  resume: (sessionId: string, cwd?: string) => Promise<ChatInfo | null>
  abort: () => Promise<string>
  switchModel: (provider: string, modelId: string, thinkingLevel?: string) => Promise<void>
  setThinkingLevel: (level: string) => Promise<void>
  answer: (requestId: string, value: unknown) => Promise<void>
  /** 释放某条会话的运行时，保留文件；页面不变，会话退回只读。 */
  evict: (sessionId: string) => Promise<void>
}

const EMPTY_DRAFT: ChatDraft = { model: '', thinkingLevel: '' }

/** 模型不支持思考时唯一可用的档位。 */
const NO_THINKING = 'off'

/** 运行事实的重取窗口：流式期间帧很密，事实不需要跟着每一帧刷新。 */
const FACTS_THROTTLE_MS = 300
/** state 帧的工具清单并入本地 runningTools 的窗口：比它新的本地开始时刻不覆盖。 */
const TOOL_MERGE_CLOCK_SKEW_MS = 3_000

/** 服务端工具快照帧转本地形状；字段缺失按缺省处理，不让脏帧把页面顶崩。 */
function toRunningTool(raw: unknown): RunningTool {
  const frame = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  return {
    id: String(frame.id ?? frame.name ?? 'tool'),
    name: String(frame.name ?? 'tool'),
    detail: typeof frame.detail === 'string' ? frame.detail : null,
    startedAt: typeof frame.startedAt === 'number' && frame.startedAt > 0 ? frame.startedAt : Date.now(),
  }
}


const ChatContext = createContext<ChatController | null>(null)

export function ChatProvider({
  options,
  children,
}: {
  options: ChatControllerOptions
  children: ReactNode
}) {
  const api = useMemo(
    () => createApiClient(options.managerApiBaseUrl ?? ''),
    [options.managerApiBaseUrl],
  )
  const home = options.home
  const [chatOptions, setChatOptions] = useState<ChatOptions | null>(null)
  const [optionsError, setOptionsError] = useState<string | null>(null)

  // 只存当前这一条：别的会话的运行时事实在 SessionsLayer 的实体里，这里不重复一份。
  const [activeChat, setActiveChat] = useState<ChatInfo | null>(null)
  /** 惰性分叉的会话：进入时被占用，装配推迟到发首条消息。 */
  const [pendingResume, setPendingResume] = useState<{ sessionId: string } | null>(null)

  const [transcript, setTranscript] = useState('')
  const [appendedTranscript, setAppendedTranscript] = useState('')
  const [partial, setPartial] = useState('')
  const [thinking, setThinking] = useState('')
  const [toolCallText, setToolCallText] = useState('')
  const [streamMessageKey, setStreamMessageKey] = useState<string | null>(null)
  const streamSeqRef = useRef(0)
  const [streaming, setStreaming] = useState(false)
  const [pending, setPending] = useState(0)
  const [runningTools, setRunningTools] = useState<RunningTool[]>([])
  const [retry, setRetry] = useState<RetryInfo | null>(null)
  const [compacting, setCompacting] = useState(false)
  const [connectionLost, setConnectionLost] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [uiRequests, setUiRequests] = useState<UiRequest[]>([])
  const [factsTick, setFactsTick] = useState(0)

  const [draft, setDraftState] = useState<ChatDraft>(EMPTY_DRAFT)
  const [sending, setSending] = useState(false)
  const [streamEpoch, setStreamEpoch] = useState(0)

  // 事件流是否已经握上手：首条消息要等它，否则 session_start 的扩展对话框
  // 可能在没有人订阅的时候发出。
  const streamReadyRef = useRef<Set<string>>(new Set())

  const notify = useCallback(
    (next: Notice) => {
      if (options.onNotice) options.onNotice(next)
      else setNotice(next)
    },
    [options.onNotice],
  )

  // 当前会话：对话页指向的会话已装配才有；空对话页时为 null。
  // 路由键是 sessionId，装配的响应就带它，建完立刻就能对上。
  const active = activeChat?.sessionId === options.sessionId ? activeChat : null
  const activeId = active?.sessionId ?? null
  const activeModel = useMemo(
    () => (active ? modelOptionFor(chatOptions, active.model) : null),
    [active, chatOptions],
  )

  const patchChat = useCallback((sessionId: string, patch: Partial<ChatInfo>) => {
    setActiveChat((current) => (current?.sessionId === sessionId ? { ...current, ...patch } : current))
  }, [])

  // 轮询是异步的：刚建好的对话可能在某个早已发出的列表请求里还没有，
  // 因此合并时保留会话页那一条，不让它被旧响应冲掉。

  // ---- home 与可选项 -------------------------------------------------------

  const refreshOptions = useCallback(async () => {
    if (!home) {
      setChatOptions(null)
      return
    }
    try {
      const next = await api.getChatOptions(home)
      setChatOptions(next)
      setOptionsError(null)
      setDraftState((current) => {
        const model = pickModel(next, current.model)
        return {
          ...current,
          model,
          thinkingLevel: pickThinking(next, model, current.thinkingLevel),
        }
      })
    } catch (failure) {
      setOptionsError(errorText(failure))
      setChatOptions(null)
    }
  }, [api, home])

  useEffect(() => {
    void refreshOptions()
  }, [refreshOptions])

  // 换 home：别的 home 下的运行时与这里无关，整份清掉；PiNav 同时会离开对话页。
  const lastHome = useRef(home)
  useEffect(() => {
    if (lastHome.current === home) return
    lastHome.current = home
    setActiveChat(null)
    setDraftState(EMPTY_DRAFT)
  }, [home])

  const setDraft = useCallback((patch: Partial<ChatDraft>) => {
    setDraftState((current) => ({ ...current, ...patch }))
  }, [])

  // 离开或切换会话页：流式片段属于上一条，整份清掉；惰性分叉的标记同样只属于上一条。
  const lastSession = useRef(options.sessionId)
  useEffect(() => {
    if (lastSession.current === options.sessionId) return
    lastSession.current = options.sessionId
    setPendingResume(null)
    setTranscript('')
    setAppendedTranscript('')
    setPartial('')
    setThinking('')
    setToolCallText('')
    setStreamMessageKey(null)
    setStreaming(false)
    setPending(0)
    setRunningTools([])
    setUiRequests([])
    setError(null)
    setRetry(null)
    setCompacting(false)
    setConnectionLost(false)
  }, [options.sessionId])

  // ---- 事件流 -------------------------------------------------------------

  const hasLoadedTrajectoryRef = useRef(options.hasLoadedTrajectory)
  hasLoadedTrajectoryRef.current = options.hasLoadedTrajectory

  useEffect(() => {
    if (!activeId) return
    let alive = true
    setPartial('')
    setThinking('')
    setToolCallText('')
    setStreamMessageKey(null)
    setStreaming(false)
    setRetry(null)
    setCompacting(false)
    let goneCheck: number | undefined
    // 运行事实面板的重取节流：一帧里可能连来几个 transcript/state，本进程不为每一帧
    // 都打一次 /facts。窗口内只补一次尾触发，切走会话时清掉。
    let factsAt = 0
    let factsTimer: number | undefined
    const bumpFacts = () => {
      const wait = FACTS_THROTTLE_MS - (Date.now() - factsAt)
      if (wait <= 0) {
        factsAt = Date.now()
        setFactsTick((current) => current + 1)
        return
      }
      if (factsTimer !== undefined) return
      factsTimer = window.setTimeout(() => {
        factsTimer = undefined
        factsAt = Date.now()
        setFactsTick((current) => current + 1)
      }, wait)
    }
    const omitTranscript = hasLoadedTrajectoryRef.current?.(activeId) === true
    const source = new EventSource(api.chatStreamUrl(activeId, { omitTranscript }))

    source.onmessage = (event) => {
      if (!alive) return
      streamReadyRef.current.add(activeId)
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(event.data) as Record<string, unknown>
      } catch {
        return
      }
      setConnectionLost(false)
      switch (frame.type) {
        case 'transcript':
          // 全量帧无条件重置本地文本：连接首帧与压缩等非追加变化都走它，
          // 重连后靠它纠正，不会把重放的整段追加到旧文本上。
          setTranscript(typeof frame.jsonl === 'string' ? frame.jsonl : '')
          setAppendedTranscript('')
          bumpFacts()
          break
        case 'transcript_append': {
          // 追加型变化只带新增的行；首帧跳过了全量回放时只累积进 appendedTranscript，漏帧由下一条全量帧兜住。
          const chunk = typeof frame.jsonl === 'string' ? frame.jsonl : ''
          if (!omitTranscript) {
            setTranscript((current) => current + chunk)
          }
          setAppendedTranscript((current) => current + chunk)
          bumpFacts()
          break
        }
        case 'state': {
          bumpFacts()
          setStreaming(frame.isStreaming === true)
          setPartial(typeof frame.partial === 'string' ? frame.partial : '')
          setThinking(typeof frame.partialThinking === 'string' ? frame.partialThinking : '')
          setToolCallText('')
          setStreamMessageKey(
            typeof frame.streamMessageKey === 'string'
              ? frame.streamMessageKey
              : frame.isStreaming === true
                ? `${activeId}:state`
                : null,
          )
          setPending(typeof frame.pendingCount === 'number' ? frame.pendingCount : 0)
          // 状态帧就是服务端的权威快照：模型、思考级别、会话文件都以它为准。
          patchChat(activeId, {
            state: (frame.state as ChatInfo['state']) ?? 'idle',
            model: typeof frame.model === 'string' ? frame.model : null,
            thinkingLevel: typeof frame.thinkingLevel === 'string' ? frame.thinkingLevel : null,
            sessionFile: typeof frame.sessionFile === 'string' ? frame.sessionFile : null,
            name: typeof frame.name === 'string' ? frame.name : null,
            error: typeof frame.error === 'string' ? frame.error : null,
          })
          // state 帧也带正在跑的工具（含开始时刻）：断线重连、刷新页面后由它还原计时。
          const snapshot = Array.isArray(frame.tools) ? (frame.tools as unknown[]).map(toRunningTool) : null
          if (snapshot) {
            setRunningTools((current) => {
              const known = new Set(snapshot.map((tool) => tool.id))
              const merged = current.filter(
                (tool) => known.has(tool.id) || Date.now() - tool.startedAt < TOOL_MERGE_CLOCK_SKEW_MS,
              )
              for (const incoming of snapshot) {
                const local = merged.find((tool) => tool.id === incoming.id)
                if (!local) {
                  merged.push(incoming)
                  continue
                }
                // 本地直接事件更准（开始时刻就刚发生）；快照只有明显更新（重连后）才接受。
                if (incoming.startedAt > local.startedAt + TOOL_MERGE_CLOCK_SKEW_MS) {
                  merged.splice(merged.indexOf(local), 1, incoming)
                }
              }
              return merged
            })
          } else if (!frame.isStreaming) {
            // 没带工具清单的 state 帧（实体回退等）在不在流式时清空：工具结束的 end 帧丢了就靠它纠偏。
            setRunningTools([])
          }
          break
        }
        case 'delta':
          setPartial((current) => current + (typeof frame.text === 'string' ? frame.text : ''))
          break
        case 'thinking_delta':
          setThinking((current) => current + (typeof frame.text === 'string' ? frame.text : ''))
          break
        case 'message_update': {
          const assistant = frame.assistant as { type?: string; delta?: unknown } | undefined
          if (assistant?.type === 'toolcall_delta' && typeof assistant.delta === 'string') {
            setToolCallText((current) => current + assistant.delta)
          }
          break
        }
        case 'message_start':
          if (frame.role === 'assistant') {
            setPartial('')
            setThinking('')
            setToolCallText('')
            setStreamMessageKey(
              typeof frame.streamMessageKey === 'string'
                ? frame.streamMessageKey
                : `${activeId}:local-${++streamSeqRef.current}`,
            )
          }
          break
        case 'message_end':
          setPartial('')
          setThinking('')
          setToolCallText('')
          setStreamMessageKey(null)
          break
        case 'agent_start':
          setStreaming(true)
          setError(null)
          setRetry(null)
          patchChat(activeId, { state: 'running', error: null })
          break
        case 'agent_settled':
          bumpFacts()
          setStreaming(false)
          setPartial('')
          setThinking('')
          setToolCallText('')
          setStreamMessageKey(null)
          setPending(0)
          setRunningTools([])
          setRetry(null)
          setCompacting(false)
          patchChat(activeId, { state: 'idle' })
          break
        case 'queue_update': {
          const steering = Array.isArray(frame.steering) ? frame.steering.length : 0
          const followUp = Array.isArray(frame.followUp) ? frame.followUp.length : 0
          setPending(steering + followUp)
          break
        }
        case 'tool_execution_start': {
          const id = String(frame.toolCallId ?? '')
          const name = String(frame.toolName ?? 'tool')
          const detail = summarizeToolArgs(frame.args)
          const startedAt = typeof frame.at === 'number' && frame.at > 0 ? frame.at : Date.now()
          setRunningTools((current) => {
            const next = current.filter((tool) => tool.id !== id)
            return [...next, { id, name, detail, startedAt }]
          })
          break
        }
        case 'tool_execution_end': {
          const id = String(frame.toolCallId ?? '')
          const name = String(frame.toolName ?? '')
          setRunningTools((current) => {
            // 事件可能缺 toolCallId：先按 id 删，删不到再按名字删（同名并行删最早开始的）。
            const byId = current.filter((tool) => tool.id !== id)
            if (byId.length !== current.length) return byId
            const victim = current
              .filter((tool) => tool.name === name)
              .sort((a, b) => a.startedAt - b.startedAt)[0]
            return victim ? current.filter((tool) => tool !== victim) : current
          })
          break
        }
        case 'extension_ui_request': {
          const timeoutMs = typeof frame.timeoutMs === 'number' ? frame.timeoutMs : 120_000
          const request: UiRequest = {
            requestId: String(frame.requestId ?? ''),
            kind: (frame.kind as UiRequest['kind']) ?? 'confirm',
            title: String(frame.title ?? ''),
            message: typeof frame.message === 'string' ? frame.message : undefined,
            options: Array.isArray(frame.options) ? (frame.options as string[]) : undefined,
            placeholder: typeof frame.placeholder === 'string' ? frame.placeholder : undefined,
            timeoutMs,
            expiresAt: Date.now() + timeoutMs,
          }
          setUiRequests((current) =>
            current.some((item) => item.requestId === request.requestId)
              ? current
              : [...current, request],
          )
          break
        }
        case 'extension_ui_closed': {
          const requestId = String(frame.requestId ?? '')
          setUiRequests((current) => current.filter((item) => item.requestId !== requestId))
          break
        }
        case 'thinking_level_changed':
          if (typeof frame.level === 'string') patchChat(activeId, { thinkingLevel: frame.level })
          break
        case 'session_info_changed':
          patchChat(activeId, { name: typeof frame.name === 'string' ? frame.name : null })
          break
        case 'auto_retry_start':
          setRetry({
            attempt: typeof frame.attempt === 'number' ? frame.attempt : 1,
            maxAttempts: typeof frame.maxAttempts === 'number' ? frame.maxAttempts : 1,
            message: typeof frame.errorMessage === 'string' ? frame.errorMessage : '请求失败，正在重试',
          })
          break
        case 'auto_retry_end':
          setRetry(null)
          break
        case 'compaction_start':
          setCompacting(true)
          break
        case 'compaction_end':
          setCompacting(false)
          break
        case 'notify':
          notify({ kind: 'info', message: String(frame.message ?? '') })
          break
        case 'error': {
          const message = String(frame.message ?? '对话出错')
          setError(message)
          patchChat(activeId, { state: 'error', error: message })
          break
        }
        default:
          break
      }
    }
    source.onerror = () => {
      // 非 200 响应（如服务重启后的 409 session_not_local 或短暂 500/502）会让浏览器直接把
      // EventSource 置为 CLOSED 且不再重连。这里定时调幂等的 resumeChat 确认/重装运行时，并重建连接。
      if (!alive) return
      setConnectionLost(true)
      if (goneCheck !== undefined) return
      const attemptRecover = () => {
        goneCheck = window.setTimeout(() => {
          goneCheck = undefined
          if (!alive) return
          void api
            .resumeChat(activeId)
            .then(({ chat }) => {
              if (!alive) return
              setActiveChat(chat)
              setStreamEpoch((current) => current + 1)
            })
            .catch((failure: unknown) => {
              if (!alive) return
              if (failure instanceof Error && (failure as ApiError).status === 404) {
                setActiveChat(null)
                setConnectionLost(false)
                notify({ kind: 'error', message: '这条对话已在服务端结束' })
                return
              }
              attemptRecover()
            })
        }, 1_500)
      }
      attemptRecover()
    }
    return () => {
      alive = false
      streamReadyRef.current.delete(activeId)
      if (goneCheck !== undefined) clearTimeout(goneCheck)
      if (factsTimer !== undefined) clearTimeout(factsTimer)
      source.close()
    }
  }, [activeId, streamEpoch, api, notify, patchChat])

  // 扩展 UI 请求的客户端过期：服务端到点也会关，但界面不必等它。
  useEffect(() => {
    if (uiRequests.length === 0) return
    const timer = setInterval(() => {
      const now = Date.now()
      setUiRequests((current) => current.filter((request) => request.expiresAt > now))
    }, 1_000)
    return () => clearInterval(timer)
  }, [uiRequests.length])

  // ---- 建立对话与收发 -----------------------------------------------------

  /** 上次续接因原目录缺失而失败的会话：下次发消息带上侧栏新选的目录。 */
  const cwdRetry = useRef<string | null>(null)
  const resume = useCallback(
    async (sessionId: string, cwd?: string): Promise<ChatInfo | null> => {
      try {
        const { chat, forked } = await api.resumeChat(sessionId, cwd)
        setActiveChat(chat)
        setError(null)
        if (forked) {
          notify({
            kind: 'info',
            message: '这条会话正被别的进程开着，已在它的分叉上续接；原文件不动。',
          })
        }
        if (chat.fallbackMessage) notify({ kind: 'info', message: chat.fallbackMessage })
        return chat
      } catch (failure) {
        if (failure instanceof ApiError && failure.code === 'cwd_missing') {
          // 原目录没了：说清楚是哪个，让用户在侧栏点一个新目录再发一次。
          const original = String(failure.details.cwd ?? '未知')
          setError(`这条会话的工作目录已不存在：${original}。在左侧点一个目录后再发一次。`)
          return null
        }
        notify({ kind: 'error', message: errorText(failure) })
        return null
      }
    },
    [api, notify],
  )

  // 进入对话页指着一条已有会话：立刻装配，不等用户发第一条消息；装配好 active 就有了，
  // 会话流随之接上。被别的进程占用的会话除外：装配即分叉落盘，所以推迟到发首条消息
  // （惰性分叉），页面先只读展示文件轨迹。失败（目录缺失、不能续接）就留给红条与
  // 用户下一次发送，不反复自动重试。
  const autoResumed = useRef<string | null>(null)
  const { rowOf } = options
  useEffect(() => {
    const id = options.sessionId
    if (!id || !home || active?.sessionId === id) return
    const occupied = rowOf?.(id)?.capabilities.occupied ?? false
    if (occupied && autoResumed.current !== id) {
      // 占用中：先不装配，等用户发首条消息。
      setPendingResume((current) => (current?.sessionId === id ? current : { sessionId: id }))
      return
    }
    setPendingResume((current) => (current === null ? current : null))
    if (autoResumed.current === id) return
    autoResumed.current = id
    void resume(id).then((chat) => {
      // 分叉后接上的是新会话，页面要跟着换到它。
      if (chat && chat.sessionId !== id) options.onChatCreated(chat)
    })
  }, [options.sessionId, options.onChatCreated, home, active, resume, rowOf])

  const submit = useCallback(
    async (text: string, mode?: 'steer' | 'followUp'): Promise<SubmitResult> => {
      const content = text.trim()
      if (!content) return { ok: false }
      setError(null)
      setSending(true)
      try {
        let target: ChatInfo | null = active
        if (!target) {
          if (options.sessionId) {
            // 对话页指向一条还没装配的会话：续聊就是在它上面装配，不新建。
            // 平时不传目录（会话落回它自己的）；只有上次因目录缺失失败、用户在侧栏重选之后才带上。
            // 被占用而推迟装配的会话在这里才真正装配：占用中会分叉，分叉出的新会话接管页面。
            const picked = cwdRetry.current === options.sessionId ? options.cwd?.trim() : undefined
            target = await resume(options.sessionId, picked || undefined)
            if (!target) {
              cwdRetry.current = options.sessionId
              return { ok: false, message: error ?? '装配运行时失败' }
            }
            cwdRetry.current = null
            setPendingResume(null)
            if (target.sessionId !== options.sessionId) {
              // 分叉接上的是新会话：页面跟着换过去（与轨迹页「续接」同一处理）。
              options.onChatCreated(target)
            }
            // 首次装配刚完成，事件流可能还没接上：等握手再发，session_start 的确认框需要订阅者。
            await waitForStream(streamReadyRef, target.sessionId)
          } else {
            if (!home) return { ok: false, message: '先选择一份 pi home' }
            const cwd = options.cwd?.trim()
            if (!cwd) return { ok: false, message: '先在左侧点选一个目录' }
            const model = pickModel(chatOptions, draft.model)
            const thinkingLevel = pickThinking(chatOptions, model, draft.thinkingLevel)
            target = await api.createChat({
              home,
              cwd,
              ...(model ? { model } : {}),
              ...(thinkingLevel ? { thinkingLevel } : {}),
            })
            setActiveChat(target as ChatInfo)
            setTranscript('')
            setAppendedTranscript('')
            if (target.fallbackMessage) notify({ kind: 'info', message: target.fallbackMessage })
            // 页面原地填上 id，事件流随之接上；首条消息等它握上手再发，
            // session_start 的确认框需要订阅者。
            options.onChatCreated(target)
            await waitForStream(streamReadyRef, target.sessionId)
          }
        }
        const streamingNow = target.isStreaming || target.state === 'running'
        await api.promptChat(
          target.sessionId,
          content,
          streamingNow ? (mode ?? 'followUp') : mode,
        )
        return { ok: true }
      } catch (failure) {
        const message = errorText(failure)
        setError(message)
        return { ok: false, message }
      } finally {
        setSending(false)
      }
    },
    [active, api, chatOptions, draft, home, notify, options, resume],
  )

  const abort = useCallback(async (): Promise<string> => {
    if (!activeId) return ''
    try {
      const cleared = await api.abortChat(activeId)
      setStreaming(false)
      setPending(0)
      setPartial('')
      setThinking('')
      setToolCallText('')
      setStreamMessageKey(null)
      setRunningTools([])
      setRetry(null)
      setCompacting(false)
      patchChat(activeId, { state: 'idle' })
      return [...cleared.steering, ...cleared.followUp].join('\n')
    } catch (failure) {
      setError(errorText(failure))
      return ''
    }
  }, [activeId, api, patchChat])

  const switchModel = useCallback(
    async (provider: string, modelId: string, thinkingLevel?: string) => {
      if (!activeId) return
      try {
        const next = await api.setChatModel(activeId, provider, modelId, thinkingLevel)
        patchChat(next.sessionId, next)
        // 切模型不产生事件帧：事实面板的重取信号只能由这里补一下。
        setFactsTick((current) => current + 1)
      } catch (failure) {
        setError(errorText(failure))
      }
    },
    [activeId, api, patchChat],
  )

  const setThinkingLevel = useCallback(
    async (level: string) => {
      if (!active || !level) return
      const [provider, modelId] = splitRef(active.model ?? '')
      if (!provider || !modelId) return
      await switchModel(provider, modelId, level)
    },
    [active, switchModel],
  )

  const answer = useCallback(
    async (requestId: string, value: unknown) => {
      if (!activeId) return
      setUiRequests((current) => current.filter((item) => item.requestId !== requestId))
      try {
        await api.answerChat(activeId, requestId, value)
      } catch (failure) {
        setError(errorText(failure))
      }
    },
    [activeId, api],
  )

  /** 释放运行时，文件不动。会话页正指着它时才清流式片段；释放别的会话不动页面。 */
  const evict = useCallback(
    async (sessionId: string) => {
      try {
        await api.closeChat(sessionId)
      } catch (failure) {
        notify({ kind: 'error', message: `释放运行时失败：${errorText(failure)}` })
        return
      }
      if (sessionId !== activeId) return
      setActiveChat(null)
      setStreaming(false)
      setPartial('')
      setThinking('')
      setToolCallText('')
      setStreamMessageKey(null)
      setRunningTools([])
      setPending(0)
      setUiRequests([])
      // 释放后事实改由会话文件重放给出（source 从 runtime 变 file），事件流已断，这里补一次重取。
      setFactsTick((current) => current + 1)
    },
    [activeId, api, notify],
  )

  // ---- 新对话的模型与思考级别 ---------------------------------------------

  const draftModel = useMemo(
    () => pickModelOption(chatOptions, pickModel(chatOptions, draft.model)),
    [chatOptions, draft.model],
  )
  const draftThinkingLevel = useMemo(
    () => pickThinking(chatOptions, draftModel ? refOf(draftModel) : '', draft.thinkingLevel),
    [chatOptions, draftModel, draft.thinkingLevel],
  )

  const controller: ChatController = {
    api,
    home,
    options: chatOptions,
    optionsError,
    refreshOptions,
    active,
    pendingResume,
    transcript,
    appendedTranscript,
    partial,
    thinking,
    toolCallText,
    streamMessageKey,
    streaming,
    pending,
    runningTools,
    retry,
    compacting,
    connectionLost,
    error,
    clearError: () => setError(null),
    notice,
    clearNotice: () => setNotice(null),
    uiRequests,
    factsTick,
    draft: { ...draft, thinkingLevel: draftThinkingLevel },
    setDraft,
    draftModel,
    draftThinkingLevel,
    activeModel,
    sending,
    submit,
    resume,
    abort,
    switchModel,
    setThinkingLevel,
    answer,
    evict,
  }

  return <ChatContext.Provider value={controller}>{children}</ChatContext.Provider>
}

export function useChatController(): ChatController {
  const value = useContext(ChatContext)
  if (!value) throw new Error('useChatController 必须在 ChatProvider 内使用')
  return value
}

export function errorText(error: unknown): string {
  if (error instanceof Error) {
    const apiError = error as ApiError
    return apiError.message
  }
  return String(error)
}

// ---------------------------------------------------------------------------
// 模型与思考档位的取值规则
// ---------------------------------------------------------------------------

/** 只按第一个斜杠拆：modelId 本身可以含斜杠（`gab-chat/GLM-5.3`）。 */
export function splitRef(ref: string): [string, string] {
  const slash = ref.indexOf('/')
  return slash <= 0 ? ['', ''] : [ref.slice(0, slash), ref.slice(slash + 1)]
}

function refOf(model: ChatModelOption): string {
  return `${model.provider}/${model.id}`
}

function pickModelOption(options: ChatOptions | null, ref: string): ChatModelOption | null {
  if (!options || !ref) return null
  return options.models.find((model) => refOf(model) === ref) ?? null
}

/**
 * 挑一个仍然有效的模型：草稿里的模型不在候选范围（目录刷新、enabledModels
 * 改动、换 home）时回落到该 home 的默认模型。
 */
function pickModel(options: ChatOptions | null, current: string): string {
  if (!options) return current
  if (current && options.models.some((model) => refOf(model) === current)) return current
  return options.defaultModel ?? (options.models[0] ? refOf(options.models[0]) : '')
}

/**
 * 思考档位：当前值仍受该模型支持就保留，否则用「该模型默认」（`:level` 钉住 >
 * 全局默认 > 该模型支持的最低档）。
 */
function pickThinking(options: ChatOptions | null, modelRef: string, current: string): string {
  const model = pickModelOption(options, modelRef)
  if (!model) return current
  const levels = model.thinkingLevels.length > 0 ? model.thinkingLevels : [NO_THINKING]
  if (current && levels.includes(current)) return current
  const pin = options?.thinkingLevelPins[modelRef]
  if (pin && levels.includes(pin)) return pin
  if (options?.defaultThinkingLevel && levels.includes(options.defaultThinkingLevel)) {
    return options.defaultThinkingLevel
  }
  return levels.includes(NO_THINKING) ? NO_THINKING : levels[0]
}

/** 会话里的模型可能不在当前候选范围（续聊、范围收窄）：按会话值造一个只读项。 */
function modelOptionFor(options: ChatOptions | null, ref: string | null): ChatModelOption | null {
  if (!ref) return null
  const known = pickModelOption(options, ref)
  if (known) return known
  const [provider, id] = splitRef(ref)
  if (!provider || !id) return null
  return {
    provider,
    providerName: provider,
    id,
    name: id,
    reasoning: false,
    images: false,
    thinkingLevels: [],
    thinkingLevelMap: null,
  }
}

/** 等事件流握上手（首帧到达）；超时也继续，不把发送卡死。 */
async function waitForStream(
  ref: { current: Set<string> },
  sessionId: string,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (ref.current.has(sessionId)) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

