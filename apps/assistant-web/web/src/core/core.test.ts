import { describe, expect, it, vi } from 'vitest'
import {
  Agent,
  createOpenAICompatibleStreamFn,
  parseSseStream,
  type AgentEvent,
  type AgentTool,
  type StreamEvent,
  type StreamFn,
} from './index.ts'

describe('parseSseStream', () => {
  it('handles split UTF-8 bytes, CRLF, and multi-line data frames', async () => {
    const encoder = new TextEncoder()
    const payload = encoder.encode(
      'event: delta\r\ndata: {"text":"你好"}\r\n\r\ndata: line1\ndata: line2\n\ndata: [DONE]\n\n',
    )
    // 故意在多字节 UTF-8 字符中间切分 chunk
    const splitAt = payload.indexOf(0xe4) + 1
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.slice(0, splitAt))
        controller.enqueue(payload.slice(splitAt))
        controller.close()
      },
    })

    const frames = []
    for await (const f of parseSseStream(stream)) {
      frames.push(f)
    }

    expect(frames).toEqual([
      { event: 'delta', data: '{"text":"你好"}' },
      { data: 'line1\nline2' },
      { data: '[DONE]' },
    ])
  })
})

describe('createOpenAICompatibleStreamFn', () => {
  it('accumulates streamed text and chunked tool_calls from fetch SSE', async () => {
    const sseBody = [
      'data: {"choices":[{"delta":{"content":"先检索"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"find","arguments":"{\\"name\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"新建卡片\\"}"}}]}}]}\n\n',
      'data: [DONE]\n\n',
    ].join('')

    const fetchFn = vi.fn(async () => {
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(sseBody))
            c.close()
          },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const streamFn = createOpenAICompatibleStreamFn({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'test-model',
      fetchFn,
    })

    const events: StreamEvent[] = []
    for await (const ev of streamFn(
      { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi', timestamp: 1 }], tools: [] },
      new AbortController().signal,
    )) {
      events.push(ev)
    }

    expect(events[0]).toEqual({ type: 'start' })
    expect(events[1]).toEqual({ type: 'text_delta', delta: '先检索' })
    const done = events[2]
    expect(done.type).toBe('done')
    if (done.type === 'done') {
      expect(done.message.content).toBe('先检索')
      expect(done.message.toolCalls).toEqual([
        { id: 'c1', name: 'find', args: { name: '新建卡片' } },
      ])
    }
  })
})

describe('Agent', () => {
  it('batches text deltas, runs tool loop, and respects beforeToolCall denial', async () => {
    let turn = 0
    const streamFn: StreamFn = async function* () {
      turn += 1
      if (turn === 1) {
        yield { type: 'text_delta', delta: '准备' }
        yield { type: 'text_delta', delta: '执行' }
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: '准备执行',
            toolCalls: [{ id: 'tc1', name: 'dangerous_write', args: { val: 'x' } }],
            stopReason: 'tool_calls',
            timestamp: 1,
          },
        }
        return
      }
      yield { type: 'text_delta', delta: '已取消写入' }
      yield {
        type: 'done',
        message: {
          role: 'assistant',
          content: '已取消写入',
          stopReason: 'stop',
          timestamp: 2,
        },
      }
    }

    const executeSpy = vi.fn(async () => ({ ok: true }))
    const tool: AgentTool = {
      name: 'dangerous_write',
      description: 'write',
      parameters: { type: 'object' },
      requiresConfirm: true,
      execute: executeSpy,
    }

    const agent = new Agent({
      systemPrompt: 'base',
      tools: [tool],
      streamFn,
      batchIntervalMs: 50,
      beforeToolCall: async () => ({ allow: false, reason: '用户拒绝提交' }),
    })

    const events: AgentEvent[] = []
    agent.subscribe((e) => events.push(e))

    const msgs = await agent.prompt('帮我提交')
    expect(executeSpy).not.toHaveBeenCalled()

    const batches = events.filter((e) => e.type === 'delta_batch')
    // 第一轮两个 delta 被合批成 1 个 delta_batch
    expect(batches).toHaveLength(2)
    expect(batches[0]).toEqual({ type: 'delta_batch', text: '准备执行', thinking: '' })

    const toolResult = msgs.find((m) => m.role === 'toolResult')
    expect(toolResult?.role).toBe('toolResult')
    if (toolResult?.role === 'toolResult') {
      expect(toolResult.isError).toBe(true)
      expect(toolResult.content).toContain('用户拒绝提交')
    }
  })

  it('supports mid-run steering and abort()', async () => {
    let callCount = 0
    const streamFn: StreamFn = async function* (req, signal) {
      callCount += 1
      if (callCount === 1) {
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 't1', name: 'ping', args: {} }],
            stopReason: 'tool_calls',
            timestamp: 1,
          },
        }
        return
      }
      if (signal.aborted) return
      const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')
      yield {
        type: 'done',
        message: {
          role: 'assistant',
          content: `收到纠偏:${lastUser?.role === 'user' ? lastUser.content : ''}`,
          stopReason: 'stop',
          timestamp: 2,
        },
      }
    }

    let agent!: Agent
    const pingTool: AgentTool = {
      name: 'ping',
      description: 'ping',
      parameters: { type: 'object' },
      execute: async () => {
        agent.steer('改用方案B')
        return { ok: true }
      },
    }

    agent = new Agent({ tools: [pingTool], streamFn, batchIntervalMs: 0 })
    const msgs = await agent.prompt('开始')
    const last = msgs[msgs.length - 1]
    expect(last.role).toBe('assistant')
    if (last.role === 'assistant') {
      expect(last.content).toBe('收到纠偏:改用方案B')
    }

    // 验证 abort 能中断长流
    const slowStream: StreamFn = async function* (_req, signal) {
      yield { type: 'text_delta', delta: 'half' }
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    }
    agent.setStreamFn(slowStream)
    const p = agent.prompt('长任务')
    await new Promise((r) => setTimeout(r, 10))
    agent.abort()
    await p
    expect(agent.getState().isStreaming).toBe(false)
  })
})
