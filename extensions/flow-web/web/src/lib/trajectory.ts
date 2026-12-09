import { useCallback, useEffect, useRef, useState } from 'react'

export interface LineIndex {
  line: number
  start: number
  end: number
  kind: string
  onBranch: boolean
  turn: number
  at: number | null
}

export interface TurnIndex {
  turn: number
  firstLine: number
  lastLine: number
  start: number
  end: number
  id: string
  at: number | null
}

export interface TrajectoryIndexResponse {
  sessionId: string
  source: 'session' | 'stdout'
  revision: string
  len: number
  lines: LineIndex[]
  turns: TurnIndex[]
}

export interface ToolCallItem {
  name: string
  argsSummary: string
}

export interface TokenUsage {
  input?: number
  output?: number
  cacheRead?: number
  total?: number
}

export type CanonicalStep =
  | {
      kind: 'user'
      id?: string
      at: number | null
      text: string
    }
  | {
      kind: 'assistant'
      id?: string
      at: number | null
      thinking: string[]
      text: string[]
      toolCalls: ToolCallItem[]
      model?: string
      tokens?: TokenUsage
    }
  | {
      kind: 'tool_result'
      id?: string
      at: number | null
      toolName: string
      isError: boolean
      preview: string
      totalChars: number
    }
  | {
      kind: 'system'
      id?: string
      at: number | null
      label: string
      text: string
    }

export interface CanonicalTurn {
  turn: number
  at: number | null
  steps: CanonicalStep[]
}

const CHUNK_BUDGET = 512 * 1024
const TOOL_PREVIEW_LIMIT = 4000

function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const rec = args as Record<string, unknown>
  const primary =
    rec.path ?? rec.command ?? rec.query ?? rec.url ?? rec.file_path ?? rec.pattern
  const raw = typeof primary === 'string' ? primary : JSON.stringify(args)
  return raw.length > 120 ? `${raw.slice(0, 117)}...` : raw
}

function extractTextBlocks(content: unknown): string[] {
  if (typeof content === 'string') return content ? [content] : []
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const block = item as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      out.push(block.text)
    }
  }
  return out
}

export function parsePiRowToStep(
  raw: string,
  fallbackAt: number | null,
): CanonicalStep | null {
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }

  const id = typeof obj.id === 'string' ? obj.id : undefined
  const type = obj.type

  if (type === 'compaction') {
    const summary = typeof obj.summary === 'string' ? obj.summary : ''
    return {
      kind: 'system',
      id,
      at: fallbackAt,
      label: '上下文压缩 (compaction)',
      text: summary,
    }
  }

  if (type === 'model_change') {
    const provider = typeof obj.provider === 'string' ? obj.provider : ''
    const modelId = typeof obj.modelId === 'string' ? obj.modelId : ''
    return {
      kind: 'system',
      id,
      at: fallbackAt,
      label: '模型切换',
      text: [provider, modelId].filter(Boolean).join('/'),
    }
  }

  if ((type === 'message' || type === 'message_end') && obj.message && typeof obj.message === 'object') {
    const msg = obj.message as Record<string, unknown>
    const role = msg.role
    if (role === 'user') {
      const text = extractTextBlocks(msg.content).join('\n\n')
      return { kind: 'user', id, at: fallbackAt, text }
    }
    if (role === 'assistant') {
      const thinking: string[] = []
      const text: string[] = []
      const toolCalls: ToolCallItem[] = []
      if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (!item || typeof item !== 'object') continue
          const block = item as Record<string, unknown>
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
            thinking.push(block.thinking)
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
            text.push(block.text)
          } else if (block.type === 'toolCall' && typeof block.name === 'string') {
            toolCalls.push({
              name: block.name,
              argsSummary: summarizeArgs(block.arguments),
            })
          }
        }
      } else if (typeof msg.content === 'string' && msg.content) {
        text.push(msg.content)
      }
      const usage = msg.usage && typeof msg.usage === 'object' ? (msg.usage as Record<string, unknown>) : null
      const tokens: TokenUsage | undefined = usage
        ? {
            input: typeof usage.input === 'number' ? usage.input : undefined,
            output: typeof usage.output === 'number' ? usage.output : undefined,
            cacheRead: typeof usage.cacheRead === 'number' ? usage.cacheRead : undefined,
            total: typeof usage.totalTokens === 'number' ? usage.totalTokens : undefined,
          }
        : undefined
      return {
        kind: 'assistant',
        id,
        at: fallbackAt,
        thinking,
        text,
        toolCalls,
        model: typeof msg.model === 'string' ? msg.model : undefined,
        tokens,
      }
    }
    if (role === 'toolResult') {
      const full = extractTextBlocks(msg.content).join('\n')
      const preview =
        full.length > TOOL_PREVIEW_LIMIT ? `${full.slice(0, TOOL_PREVIEW_LIMIT)}\n...（已截断）` : full
      return {
        kind: 'tool_result',
        id,
        at: fallbackAt,
        toolName: typeof msg.toolName === 'string' ? msg.toolName : 'tool',
        isError: msg.isError === true,
        preview,
        totalChars: full.length,
      }
    }
    if (role === 'system') {
      return {
        kind: 'system',
        id,
        at: fallbackAt,
        label: 'system',
        text: extractTextBlocks(msg.content).join('\n'),
      }
    }
  }

  return null
}

