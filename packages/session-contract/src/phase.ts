/**
 * 活跃会话的阶段与用量：pi-web、agy-web、agent-web 三方的线上契约。
 *
 * 这套形状原本各有各的副本（pi-web 服务端与前端、agy-web 服务端与前端、
 * agent-web 观测台），加一个字段就要改五处，漏一处就是运行时静默丢失。
 * 现在只有这一份，谁都不许在本地重新定义。
 */

export type OutputSubstate = 'thinking' | 'talking' | 'tool_calling'
export type WaitSubstate = 'wait_tool' | 'wait_user' | 'wait_llm'
export type InteractionKind = 'idle' | 'confirm' | 'select' | 'input' | 'editor' | 'custom'

/** 会话此刻在干什么。`since` 是这次阶段的起始时刻，前端据此算已持续多久。 */
export type SessionPhase =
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
      interactionKind?: InteractionKind
    }

/** 会话累计用量。`contextTokens` 是当前上下文占用，未知时为 null。 */
export interface SessionTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  contextTokens: number | null
}
