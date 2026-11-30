/**
 * 活跃 Agent 会话卡片的跨 Agent 统一契约。
 *
 * 无论是 pi、agy 还是未来的其它 Agent 运行时，接入观察台时都映射为这一套只读卡片模型。
 * 目录字段使用 @ursi/location 的位置契约 URI（如 file:///abs/path）。
 */

export type AgentType = 'pi' | 'agy' | (string & {})

export type AgentCarrier = 'web' | 'cli' | 'task' | 'subagent'

export type OutputSubstate = 'thinking' | 'talking' | 'tool_calling'
export type WaitSubstate = 'wait_tool' | 'wait_user' | 'wait_llm'

export type AgentSessionPhase =
  | {
      category: 'output'
      substate: OutputSubstate
      since: number
      toolName?: string | null
      metrics: {
        /** 当前回合/上下文的输入 Token 数 */
        inputTokens: number
        /** 实时输出速率（tokens/s）；冷启动尚未稳定时为 null */
        outputTps: number | null
        /** 当前正在流式输出的估算 Token 数 */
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

export interface AgentSessionTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  contextTokens: number | null
}

export interface AgentSessionCardModel {
  /** 全局唯一卡片键：`<agentType>:<sessionId>` */
  cardId: string
  /** 原始会话 ID */
  sessionId: string
  /** 1. 执行的 Agent 类型（如 pi、agy） */
  agentType: AgentType
  /** 运行载体（web 界面 / CLI 终端 / 任务 / 子会话） */
  carrier: AgentCarrier
  /** 当前使用的模型（如 anthropic/claude-sonnet-4） */
  model: string | null
  /** 2. 会话标题与描述（用户意图的缩写） */
  title: string
  /** 最新一轮用户意图摘要（多轮对话时反映当前任务；单轮或与标题一致时可作补充描述） */
  description: string
  /** 首条用户提问原文摘要 */
  firstPrompt: string
  /** 3. 会话累计状态：所在项目目录、开始时间、完成轮次、Token 用量 */
  cwd: string
  /** 位置契约 URI（file:///... 或 ssh://...） */
  locationUri: string
  projectName: string
  startedAt: number
  updatedAt: number
  completedTurns: number
  tokens: AgentSessionTokens
  /** 4. 会话当前细粒度状态（output / wait 及 i/o tps） */
  phase: AgentSessionPhase
  /** 附加宿主信息 */
  host: string
  pid: number
  tmuxPane: string | null
  occupied: boolean
}

/** 格式化 Token 数量：12400 -> "12.4k"，950 -> "950"，1250000 -> "1.25M"。 */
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

/** 格式化 Output 状态下的 I/O TPS 指标串：`In: 12.4k tok | Out: 48.2 t/s`。 */
export function formatIoTps(metrics: {
  inputTokens: number
  outputTps: number | null
  streamingOutputTokens: number
}): string {
  const inPart = `In: ${formatTokenCount(metrics.inputTokens)} tok`
  const outPart =
    metrics.outputTps !== null && Number.isFinite(metrics.outputTps)
      ? `Out: ${metrics.outputTps.toFixed(1)} t/s`
      : metrics.streamingOutputTokens > 0
        ? `Out: ↓${formatTokenCount(metrics.streamingOutputTokens)} tok`
        : 'Out: -- t/s'
  return `${inPart} | ${outPart}`
}

/** 格式化持续时长：如 "12s"、"18m 05s"、"2h 14m"。 */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) {
    return seconds > 0 ? `${minutes}m ${String(seconds).padStart(2, '0')}s` : `${minutes}m`
  }
  const hours = Math.floor(minutes / 60)
  const remMinutes = minutes % 60
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`
}

/** 格式化开始时刻：今天显示 HH:mm，跨日显示 MM-DD HH:mm。 */
export function formatStartClock(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '--:--'
  const date = new Date(timestamp)
  const current = new Date(now)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate()
  if (sameDay) return `${hh}:${mm}`
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${month}-${day} ${hh}:${mm}`
}

/** 状态子标签的人类可读描述。 */
export function phaseBadgeLabel(phase: AgentSessionPhase): {
  categoryLabel: 'OUTPUT' | 'WAIT'
  substateLabel: string
  detailText: string | null
} {
  if (phase.category === 'output') {
    switch (phase.substate) {
      case 'thinking':
        return { categoryLabel: 'OUTPUT', substateLabel: 'thinking', detailText: '深度思考中' }
      case 'tool_calling':
        return {
          categoryLabel: 'OUTPUT',
          substateLabel: 'tool calling',
          detailText: phase.toolName ? `生成调用 ${phase.toolName}` : '生成工具调用参数',
        }
      case 'talking':
      default:
        return { categoryLabel: 'OUTPUT', substateLabel: 'talking', detailText: '流式回复输出中' }
    }
  }
  switch (phase.substate) {
    case 'wait_tool': {
      const tool = phase.toolName ?? 'tool'
      const detail = phase.toolDetail ? `${tool}: ${phase.toolDetail}` : `正在执行 ${tool}`
      return { categoryLabel: 'WAIT', substateLabel: 'wait tool', detailText: detail }
    }
    case 'wait_llm':
      return { categoryLabel: 'WAIT', substateLabel: 'wait llm', detailText: '等待模型首字响应' }
    case 'wait_user':
    default: {
      const kind = phase.interactionKind
      const detail =
        kind && kind !== 'idle'
          ? `等待用户${kind === 'confirm' ? '确认权限' : kind === 'select' ? '选择选项' : '输入内容'}`
          : '等待用户下一轮指令'
      return { categoryLabel: 'WAIT', substateLabel: 'wait user', detailText: detail }
    }
  }
}

/** 卡片排序优先级：output 优先于 wait_tool/wait_llm，再优先于 wait_user(交互确认)，最后是 wait_user(idle)。 */
export function phasePriority(phase: AgentSessionPhase): number {
  if (phase.category === 'output') return 0
  if (phase.substate === 'wait_user' && phase.interactionKind && phase.interactionKind !== 'idle') return 1
  if (phase.substate === 'wait_tool') return 2
  if (phase.substate === 'wait_llm') return 3
  return 4
}

export function sortSessionCards(cards: AgentSessionCardModel[]): AgentSessionCardModel[] {
  return [...cards].sort((a, b) => {
    const pa = phasePriority(a.phase)
    const pb = phasePriority(b.phase)
    if (pa !== pb) return pa - pb
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return a.cardId.localeCompare(b.cardId)
  })
}
