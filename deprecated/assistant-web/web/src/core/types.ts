export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

export interface UserMessage {
  role: 'user'
  content: string
  timestamp: number
}

export interface AssistantMessage {
  role: 'assistant'
  content: string
  thinking?: string
  toolCalls?: ToolCall[]
  stopReason?: 'stop' | 'tool_calls' | 'aborted' | 'error'
  timestamp: number
}

export interface ToolResultMessage {
  role: 'toolResult'
  toolCallId: string
  toolName: string
  content: string
  isError: boolean
  timestamp: number
}

export type AgentMessage = UserMessage | AssistantMessage | ToolResultMessage

export interface AgentTool<TArgs = Record<string, unknown>, TResult = unknown> {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** 标记该工具是否具有持久化或外部副作用，供确认门禁参考 */
  requiresConfirm?: boolean
  execute: (
    toolCallId: string,
    args: TArgs,
    signal: AbortSignal,
  ) => Promise<TResult>
}

export interface StreamRequest {
  systemPrompt: string
  messages: AgentMessage[]
  tools: Array<Pick<AgentTool, 'name' | 'description' | 'parameters'>>
}

export type StreamEvent =
  | { type: 'start' }
  | { type: 'text_delta'; delta: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'done'; message: AssistantMessage }
  | { type: 'error'; error: string }

export type StreamFn = (
  request: StreamRequest,
  signal: AbortSignal,
) => AsyncIterable<StreamEvent>

export type BeforeToolCallHook = (ctx: {
  toolCall: ToolCall
  tool: AgentTool
}) => Promise<{ allow: true } | { allow: false; reason: string }>

export type TransformContextFn = (
  messages: AgentMessage[],
) => AgentMessage[] | Promise<AgentMessage[]>

export type AgentEvent =
  | { type: 'agent_start' }
  | { type: 'turn_start'; turn: number }
  | { type: 'message_start'; message: AssistantMessage }
  | { type: 'delta_batch'; text: string; thinking: string }
  | { type: 'message_end'; message: AssistantMessage }
  | { type: 'tool_start'; toolCall: ToolCall }
  | { type: 'tool_end'; toolCall: ToolCall; result: string; isError: boolean }
  | { type: 'turn_end'; turn: number }
  | { type: 'agent_end'; messages: AgentMessage[] }
  | { type: 'error'; error: string }

export interface AgentStateSnapshot {
  systemPrompt: string
  messages: AgentMessage[]
  isStreaming: boolean
  pendingToolCalls: ToolCall[]
  error: string | null
}
