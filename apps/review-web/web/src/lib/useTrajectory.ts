import { useCallback, useEffect, useRef, useState } from 'react'
import type { Api, LineIndex, TrajectoryIndex } from '../api'

export interface Slice {
  start: number
  end: number
  lines: LineIndex[]
}

export const SLICE_BUDGET = 512 * 1024
const TOOL_PREVIEW_MAX = 4000

export interface CanonicalToolCall {
  name: string
  argsSummary?: string
}

export interface CanonicalStepTokens {
  input: number
  output: number
  cacheRead: number
  total: number
}

export type CanonicalStep =
  | {
      kind: 'user'
      line: number
      turn: number
      at: number | null
      text: string
    }
  | {
      kind: 'assistant'
      line: number
      turn: number
      at: number | null
      model?: string
      thinking?: string
      text?: string
      toolCalls: CanonicalToolCall[]
      tokens?: CanonicalStepTokens
    }
  | {
      kind: 'tool_result'
      line: number
      turn: number
      at: number | null
      toolName?: string
      isError?: boolean
      preview: string
      totalChars: number
    }
  | {
      kind: 'system' | 'error'
      line: number
      turn: number
      at: number | null
      label: string
      text: string
    }

export interface CanonicalTurn {
  turn: number
  at: number | null
  steps: CanonicalStep[]
}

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

function summarizeArgs(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const obj = args as Record<string, unknown>
  for (const key of ['path', 'Path', 'AbsolutePath', 'CommandLine', 'command', 'query', 'toolSummary', 'url']) {
    const v = obj[key]
    if (typeof v === 'string' && v.trim()) {
      const flat = v.trim().replace(/\s+/g, ' ')
      return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat
    }
  }
  try {
    const raw = JSON.stringify(obj)
    if (raw === '{}') return undefined
    return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw
  } catch {
    return undefined
  }
}

function previewText(raw: string): { preview: string; totalChars: number } {
  const totalChars = raw.length
  const preview = totalChars > TOOL_PREVIEW_MAX ? `${raw.slice(0, TOOL_PREVIEW_MAX)}\n…（已截断，共 ${totalChars} 字符）` : raw
  return { preview, totalChars }
}

function extractPiText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const b of content) {
    if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text') {
      const t = (b as { text?: unknown }).text
      if (typeof t === 'string' && t) parts.push(t)
    }
  }
  return parts.join('\n')
}

function parsePiRowToStep(row: Record<string, unknown>, meta: LineIndex): CanonicalStep | null {
  const entryType = typeof row.type === 'string' ? row.type : ''
  if (entryType === 'compaction') {
    const summary = typeof row.summary === 'string' ? row.summary : ''
    return summary
      ? { kind: 'system', line: meta.line, turn: meta.turn, at: meta.at, label: 'compaction', text: summary }
      : null
  }
  if (entryType === 'model_change') {
    const provider = typeof row.provider === 'string' ? row.provider : ''
    const modelId = typeof row.modelId === 'string' ? row.modelId : ''
    const text = [provider, modelId].filter(Boolean).join('/')
    return text ? { kind: 'system', line: meta.line, turn: meta.turn, at: meta.at, label: 'model', text } : null
  }
  if (entryType !== 'message' || !row.message || typeof row.message !== 'object') return null

  const msg = row.message as Record<string, unknown>
  const role = typeof msg.role === 'string' ? msg.role : ''

  if (role === 'user') {
    const text = extractPiText(msg.content).trim()
    return text ? { kind: 'user', line: meta.line, turn: meta.turn, at: meta.at, text } : null
  }

  if (role === 'assistant') {
    const thinkingParts: string[] = []
    const textParts: string[] = []
    const toolCalls: CanonicalToolCall[] = []
    if (Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (!b || typeof b !== 'object') continue
        const block = b as Record<string, unknown>
        if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
          thinkingParts.push(block.thinking)
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          textParts.push(block.text)
        } else if (block.type === 'toolCall' && typeof block.name === 'string') {
          toolCalls.push({ name: block.name, argsSummary: summarizeArgs(block.arguments) })
        }
      }
    }
    let tokens: CanonicalStepTokens | undefined
    if (msg.usage && typeof msg.usage === 'object') {
      const u = msg.usage as Record<string, unknown>
      const input = typeof u.input === 'number' ? u.input : 0
      const output = typeof u.output === 'number' ? u.output : 0
      const cacheRead = typeof u.cacheRead === 'number' ? u.cacheRead : 0
      const total = typeof u.totalTokens === 'number' ? u.totalTokens : input + output + cacheRead
      if (total > 0) tokens = { input, output, cacheRead, total }
    }
    const thinking = thinkingParts.join('\n').trim() || undefined
    const text = textParts.join('\n').trim() || undefined
    if (!thinking && !text && toolCalls.length === 0) return null
    return {
      kind: 'assistant',
      line: meta.line,
      turn: meta.turn,
      at: meta.at,
      model: typeof msg.model === 'string' ? msg.model : undefined,
      thinking,
      text,
      toolCalls,
      tokens,
    }
  }

  if (role === 'toolResult') {
    const raw = extractPiText(msg.content)
    const { preview, totalChars } = previewText(raw)
    return {
      kind: 'tool_result',
      line: meta.line,
      turn: meta.turn,
      at: meta.at,
      toolName: typeof msg.toolName === 'string' ? msg.toolName : undefined,
      isError: Boolean(msg.isError),
      preview,
      totalChars,
    }
  }

  if (role === 'system') {
    const text = extractPiText(msg.content).trim()
    return text ? { kind: 'system', line: meta.line, turn: meta.turn, at: meta.at, label: 'system', text } : null
  }

  return null
}

