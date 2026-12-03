import { runAgentLoop } from './agent-loop.ts'
import type {
  AgentEvent,
  AgentMessage,
  AgentStateSnapshot,
  AgentTool,
  BeforeToolCallHook,
  StreamFn,
  ToolCall,
  TransformContextFn,
} from './types.ts'

export interface AgentOptions {
  systemPrompt?: string
  tools?: AgentTool[]
  streamFn: StreamFn
  beforeToolCall?: BeforeToolCallHook
  transformContext?: TransformContextFn
  maxTurns?: number
  batchIntervalMs?: number
}

/**
 * 浏览器端无头助理状态机：管理会话消息、运行态、动态工具切换、插话纠偏与中止控制。
 */
export class Agent {
  private systemPrompt: string
  private tools: AgentTool[]
  private streamFn: StreamFn
  private beforeToolCall?: BeforeToolCallHook
  private transformContext?: TransformContextFn
  private maxTurns: number
  private batchIntervalMs: number

  private messages: AgentMessage[] = []
  private isStreaming = false
  private pendingToolCalls: ToolCall[] = []
  private error: string | null = null
  private steeringQueue: string[] = []
  private abortController: AbortController | null = null
  private listeners = new Set<(event: AgentEvent) => void>()

  constructor(options: AgentOptions) {
    this.systemPrompt = options.systemPrompt ?? ''
    this.tools = options.tools ? [...options.tools] : []
    this.streamFn = options.streamFn
    this.beforeToolCall = options.beforeToolCall
    this.transformContext = options.transformContext
    this.maxTurns = options.maxTurns ?? 24
    this.batchIntervalMs = options.batchIntervalMs ?? 33
  }

  getState(): AgentStateSnapshot {
    return {
      systemPrompt: this.systemPrompt,
      messages: [...this.messages],
      isStreaming: this.isStreaming,
      pendingToolCalls: [...this.pendingToolCalls],
      error: this.error,
    }
  }

  setSystemPrompt(prompt: string): void {
    this.systemPrompt = prompt
  }

  setTools(tools: AgentTool[]): void {
    this.tools = [...tools]
  }

  setStreamFn(streamFn: StreamFn): void {
    this.streamFn = streamFn
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(event: AgentEvent): void {
    if (event.type === 'tool_start') {
      this.pendingToolCalls = [...this.pendingToolCalls, event.toolCall]
    } else if (event.type === 'tool_end') {
      this.pendingToolCalls = this.pendingToolCalls.filter(
        (tc) => tc.id !== event.toolCall.id,
      )
    } else if (event.type === 'error') {
      this.error = event.error
    }

    for (const listener of this.listeners) {
      listener(event)
    }
  }

  async prompt(userInput: string): Promise<AgentMessage[]> {
    if (this.isStreaming) {
      throw new Error('助理正在运行中，请先等待完成或调用 steer / abort')
    }

    this.error = null
    this.isStreaming = true
    this.pendingToolCalls = []
    this.steeringQueue = []
    this.messages.push({
      role: 'user',
      content: userInput,
      timestamp: Date.now(),
    })

    const controller = new AbortController()
    this.abortController = controller

    try {
      await runAgentLoop({
        getSystemPrompt: () => this.systemPrompt,
        getTools: () => this.tools,
        messages: this.messages,
        streamFn: this.streamFn,
        signal: controller.signal,
        emit: (ev) => this.emit(ev),
        beforeToolCall: this.beforeToolCall,
        transformContext: this.transformContext,
        dequeueSteering: () => {
          if (this.steeringQueue.length === 0) return []
          const batch = [...this.steeringQueue]
          this.steeringQueue = []
          return batch
        },
        maxTurns: this.maxTurns,
        batchIntervalMs: this.batchIntervalMs,
      })
      return [...this.messages]
    } finally {
      this.isStreaming = false
      this.pendingToolCalls = []
      this.abortController = null
    }
  }

  steer(text: string): void {
    const trimmed = text.trim()
    if (!trimmed) return
    this.steeringQueue.push(trimmed)
  }

  abort(): void {
    this.abortController?.abort()
  }

  reset(): void {
    this.abort()
    this.messages = []
    this.pendingToolCalls = []
    this.steeringQueue = []
    this.error = null
  }
}
