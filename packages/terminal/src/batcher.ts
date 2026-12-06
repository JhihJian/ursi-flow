/**
 * 把 PTY 输出合并成尽量少的写入：
 * 1. 同一渲染帧内的多个 chunk 合并为单次写入；
 * 2. DEC Mode 2026 同步更新区间（`\x1b[?2026h ... \x1b[?2026l`，支持跨 chunk 拆分）
 *    缓冲到结束标记再统一写入，避免 TUI 重绘半帧闪烁；超时兜底 flush 并清零匹配状态。
 */

const SYNC_UPDATE_TIMEOUT_MS = 64
const MAX_PENDING_BYTES = 256 * 1024
const SYNC_PREFIX = [0x1b, 0x5b, 0x3f, 0x32, 0x30, 0x32, 0x36] as const

export interface WriteBatcherOptions {
  write: (data: Uint8Array) => void
  syncTimeoutMs?: number
  maxPendingBytes?: number
  scheduleFrame?: (cb: () => void) => number
  cancelFrame?: (id: number) => void
}

export interface WriteBatcher {
  push: (chunk: Uint8Array) => void
  flush: () => void
  dispose: () => void
}

export type TerminalWriteBatcherOptions = WriteBatcherOptions
export type TerminalWriteBatcher = WriteBatcher

export function createWriteBatcher(options: WriteBatcherOptions): WriteBatcher {
  const syncTimeoutMs = options.syncTimeoutMs ?? SYNC_UPDATE_TIMEOUT_MS
  const maxPendingBytes = options.maxPendingBytes ?? MAX_PENDING_BYTES
  const scheduleFrame =
    options.scheduleFrame ??
    (typeof requestAnimationFrame === 'function'
      ? (cb: () => void) => requestAnimationFrame(cb)
      : (cb: () => void) => Number(setTimeout(cb, 16)))
  const cancelFrame =
    options.cancelFrame ??
    (typeof cancelAnimationFrame === 'function'
      ? (id: number) => cancelAnimationFrame(id)
      : (id: number) => clearTimeout(id))

  let pendingChunks: Uint8Array[] = []
  let pendingBytes = 0
  let frameId: number | null = null
  let syncTimer: ReturnType<typeof setTimeout> | null = null
  let inSyncUpdate = false
  let syncMatchIndex = 0
  let disposed = false

  const clearScheduled = (): void => {
    if (frameId !== null) {
      cancelFrame(frameId)
      frameId = null
    }
    if (syncTimer !== null) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
  }

  const flush = (): void => {
    if (disposed) return
    clearScheduled()
    inSyncUpdate = false
    syncMatchIndex = 0
    if (pendingChunks.length === 0) return
    const payload =
      pendingChunks.length === 1
        ? pendingChunks[0]
        : (() => {
            const merged = new Uint8Array(pendingBytes)
            let offset = 0
            for (const chunk of pendingChunks) {
              merged.set(chunk, offset)
              offset += chunk.byteLength
            }
            return merged
          })()
    pendingChunks = []
    pendingBytes = 0
    options.write(payload)
  }

  const scanSyncSequence = (chunk: Uint8Array): void => {
    for (let index = 0; index < chunk.byteLength; index += 1) {
      const byte = chunk[index]
      if (syncMatchIndex === SYNC_PREFIX.length) {
        if (byte === 0x68) inSyncUpdate = true
        else if (byte === 0x6c) inSyncUpdate = false
        syncMatchIndex = byte === 0x1b ? 1 : 0
      } else if (byte === SYNC_PREFIX[syncMatchIndex]) {
        syncMatchIndex += 1
      } else {
        syncMatchIndex = byte === 0x1b ? 1 : 0
      }
    }
  }

  const push = (chunk: Uint8Array): void => {
    if (disposed) return
    pendingChunks.push(chunk)
    pendingBytes += chunk.byteLength
    scanSyncSequence(chunk)

    if (pendingBytes >= maxPendingBytes) {
      flush()
      return
    }

    if (inSyncUpdate) {
      if (frameId !== null) {
        cancelFrame(frameId)
        frameId = null
      }
      if (syncTimer === null) syncTimer = setTimeout(flush, syncTimeoutMs)
      return
    }

    if (syncTimer !== null) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
    if (frameId === null) frameId = scheduleFrame(flush)
  }

  return {
    push,
    flush,
    dispose() {
      disposed = true
      inSyncUpdate = false
      syncMatchIndex = 0
      clearScheduled()
      pendingChunks = []
      pendingBytes = 0
    },
  }
}

export const createTerminalWriteBatcher = createWriteBatcher
