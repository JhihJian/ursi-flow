import { useCallback, useEffect, useRef, useState } from 'react'
import { createTurnBuilder, type Turn, type TurnBuilder } from 'pi-agent-trajectory-viewer'
import type { LineIndex, TrajectoryIndex, TurnIndex } from '../sessions/api'
import type { SessionsApi } from '../sessions/api'

/**
 * 一片要取的字节范围与它覆盖的行。从尾向前切，优先在 turn 边界停；单个 turn 比预算大时
 * 在 turn 内按行切，单行超预算也整行带上，不劈行。与服务端 `review_core::tail_slice` 同口径。
 */
export interface Slice {
  start: number
  end: number
  lines: LineIndex[]
}

export const SLICE_BUDGET = 512 * 1024

export function tailSlice(index: TrajectoryIndex, before: number, budget = SLICE_BUDGET): Slice | null {
  const onBranch = index.lines.filter((l) => l.onBranch)
  // 这次要覆盖的行：start < before 的最后一个分支行往前
  let last = -1
  for (let i = onBranch.length - 1; i >= 0; i--) {
    if (onBranch[i].start < before) { last = i; break }
  }
  if (last < 0) return null
  const end = before
  const picked: LineIndex[] = []
  let bytes = 0
  // 从 last 往前收，收到预算或到头。第一行无论多大都收。
  let i = last
  for (; i >= 0; i--) {
    const l = onBranch[i]
    const lineEnd = i + 1 < onBranch.length ? onBranch[i + 1].start : index.len
    const lb = lineEnd - l.start
    if (picked.length > 0 && bytes + lb > budget) break
    picked.unshift(l)
    bytes += lb
    // 优先在 turn 边界停：已经收过半预算且下一行是另一个 turn，就停在这里
    if (bytes >= budget) break
    if (i > 0 && onBranch[i - 1].turn !== l.turn && bytes >= budget / 2) break
  }
  const first = picked[0]
  // 收到了第一个分支行（onBranch[0]）：start 归 0，把 line 0..first.line-1 全带上
  // （session 头与 turn 0 的 other 行）。下一轮 before=0 自然停止。
  const reachedTop = first === onBranch[0]
  const start = reachedTop ? 0 : first.start
  if (reachedTop && first.line > 0) picked.unshift(...index.lines.slice(0, first.line))
  return { start, end, lines: picked }
}

export type TrajectoryState =
  | { status: 'idle' }
  | { status: 'indexing' }
  | { status: 'loading'; index: TrajectoryIndex; turns: Turn[]; loaded: number; total: number }
  | { status: 'done'; index: TrajectoryIndex; turns: Turn[] }
  | { status: 'error'; message: string }

/**
 * 轨迹页已加载完的 turns 缓存：点击「继续会话」进对话页时直接复用，
 * 不再重跑 /trajectory/index + /trajectory/range，同时通知事件流跳过首帧全量 transcript 回放。
 */
export interface CachedTrajectory {
  sessionId: string
  root: string
  turns: Turn[]
  done: boolean
}

const trajectoryCache = new Map<string, CachedTrajectory>()

export function getCachedTrajectory(sessionId: string | null): CachedTrajectory | null {
  if (!sessionId) return null
  return trajectoryCache.get(sessionId) ?? null
}

export function setCachedTrajectory(entry: CachedTrajectory): void {
  trajectoryCache.set(entry.sessionId, entry)
}

export function clearCachedTrajectory(sessionId?: string): void {
  if (sessionId) trajectoryCache.delete(sessionId)
  else trajectoryCache.clear()
}

/**
 * 在已有历史 turns 末尾合入事件流的增量 JSONL（transcript_append）：
 * 只解析新增行（几百字节），不再对几十 MB 的历史全文重跑 parsePiJsonl。
 */
export function appendTurns(baseTurns: Turn[], appendedJsonl: string): Turn[] {
  const lines = appendedJsonl.split(/\r?\n/).filter((line) => line.trim() !== '')
  if (lines.length === 0) return baseTurns
  const builder = createTurnBuilder(0)
  for (const line of lines) {
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!row || typeof row !== 'object') continue
    builder.push(row as Parameters<typeof builder.push>[0])
  }
  const extra = builder.finish()
  if (extra.length === 0) return baseTurns
  if (baseTurns.length > 0 && extra[0].groups[0]?.title !== 'User') {
    const last = baseTurns[baseTurns.length - 1]
    const mergedLast: Turn = { ...last, groups: [...last.groups, ...extra[0].groups] }
    const rest = extra.slice(1).map((turn, idx) => ({ ...turn, turn: baseTurns.length + idx + 1 }))
    return [...baseTurns.slice(0, -1), mergedLast, ...rest]
  }
  const offset = baseTurns.length
  return [...baseTurns, ...extra.map((turn, idx) => ({ ...turn, turn: offset + idx + 1 }))]
}

