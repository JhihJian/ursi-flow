// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { applyTranscriptFrame, useTranscriptStream } from './transcript-stream'

/**
 * 轨迹页的会话流订阅：全量帧立即整份替换，追加帧 500ms 合并一批再落。
 * 事件流首帧是全量、之后追加是常态，这里守住两条不变量：
 * 全量帧无条件重置（重连不翻倍）、追加帧不逐帧触发解析。
 */

class EventSourceStub {
  static sources: EventSourceStub[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  closed = false
  constructor(public url: string) {
    EventSourceStub.sources.push(this)
  }
  close() {
    this.closed = true
  }
  emit(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}

beforeEach(() => {
  EventSourceStub.sources = []
  ;(globalThis as { EventSource?: unknown }).EventSource = EventSourceStub
})

afterEach(() => {
  vi.useRealTimers()
})

describe('applyTranscriptFrame', () => {
  test('全量帧整份替换', () => {
    expect(applyTranscriptFrame('旧文本', { type: 'transcript', jsonl: '新文本' })).toBe('新文本')
  })

  test('追加帧接在后面', () => {
    expect(applyTranscriptFrame('a\n', { type: 'transcript_append', jsonl: 'b\n' })).toBe('a\nb\n')
  })

  test('未知帧原样返回', () => {
    expect(applyTranscriptFrame('a\n', { type: 'delta', jsonl: 'x' })).toBe('a\n')
  })

  test('jsonl 不是字符串当空串', () => {
    expect(applyTranscriptFrame('', { type: 'transcript', jsonl: 42 })).toBe('')
  })
})

describe('useTranscriptStream', () => {
  function mount(url: string | null) {
    const values: Array<{ text: string | null; tick: number }> = []
    const host = document.createElement('div')
    function Probe() {
      const stream = useTranscriptStream(url)
      values.push({ text: stream.text, tick: stream.frameTick })
      return null
    }
    const root = createRoot(host)
    act(() => root.render(<Probe />))
    return {
      values,
      unmount: () => act(() => root.unmount()),
      source: () => EventSourceStub.sources.at(-1) ?? null,
    }
  }

  test('首帧全量立即落给页面', () => {
    vi.useFakeTimers()
    const probe = mount('/api/sessions/x/events')
    act(() => probe.source()?.emit({ type: 'transcript', jsonl: 'a\nb\n' }))
    expect(probe.values.at(-1)).toEqual({ text: 'a\nb\n', tick: 1 })
    probe.unmount()
  })

  test('追加帧在窗口内合并，只落一次', () => {
    vi.useFakeTimers()
    const probe = mount('/api/sessions/x/events')
    act(() => probe.source()?.emit({ type: 'transcript', jsonl: 'a\n' }))
    act(() => probe.source()?.emit({ type: 'transcript_append', jsonl: 'b\n' }))
    act(() => probe.source()?.emit({ type: 'transcript_append', jsonl: 'c\n' }))
    // 窗口内页面还停在首帧：两次追加都没落。
    expect(probe.values.at(-1)).toEqual({ text: 'a\n', tick: 1 })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    // 一次落两段追加：解析只发生一次。
    expect(probe.values.at(-1)).toEqual({ text: 'a\nb\nc\n', tick: 2 })
    probe.unmount()
  })

  test('追加中间来全量帧：丢弃缓冲立即整份替换，不会翻倍', () => {
    vi.useFakeTimers()
    const probe = mount('/api/sessions/x/events')
    act(() => probe.source()?.emit({ type: 'transcript', jsonl: 'a\n' }))
    act(() => probe.source()?.emit({ type: 'transcript_append', jsonl: 'b\n' }))
    // 重连后的全量帧（服务端重发整段）：本地文本必须被替换而不是追加。
    act(() => probe.source()?.emit({ type: 'transcript', jsonl: 'a\nb\nc\n' }))
    expect(probe.values.at(-1)).toEqual({ text: 'a\nb\nc\n', tick: 2 })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(probe.values.at(-1)).toEqual({ text: 'a\nb\nc\n', tick: 2 })
    probe.unmount()
  })

  test('换地址（模式切换）重置文本重新连', () => {
    vi.useFakeTimers()
    const probe = mount(null)
    expect(probe.source()).toBeNull()
    probe.unmount()
  })

  test('卸载后不再收帧', () => {
    vi.useFakeTimers()
    const probe = mount('/api/sessions/x/events')
    const source = probe.source()
    probe.unmount()
    expect(source?.closed).toBe(true)
  })
})