function tailSlice(index: TrajectoryIndexResponse, beforeByte: number): { start: number; end: number } | null {
  if (beforeByte <= 0) return null
  const onBranch = index.lines.filter((l) => l.onBranch && l.end <= beforeByte && l.kind !== 'header')
  if (onBranch.length === 0) return null

  const end = onBranch[onBranch.length - 1].end
  let start = onBranch[onBranch.length - 1].start

  // Walk backward by turns until >= CHUNK_BUDGET/2 or start of file
  let i = onBranch.length - 1
  while (i >= 0) {
    const turn = onBranch[i].turn
    let j = i
    while (j > 0 && onBranch[j - 1].turn === turn) j--
    const candidateStart = onBranch[j].start
    if (end - candidateStart > CHUNK_BUDGET && i < onBranch.length - 1) {
      break
    }
    start = candidateStart
    i = j - 1
    if (end - start >= CHUNK_BUDGET / 2) break
  }

  return { start, end }
}

export function useExternalTrajectory(params: {
  apiBaseUrl: string
  runtimeDir: string
  runId: string
  stepId: string | undefined
  sessionId: string | undefined
  sessionDir: string | undefined
  logDir: string | undefined
}) {
  const [index, setIndex] = useState<TrajectoryIndexResponse | null>(null)
  const [turns, setTurns] = useState<CanonicalTurn[]>([])
  const [loadedFrom, setLoadedFrom] = useState<number>(0)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const loadedFromRef = useRef<number>(0)

  const buildQuery = useCallback(
    (extra: Record<string, string | number | undefined>) => {
      const qs = new URLSearchParams()
      qs.set('runtimeDir', params.runtimeDir)
      qs.set('runId', params.runId)
      if (params.stepId) qs.set('stepId', params.stepId)
      if (params.sessionId) qs.set('sessionId', params.sessionId)
      if (params.sessionDir) qs.set('sessionDir', params.sessionDir)
      if (params.logDir) qs.set('logDir', params.logDir)
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined) qs.set(k, String(v))
      }
      return qs.toString()
    },
    [params.runtimeDir, params.runId, params.stepId, params.sessionId, params.sessionDir, params.logDir],
  )

  const fetchSlice = useCallback(
    async (idx: TrajectoryIndexResponse, slice: { start: number; end: number }) => {
      const res = await fetch(
        `${params.apiBaseUrl}/external/trajectory/range?${buildQuery({ start: slice.start, end: slice.end })}`,
      )
      if (!res.ok) throw new Error(`读取轨迹片段失败 (HTTP ${res.status})`)
      const buf = new Uint8Array(await res.arrayBuffer())
      const decoder = new TextDecoder('utf-8')

      const relevantLines = idx.lines.filter(
        (l) => l.onBranch && l.kind !== 'header' && l.start >= slice.start && l.end <= slice.end,
      )
      const grouped = new Map<number, CanonicalTurn>()
      for (const line of relevantLines) {
        const raw = decoder.decode(buf.subarray(line.start - slice.start, line.end - slice.start)).trim()
        if (!raw) continue
        const step = parsePiRowToStep(raw, line.at)
        if (!step) continue
        let turnObj = grouped.get(line.turn)
        if (!turnObj) {
          const turnMeta = idx.turns.find((t) => t.turn === line.turn)
          turnObj = {
            turn: line.turn,
            at: turnMeta?.at ?? line.at,
            steps: [],
          }
          grouped.set(line.turn, turnObj)
        }
        turnObj.steps.push(step)
      }
      return [...grouped.values()].sort((a, b) => a.turn - b.turn)
    },
    [params.apiBaseUrl, buildQuery],
  )

  useEffect(() => {
    if (!params.stepId && !params.sessionId) {
      setIndex(null)
      setTurns([])
      setError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    setTurns([])
    setIndex(null)

    void (async () => {
      try {
        const res = await fetch(`${params.apiBaseUrl}/external/trajectory/index?${buildQuery({})}`)
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
          throw new Error(body?.error?.message ?? `加载轨迹索引失败 (HTTP ${res.status})`)
        }
        const idx = (await res.json()) as TrajectoryIndexResponse
        if (cancelled) return
        setIndex(idx)

        const slice = tailSlice(idx, idx.len)
        if (!slice) {
          loadedFromRef.current = 0
          setLoadedFrom(0)
          setTurns([])
          return
        }
        const loaded = await fetchSlice(idx, slice)
        if (cancelled) return
        loadedFromRef.current = slice.start
        setLoadedFrom(slice.start)
        setTurns(loaded)
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [params.apiBaseUrl, params.stepId, params.sessionId, buildQuery, fetchSlice])

  const loadEarlier = useCallback(async () => {
    if (!index || loadingMore || loadedFromRef.current <= 0) return
    const slice = tailSlice(index, loadedFromRef.current)
    if (!slice) return
    setLoadingMore(true)
    try {
      const older = await fetchSlice(index, slice)
      loadedFromRef.current = slice.start
      setLoadedFrom(slice.start)
      setTurns((prev) => {
        const byTurn = new Map<number, CanonicalTurn>()
        for (const t of [...older, ...prev]) {
          const existing = byTurn.get(t.turn)
          if (existing) {
            existing.steps = [...existing.steps, ...t.steps]
          } else {
            byTurn.set(t.turn, { ...t, steps: [...t.steps] })
          }
        }
        return [...byTurn.values()].sort((a, b) => a.turn - b.turn)
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingMore(false)
    }
  }, [index, loadingMore, fetchSlice])

  const hasMore = Boolean(
    index && loadedFrom > 0 && index.lines.some((l) => l.onBranch && l.kind !== 'header' && l.end <= loadedFrom),
  )

  return { index, turns, loading, loadingMore, hasMore, error, loadEarlier }
}
