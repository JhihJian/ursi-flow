import { useCallback, useEffect, useRef, useState } from 'react'
import { createTurnBuilder, type Turn } from 'pi-agent-trajectory-viewer'
import type { Api, LineIndex, TrajectoryIndex } from '../api'

export interface Slice {
  start: number
  end: number
  lines: LineIndex[]
}

export const SLICE_BUDGET = 512 * 1024

/** 从尾向前按预算切片，优先停在 turn 边界；到文件头时补齐 turn 0 前的 header/other 行。 */
export function tailSlice(index: TrajectoryIndex, before: number, budget = SLICE_BUDGET): Slice | null {
  const onBranch = index.lines.filter((l) => l.onBranch)
  let last = -1
  for (let i = onBranch.length - 1; i >= 0; i--) {
    if (onBranch[i].start < before) {
      last = i
      break
    }
  }
  if (last < 0) return null
  const end = before
  const picked: LineIndex[] = []
  let bytes = 0
  for (let i = last; i >= 0; i--) {
    const l = onBranch[i]
    const lineEnd = i + 1 < onBranch.length ? onBranch[i + 1].start : index.len
    const lb = lineEnd - l.start
    if (picked.length > 0 && bytes + lb > budget) break
    picked.unshift(l)
    bytes += lb
    if (bytes >= budget) break
    if (i > 0 && onBranch[i - 1].turn !== l.turn && bytes >= budget / 2) break
  }
  const first = picked[0]
  const reachedTop = first === onBranch[0]
  const start = reachedTop ? 0 : first.start
  if (reachedTop && first.line > 0) picked.unshift(...index.lines.slice(0, first.line))
  return { start, end, lines: picked }
}

export type TrajectoryState =
  | { status: 'idle' }
  | { status: 'indexing' }
  | { status: 'loading'; turns: Turn[]; loaded: number; total: number }
  | { status: 'done'; turns: Turn[] }
  | { status: 'error'; message: string }

const decoder = new TextDecoder('utf-8', { fatal: false })
function decodeUtf8(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes)
  } catch {
    return ''
  }
}

/** 尾端优先分页加载完整轨迹：仅在启用且选中会话时触发。 */
export function useTrajectory(api: Api, sessionId: string | null, enabled: boolean, budget = SLICE_BUDGET) {
  const [state, setState] = useState<TrajectoryState>({ status: 'idle' })
  const seq = useRef(0)

  const load = useCallback(async () => {
    if (!sessionId || !enabled) {
      setState({ status: 'idle' })
      return
    }
    const my = ++seq.current
    setState({ status: 'indexing' })
    try {
      const index = await api.trajectoryIndex(sessionId)
      if (my !== seq.current) return
      const builder = createTurnBuilder(index.turns.length)
      let before = index.len
      const total = index.len
      setState({ status: 'loading', turns: [], loaded: 0, total })
      while (before > 0) {
        const slice = tailSlice(index, before, budget)
        if (!slice) break
        const bytes = await api.trajectoryRange(sessionId, slice.start, slice.end)
        if (my !== seq.current) return
        for (const l of slice.lines) {
          const text = decodeUtf8(bytes.subarray(l.start - slice.start, l.end - slice.start))
          let row: unknown
          try {
            row = JSON.parse(text)
          } catch {
            continue
          }
          if (!row || typeof row !== 'object') continue
          builder.push(row as Parameters<typeof builder.push>[0], l.turn, l.line)
        }
        before = slice.start
        const finished = builder.finish()
        setState(
          before > 0
            ? { status: 'loading', turns: finished, loaded: total - before, total }
            : { status: 'done', turns: finished },
        )
      }
      if (my === seq.current) {
        setState({ status: 'done', turns: builder.finish() })
      }
    } catch (failure) {
      if (my === seq.current) {
        setState({ status: 'error', message: failure instanceof Error ? failure.message : String(failure) })
      }
    }
  }, [api, sessionId, enabled, budget])

  useEffect(() => {
    void load()
    return () => {
      seq.current += 1
    }
  }, [load])

  return { state, reload: load }
}
