import type {
  AgentEvent,
  AgentMessage,
  AgentTool,
  AssistantMessage,
  BeforeToolCallHook,
  StreamFn,
  ToolCall,
  ToolResultMessage,
  TransformContextFn,
} from './types.ts'

export interface AgentLoopOptions {
  getSystemPrompt: () => string
  getTools: () => AgentTool[]
  messages: AgentMessage[]
  streamFn: StreamFn
  signal: AbortSignal
  emit: (event: AgentEvent) => void
  beforeToolCall?: BeforeToolCallHook
  transformContext?: TransformContextFn
  dequeueSteering?: () => string[]
  maxTurns?: number
  batchIntervalMs?: number
}

function serializeToolResult(val: unknown): string {
  if (typeof val === 'string') return val
  try {
    return JSON.stringify(val)
  } catch {
    return String(val)
  }
}

function createDeltaBatcher(
  emit: (event: AgentEvent) => void,
  intervalMs: number,
) {
  let pendingText = ''
  let pendingThinking = ''
  let timer: ReturnType<typeof setTimeout> | null = null

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (!pendingText && !pendingThinking) return
    const text = pendingText
    const thinking = pendingThinking
    pendingText = ''
    pendingThinking = ''
    emit({ type: 'delta_batch', text, thinking })
  }

  const push = (textDelta: string, thinkingDelta: string) => {
    pendingText += textDelta
    pendingThinking += thinkingDelta
    if (intervalMs <= 0) {
      flush()
      return
    }
    if (timer === null) {
      timer = setTimeout(flush, intervalMs)
    }
  }

  return { push, flush }
}

async function executeSingleTool(
  toolCall: ToolCall,
  tool: AgentTool | undefined,
  signal: AbortSignal,
  beforeToolCall?: BeforeToolCallHook,
): Promise<{ result: string; isError: boolean }> {
  if (!tool) {
    return {
      result: JSON.stringify({ ok: false, code: 'UNKNOWN_TOOL', message: `未知工具: ${toolCall.name}` }),
      isError: true,
    }
  }

  if (beforeToolCall) {
    const decision = await beforeToolCall({ toolCall, tool })
    if (!decision.allow) {
      return {
        result: JSON.stringify({ ok: false, code: 'DENIED_BY_USER', message: decision.reason }),
        isError: true,
      }
    }
  }

  try {
    const out = await tool.execute(toolCall.id, toolCall.args, signal)
    return { result: serializeToolResult(out), isError: false }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      result: JSON.stringify({ ok: false, code: 'TOOL_ERROR', message: msg }),
      isError: true,
    }
  }
}

/**
 * 无头助理执行循环：
 * 1. 按需裁剪上下文 -> 2. 调用流式模型 -> 3. 门禁校验并执行工具 -> 4. 检查插话纠偏 -> 5. 下一轮
 */
export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentMessage[]> {
  const {
    getSystemPrompt,
    getTools,
    messages,
    streamFn,
    signal,
    emit,
    beforeToolCall,
    transformContext,
    dequeueSteering,
    maxTurns = 24,
    batchIntervalMs = 33,
  } = options

  emit({ type: 'agent_start' })

  const batcher = createDeltaBatcher(emit, batchIntervalMs)
  let turn = 0

  try {
    while (turn < maxTurns) {
      if (signal.aborted) break
      turn += 1
      emit({ type: 'turn_start', turn })

      const tools = getTools()
      const contextMessages = transformContext
        ? await transformContext(messages)
        : messages

      const draftMessage: AssistantMessage = {
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
      }
      emit({ type: 'message_start', message: draftMessage })

      let finalMessage: AssistantMessage | null = null
      let streamError: string | null = null

      for await (const ev of streamFn(
        {
          systemPrompt: getSystemPrompt(),
          messages: contextMessages,
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
        signal,
      )) {
        if (signal.aborted) break
        if (ev.type === 'text_delta') {
          batcher.push(ev.delta, '')
        } else if (ev.type === 'thinking_delta') {
          batcher.push('', ev.delta)
        } else if (ev.type === 'done') {
          finalMessage = ev.message
        } else if (ev.type === 'error') {
          streamError = ev.error
        }
      }

      batcher.flush()

      if (streamError) {
        emit({ type: 'error', error: streamError })
        break
      }

      if (signal.aborted) {
        if (finalMessage) {
          messages.push(finalMessage)
          emit({ type: 'message_end', message: finalMessage })
        }
        emit({ type: 'turn_end', turn })
        break
      }

      if (!finalMessage) {
        emit({ type: 'error', error: '模型流未返回完成消息' })
        break
      }

      messages.push(finalMessage)
      emit({ type: 'message_end', message: finalMessage })

      const toolCalls = finalMessage.toolCalls ?? []
      if (toolCalls.length === 0) {
        emit({ type: 'turn_end', turn })
        break
      }

      const toolMap = new Map(tools.map((t) => [t.name, t]))

      for (const tc of toolCalls) {
        if (signal.aborted) break
        emit({ type: 'tool_start', toolCall: tc })
        const { result, isError } = await executeSingleTool(
          tc,
          toolMap.get(tc.name),
          signal,
          beforeToolCall,
        )
        const toolResultMsg: ToolResultMessage = {
          role: 'toolResult',
          toolCallId: tc.id,
          toolName: tc.name,
          content: result,
          isError,
          timestamp: Date.now(),
        }
        messages.push(toolResultMsg)
        emit({ type: 'tool_end', toolCall: tc, result, isError })

        // 若运行中收到用户插话，尽早注入并在本轮工具结束后进入下一轮
        const steering = dequeueSteering?.() ?? []
        for (const text of steering) {
          messages.push({ role: 'user', content: text, timestamp: Date.now() })
        }
      }

      emit({ type: 'turn_end', turn })
    }
  } finally {
    batcher.flush()
    emit({ type: 'agent_end', messages: [...messages] })
  }

  return messages
}
