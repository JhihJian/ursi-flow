import { describe, expect, it, vi } from 'vitest'
import { createWriteBatcher } from '../src/batcher'
import { createTerminalWriteBatcher } from '../src/bridge'

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (b: Uint8Array) => new TextDecoder().decode(b)

describe('WriteBatcher', () => {
  it('同一帧内的多次 push 合并为一次 write（单块零拷贝、多块合并）', () => {
    const writes: Uint8Array[] = []
    const frames: Array<() => void> = []
    const batcher = createWriteBatcher({
      write: (data) => writes.push(data),
      scheduleFrame: (cb) => {
        frames.push(cb)
        return frames.length
      },
      cancelFrame: () => {},
    })

    const single = enc('only-one')
    batcher.push(single)
    expect(writes).toEqual([])
    expect(frames).toHaveLength(1)
    frames[0]()
    expect(writes).toHaveLength(1)
    expect(writes[0]).toBe(single)

    batcher.push(enc('\x1b[2K'))
    batcher.push(enc('hello '))
    batcher.push(enc('world'))
    expect(frames).toHaveLength(2)
    frames[1]()
    expect(writes.map(dec)).toEqual(['only-one', '\x1b[2Khello world'])
  })

  it('检测到 DEC 2026 同步更新区间（含跨 chunk 拆分）时取消帧调度并等待结束标记再统一写入', () => {
    vi.useFakeTimers()
    try {
      const writes: string[] = []
      const frames: Array<() => void> = []
      const cancelled: number[] = []
      const batcher = createTerminalWriteBatcher({
        write: (data) => writes.push(dec(data)),
        syncTimeoutMs: 60,
        scheduleFrame: (cb) => {
          frames.push(cb)
          return frames.length
        },
        cancelFrame: (id) => cancelled.push(id),
      })

      // 跨 chunk 拆分 \x1b[?2026h
      batcher.push(enc('\x1b[?20'))
      expect(frames).toHaveLength(1)
      batcher.push(enc('26h\x1b[2Jframe-start '))
      expect(cancelled).toContain(1)
      expect(writes).toEqual([])

      // 到达 2026l（同样跨 chunk 拆分）
      batcher.push(enc('frame-end\x1b[?202'))
      expect(writes).toEqual([])
      batcher.push(enc('6l'))

      // 下一帧触发合并写入
      expect(frames).toHaveLength(2)
      frames[1]()
      expect(writes).toEqual(['\x1b[?2026h\x1b[2Jframe-start frame-end\x1b[?2026l'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('DEC 2026 超时 flush() 自动写入并清零 syncMatchIndex，后续 chunk 不会被残留前缀误判', () => {
    vi.useFakeTimers()
    try {
      const writes: string[] = []
      const frames: Array<() => void> = []
      const batcher = createWriteBatcher({
        write: (data) => writes.push(dec(data)),
        syncTimeoutMs: 50,
        scheduleFrame: (cb) => {
          frames.push(cb)
          return frames.length
        },
        cancelFrame: () => {},
      })

      // 在同步区间末尾携带未闭合的 \x1b[?202 前缀
      batcher.push(enc('\x1b[?2026hpartial\x1b[?202'))
      expect(writes).toEqual([])

      // 超时自动 flush：写出当前缓冲并清零 inSyncUpdate 与 syncMatchIndex
      vi.advanceTimersByTime(50)
      expect(writes).toEqual(['\x1b[?2026hpartial\x1b[?202'])

      // 若 syncMatchIndex 未清零，此处的 '6h' 会被误判为完成 \x1b[?2026h 并卡进同步缓冲；
      // 清零后应正常走 frame 调度并在同帧写出。
      const framesBefore = frames.length
      batcher.push(enc('6h-normal-text'))
      expect(frames.length).toBe(framesBefore + 1)
      frames[frames.length - 1]()
      expect(writes).toEqual(['\x1b[?2026hpartial\x1b[?202', '6h-normal-text'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('超出 maxPendingBytes 时立即 flush（含 DEC 2026 区间内）', () => {
    vi.useFakeTimers()
    try {
      const writes: string[] = []
      const frames: Array<() => void> = []
      const batcher = createWriteBatcher({
        write: (data) => writes.push(dec(data)),
        maxPendingBytes: 12,
        syncTimeoutMs: 60,
        scheduleFrame: (cb) => {
          frames.push(cb)
          return frames.length
        },
        cancelFrame: () => {},
      })

      batcher.push(enc('\x1b[?2026h'))
      expect(writes).toEqual([])
      batcher.push(enc('12345'))
      expect(writes).toEqual(['\x1b[?2026h12345'])

      // flush 后 sync 状态已复位，再推入短文本按普通帧调度
      batcher.push(enc('next'))
      expect(frames).toHaveLength(1)
      frames[0]()
      expect(writes).toEqual(['\x1b[?2026h12345', 'next'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('dispose() 取消已调度的帧与同步定时器，并忽略后续 push 与 flush', () => {
    vi.useFakeTimers()
    try {
      const writes: string[] = []
      const cancelled: number[] = []
      let frameSeq = 10
      const batcher = createWriteBatcher({
        write: (data) => writes.push(dec(data)),
        syncTimeoutMs: 50,
        scheduleFrame: () => {
          frameSeq += 1
          return frameSeq
        },
        cancelFrame: (id) => cancelled.push(id),
      })

      batcher.push(enc('abc'))
      batcher.dispose()
      expect(cancelled).toContain(11)

      batcher.flush()
      batcher.push(enc('after-dispose'))
      batcher.flush()
      vi.advanceTimersByTime(200)
      expect(writes).toEqual([])

      // 同步定时器场景下 dispose() 同样不触发超时写入
      const writes2: string[] = []
      const batcher2 = createWriteBatcher({
        write: (data) => writes2.push(dec(data)),
        syncTimeoutMs: 40,
        scheduleFrame: () => 99,
        cancelFrame: () => {},
      })
      batcher2.push(enc('\x1b[?2026hsync-pending'))
      batcher2.dispose()
      vi.advanceTimersByTime(100)
      batcher2.push(enc('ignored'))
      batcher2.flush()
      expect(writes2).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})
