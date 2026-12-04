import { describe, expect, it, vi } from 'vitest'
import { createTerminalWriteBatcher, decodeOsc52Payload } from '../src/bridge'

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (b: Uint8Array) => new TextDecoder().decode(b)

describe('createTerminalWriteBatcher', () => {
  it('同一帧内的多次 push 合并为一次 write', () => {
    const writes: string[] = []
    const frames: Array<() => void> = []
    const batcher = createTerminalWriteBatcher({
      write: (data) => writes.push(dec(data)),
      scheduleFrame: (cb) => {
        frames.push(cb)
        return frames.length
      },
      cancelFrame: () => {},
    })

    batcher.push(enc('\x1b[2K'))
    batcher.push(enc('hello '))
    batcher.push(enc('world'))

    expect(writes).toEqual([])
    expect(frames).toHaveLength(1)

    frames[0]()
    expect(writes).toEqual(['\x1b[2Khello world'])
  })

  it('检测到 DEC 2026 同步更新区间（含跨 chunk 拆分）时等待结束标记再统一写入', () => {
    vi.useFakeTimers()
    try {
      const writes: string[] = []
      const frames: Array<() => void> = []
      const batcher = createTerminalWriteBatcher({
        write: (data) => writes.push(dec(data)),
        syncTimeoutMs: 60,
        scheduleFrame: (cb) => {
          frames.push(cb)
          return frames.length
        },
        cancelFrame: () => {},
      })

      // 跨 chunk 拆分 \x1b[?2026h
      batcher.push(enc('\x1b[?20'))
      batcher.push(enc('26h\x1b[2Jframe-start '))
      expect(frames).toHaveLength(1)
      // 进入同步区间后取消了帧调度，等待 2026l
      expect(writes).toEqual([])

      // 到达 2026l（同样跨 chunk 拆分）
      batcher.push(enc('frame-end\x1b[?202'))
      expect(writes).toEqual([])
      batcher.push(enc('6l'))

      // 下一帧触发合并写入
      frames[frames.length - 1]()
      expect(writes).toEqual(['\x1b[?2026h\x1b[2Jframe-start frame-end\x1b[?2026l'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('DEC 2026 结束标记超时未到达时自动兜底 flush', () => {
    vi.useFakeTimers()
    try {
      const writes: string[] = []
      const batcher = createTerminalWriteBatcher({
        write: (data) => writes.push(dec(data)),
        syncTimeoutMs: 50,
        scheduleFrame: () => 1,
        cancelFrame: () => {},
      })

      batcher.push(enc('\x1b[?2026hpartial'))
      expect(writes).toEqual([])

      vi.advanceTimersByTime(50)
      expect(writes).toEqual(['\x1b[?2026hpartial'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('超出 maxPendingBytes 时立即 flush，dispose 后不再写入', () => {
    const writes: string[] = []
    const cancelled: number[] = []
    const batcher = createTerminalWriteBatcher({
      write: (data) => writes.push(dec(data)),
      maxPendingBytes: 8,
      scheduleFrame: () => 42,
      cancelFrame: (id) => cancelled.push(id),
    })

    batcher.push(enc('12345'))
    expect(writes).toEqual([])
    batcher.push(enc('6789'))
    expect(writes).toEqual(['123456789'])

    batcher.push(enc('abc'))
    batcher.dispose()
    expect(cancelled).toContain(42)
    batcher.flush()
    expect(writes).toEqual(['123456789'])
  })
})

describe('decodeOsc52Payload', () => {
  it('正确解码 ASCII 与 UTF-8 中文/Emoji 的 OSC 52 载荷', () => {
    const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    expect(decodeOsc52Payload(`c;${b64('hello world')}`)).toBe('hello world')
    expect(decodeOsc52Payload(`;${b64('复制测试 🚀')}`)).toBe('复制测试 🚀')
    expect(decodeOsc52Payload('c;?')).toBeNull()
    expect(decodeOsc52Payload('c;')).toBeNull()
    expect(decodeOsc52Payload('invalid')).toBeNull()
    expect(decodeOsc52Payload('c;!!!not-base64!!!')).toBeNull()
  })
})
