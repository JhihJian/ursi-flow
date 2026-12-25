import { parseSseStream } from './sse.ts'
import type {
  AgentMessage,
  AssistantMessage,
  StreamEvent,
  StreamFn,
  StreamRequest,
  ToolCall,
} from './types.ts'

export interface OpenAICompatibleConfig {
  baseUrl: string
  apiKey: string
  model: string
  headers?: Record<string, string>
  fetchFn?: typeof fetch
}

function toOpenAIMessages(systemPrompt: string, messages: AgentMessage[]): unknown[] {
  const out: unknown[] = []
  if (systemPrompt.trim()) {
    out.push({ role: 'system', content: systemPrompt })
  }
  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.content })
    } else if (msg.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: msg.content || null,
        ...(msg.toolCalls && msg.toolCalls.length > 0
          ? {
              tool_calls: msg.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.args),
                },
              })),
            }
          : {}),
      })
    } else {
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: msg.content,
      })
    }
  }
  return out
}

interface RawToolCallAcc {
  id: string
  name: string
  argumentsText: string
}

function parseToolArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { value: parsed }
  } catch {
    return { _raw: raw }
  }
}

/**
 * 零外部 SDK 依赖的 OpenAI Compatible 流式传输适配器（基于原生 fetch + SSE）。
 */
export function createOpenAICompatibleStreamFn(config: OpenAICompatibleConfig): StreamFn {
  const fetchImpl = config.fetchFn ?? fetch
  const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`

  return async function* (request: StreamRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
    const body = {
      model: config.model,
      stream: true,
      messages: toOpenAIMessages(request.systemPrompt, request.messages),
      ...(request.tools.length > 0
        ? {
            tools: request.tools.map((t) => ({
              type: 'function',
              function: {
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              },
            })),
          }
        : {}),
    }

    const res = await fetchImpl(endpoint, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        ...config.headers,
      },
      body: JSON.stringify(body),
    })

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => '')
      yield { type: 'error', error: `HTTP ${res.status}${errText ? `: ${errText}` : ''}` }
      return
    }

    yield { type: 'start' }

    let content = ''
    let thinking = ''
    const toolAcc = new Map<number, RawToolCallAcc>()

    for await (const frame of parseSseStream(res.body, signal)) {
      if (signal.aborted) break
      if (!frame.data || frame.data === '[DONE]') continue

      let chunk: {
        choices?: Array<{
          delta?: {
            content?: string | null
            reasoning_content?: string | null
            tool_calls?: Array<{
              index?: number
              id?: string
              function?: { name?: string; arguments?: string }
            }>
          }
        }>
        error?: { message?: string }
      }
      try {
        chunk = JSON.parse(frame.data)
      } catch {
        continue
      }

      if (chunk.error?.message) {
        yield { type: 'error', error: chunk.error.message }
        return
      }

      const delta = chunk.choices?.[0]?.delta
      if (!delta) continue

      if (delta.reasoning_content) {
        thinking += delta.reasoning_content
        yield { type: 'thinking_delta', delta: delta.reasoning_content }
      }

      if (delta.content) {
        content += delta.content
        yield { type: 'text_delta', delta: delta.content }
      }

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0
          const cur = toolAcc.get(idx) ?? {
            id: tc.id ?? `call_${idx}`,
            name: '',
            argumentsText: '',
          }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.name += tc.function.name
          if (tc.function?.arguments) cur.argumentsText += tc.function.arguments
          toolAcc.set(idx, cur)
        }
      }
    }

    const toolCalls: ToolCall[] = Array.from(toolAcc.entries())
      .sort(([a], [b]) => a - b)
      .map(([, acc]) => ({
        id: acc.id,
        name: acc.name,
        args: parseToolArgs(acc.argumentsText),
      }))

    const message: AssistantMessage = {
      role: 'assistant',
      content,
      ...(thinking ? { thinking } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      stopReason: signal.aborted ? 'aborted' : toolCalls.length > 0 ? 'tool_calls' : 'stop',
      timestamp: Date.now(),
    }

    yield { type: 'done', message }
  }
}