function stripUserRequestWrapper(raw: string): string {
  const trimmed = raw.trim()
  const start = trimmed.indexOf('<USER_REQUEST>')
  if (start === -1) return trimmed
  const after = trimmed.slice(start + '<USER_REQUEST>'.length)
  const end = after.lastIndexOf('</USER_REQUEST>')
  return (end === -1 ? after : after.slice(0, end)).trim()
}

function parseAgyRowToStep(row: Record<string, unknown>, meta: LineIndex): CanonicalStep | null {
  const kind = typeof row.type === 'string' ? row.type : ''

  if (kind === 'USER_INPUT') {
    const raw = typeof row.content === 'string' ? row.content : ''
    const text = stripUserRequestWrapper(raw)
    return text ? { kind: 'user', line: meta.line, turn: meta.turn, at: meta.at, text } : null
  }

  if (kind === 'PLANNER_RESPONSE') {
    const thinking = typeof row.thinking === 'string' && row.thinking.trim() ? row.thinking.trim() : undefined
    const text = typeof row.content === 'string' && row.content.trim() ? row.content.trim() : undefined
    const toolCalls: CanonicalToolCall[] = []
    if (Array.isArray(row.tool_calls)) {
      for (const tc of row.tool_calls) {
        if (tc && typeof tc === 'object') {
          const obj = tc as Record<string, unknown>
          if (typeof obj.name === 'string') {
            toolCalls.push({ name: obj.name, argsSummary: summarizeArgs(obj.args) })
          }
        }
      }
    }
    const input = typeof row.input_tokens === 'number' ? row.input_tokens : 0
    const output = typeof row.output_tokens === 'number' ? row.output_tokens : 0
    const cacheRead = typeof row.cache_read_tokens === 'number' ? row.cache_read_tokens : 0
    const total = input + output + cacheRead
    const tokens = total > 0 ? { input, output, cacheRead, total } : undefined
    if (!thinking && !text && toolCalls.length === 0) return null
    return {
      kind: 'assistant',
      line: meta.line,
      turn: meta.turn,
      at: meta.at,
      model: typeof row.model === 'string' ? row.model : undefined,
      thinking,
      text,
      toolCalls,
      tokens,
    }
  }

  if (kind === 'GENERIC') {
    const raw =
      typeof row.content === 'string'
        ? row.content
        : typeof row.error === 'string'
          ? row.error
          : ''
    if (!raw.trim()) return null
    const { preview, totalChars } = previewText(raw)
    return {
      kind: 'tool_result',
      line: meta.line,
      turn: meta.turn,
      at: meta.at,
      isError: Boolean(row.error),
      preview,
      totalChars,
    }
  }

  if (kind === 'ERROR_MESSAGE') {
    const err = typeof row.error === 'string' ? row.error : 'error'
    return { kind: 'error', line: meta.line, turn: meta.turn, at: meta.at, label: 'error', text: err }
  }

  if (kind === 'SYSTEM_MESSAGE') {
    const text = typeof row.content === 'string' ? row.content.trim() : ''
    return text ? { kind: 'system', line: meta.line, turn: meta.turn, at: meta.at, label: 'system', text } : null
  }

  return null
}

function groupIntoTurns(steps: CanonicalStep[]): CanonicalTurn[] {
  const turns: CanonicalTurn[] = []
  let current: CanonicalTurn | null = null
  for (const step of steps) {
    if (!current || current.turn !== step.turn) {
      current = { turn: step.turn, at: step.at, steps: [] }
      turns.push(current)
    }
    if (current.at === null && step.at !== null) current.at = step.at
    current.steps.push(step)
  }
  return turns
}

export type TrajectoryState =
  | { status: 'idle' }
  | { status: 'indexing' }
  | { status: 'loading'; turns: CanonicalTurn[]; loaded: number; total: number }
  | { status: 'done'; turns: CanonicalTurn[] }
  | { status: 'error'; message: string }

const decoder = new TextDecoder('utf-8', { fatal: false })
function decodeUtf8(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes)
  } catch {
    return ''
  }
}

/** 尾端优先分页加载完整轨迹，统一投影为通用 CanonicalStep / CanonicalTurn。 */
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
      let before = index.len
      const total = index.len
      let accumulatedSteps: CanonicalStep[] = []
      setState({ status: 'loading', turns: [], loaded: 0, total })

      while (before > 0) {
        const slice = tailSlice(index, before, budget)
        if (!slice) break
        const bytes = await api.trajectoryRange(sessionId, slice.start, slice.end)
        if (my !== seq.current) return
        const sliceSteps: CanonicalStep[] = []
        for (const l of slice.lines) {
          const text = decodeUtf8(bytes.subarray(l.start - slice.start, l.end - slice.start))
          let row: unknown
          try {
            row = JSON.parse(text)
          } catch {
            continue
          }
          if (!row || typeof row !== 'object') continue
          const obj = row as Record<string, unknown>
          const step = index.agent === 'agy' ? parseAgyRowToStep(obj, l) : parsePiRowToStep(obj, l)
          if (step) sliceSteps.push(step)
        }
        accumulatedSteps = [...sliceSteps, ...accumulatedSteps]
        before = slice.start
        const turns = groupIntoTurns(accumulatedSteps)
        setState(
          before > 0
            ? { status: 'loading', turns, loaded: total - before, total }
            : { status: 'done', turns },
        )
      }
      if (total === 0) setState({ status: 'done', turns: [] })
    } catch (error) {
      if (my !== seq.current) return
      setState({ status: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }, [api, sessionId, enabled, budget])

  useEffect(() => {
    void load()
  }, [load])

  return { state, reload: load }
}