/**
 * 文件形态的轨迹：索引先行，尾端优先分页，增量 parse。
 *
 * 打开轨迹页贴底看最新消息，所以从尾向前切。每片到达就 finish 一次给 viewer，
 * viewer 的 ReadingView 懒渲染，前面的 turn 是占位符。全部到完 status 变 done。
 * 流模式（本进程开着运行时）不走这里。
 */
export function useTrajectory(api: SessionsApi, root: string | null, sessionId: string, enabled: boolean, budget = SLICE_BUDGET) {
  const [state, setState] = useState<TrajectoryState>({ status: 'idle' })
  const seq = useRef(0)
  const builderRef = useRef<TurnBuilder | null>(null)

  const load = useCallback(async () => {
    if (!root || !enabled) {
      setState({ status: 'idle' })
      return
    }
    const my = ++seq.current
    setState({ status: 'indexing' })
    try {
      const index = await api.fetchTrajectoryIndex(root, sessionId)
      if (my !== seq.current) return
      const builder = createTurnBuilder(index.turns.length)
      builderRef.current = builder
      let before = index.len
      let loaded = 0
      const total = index.len
      setState({ status: 'loading', index, turns: [], loaded: 0, total })
      while (before > 0) {
        const slice = tailSlice(index, before, budget)
        if (!slice) break
        const bytes = await api.fetchTrajectoryRange(root, sessionId, slice.start, slice.end)
        if (my !== seq.current) return
        // 片内行是文件顺序。按索引只 parse 分支上的行；行字节按 start/end 精确切。
        for (const l of slice.lines) {
          const text = decodeUtf8(bytes.subarray(l.start - slice.start, l.end - slice.start))
          let row: unknown
          try { row = JSON.parse(text) } catch { continue }
          if (!row || typeof row !== 'object') continue
          builder.push(row as Parameters<typeof builder.push>[0], l.turn, l.line)
        }
        before = slice.start
        loaded = total - before
        const finished = builder.finish()
        if (before === 0) {
          setCachedTrajectory({ sessionId, root, turns: finished, done: true })
        }
        setState({ status: before > 0 ? 'loading' : 'done', index, turns: finished, loaded, total })
      }
      if (my === seq.current) {
        const finished = builder.finish()
        setCachedTrajectory({ sessionId, root, turns: finished, done: true })
        setState({ status: 'done', index, turns: finished })
      }
    } catch (failure) {
      if (my === seq.current) setState({ status: 'error', message: failure instanceof Error ? failure.message : String(failure) })
    }
  }, [api, root, sessionId, enabled, budget])

  // 只在会话、根目录或开关真的变了时重新加载。`load` 的引用会因父组件重渲染而变，
  // 那不是重载的理由：加载中被打断会让前几片白拉。
  const key = `${root ?? ''}\n${sessionId}\n${enabled}`
  const keyRef = useRef<string | null>(null)
  useEffect(() => {
    if (keyRef.current === key) return
    keyRef.current = key
    void load()
  }, [key, load])
  useEffect(() => () => { seq.current += 1 }, [sessionId, root, enabled])

  const retry = useCallback(() => { void load() }, [load])
  return { state, retry }
}

/** TextDecoder 比 Buffer.toString 快且不依赖 Node 类型。失败返回空串，调用方 JSON.parse 会跳过。 */
const decoder = new TextDecoder('utf-8', { fatal: false })
function decodeUtf8(bytes: Uint8Array): string {
  try { return decoder.decode(bytes) } catch { return '' }
}

/** 给 stats 与 revision 用的摘要。viewer 的 TrajectoryViewer 只要 turns，但 ThreadHeader 要 stats。 */
interface Cell { kind?: string }
/** 给 header 与 useRevision 用。messages 按 cell 数：toolResult 合进了 tool cell，不单算。 */
export function trajectoryStats(turns: Turn[]) {
  const cells = turns.flatMap((t) => t.groups.flatMap((g) => g.cells)) as Cell[]
  return {
    turns: turns.length,
    tools: cells.filter((c) => c.kind === 'tool').length,
    messages: cells.length,
  }
}

/** 选哪些 turn 的索引给 header 显示。 */
export function lastTurnOf(index: TrajectoryIndex | null): TurnIndex | null {
  if (!index || index.turns.length === 0) return null
  return index.turns[index.turns.length - 1]
}

export type { TrajectoryIndex }
