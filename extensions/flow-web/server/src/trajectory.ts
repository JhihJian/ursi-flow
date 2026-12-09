import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

export type TrajectoryLineKind =
  | 'header'
  | 'user'
  | 'assistant'
  | 'tool_result'
  | 'compaction'
  | 'label'
  | 'other'

export interface LineIndex {
  line: number
  start: number
  end: number
  kind: TrajectoryLineKind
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

function sanitizeFilePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_')
}

async function readHead(filePath: string, maxBytes = 4096): Promise<string> {
  const fh = await open(filePath, 'r').catch(() => null)
  if (!fh) return ''
  try {
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    await fh.close().catch(() => {})
  }
}

export async function resolvePiTrajectoryFile(options: {
  runId: string
  stepId: string
  sessionId?: string
  sessionDir?: string
  logDir?: string
}): Promise<{ filePath: string; sessionId: string; source: 'session' | 'stdout' } | null> {
  if (options.sessionDir && options.sessionId) {
    const entries = await readdir(options.sessionDir, { withFileTypes: true }).catch(() => [])
    const jsonlFiles = entries
      .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
      .map((e) => e.name)
    // Prefer filename match first (<timestamp>_<sessionId>.jsonl)
    const byName = jsonlFiles.find((name) => name.includes(options.sessionId!))
    if (byName) {
      return {
        filePath: join(options.sessionDir, byName),
        sessionId: options.sessionId,
        source: 'session',
      }
    }
    // Fallback: inspect header line of each session file
    for (const name of jsonlFiles) {
      const full = join(options.sessionDir, name)
      const head = await readHead(full)
      const firstLine = head.split(/\r?\n/, 1)[0]?.trim()
      if (!firstLine?.startsWith('{')) continue
      try {
        const parsed = JSON.parse(firstLine) as Record<string, unknown>
        if (parsed.type === 'session' && parsed.id === options.sessionId) {
          return { filePath: full, sessionId: options.sessionId, source: 'session' }
        }
      } catch {
        // ignore
      }
    }
  }

  if (options.logDir && options.runId && options.stepId) {
    const logFile = join(
      options.logDir,
      `${sanitizeFilePart(options.runId)}-${sanitizeFilePart(options.stepId)}.stdout.jsonl`,
    )
    const st = await stat(logFile).catch(() => null)
    if (st?.isFile()) {
      return {
        filePath: logFile,
        sessionId: options.sessionId || `${options.runId}:${options.stepId}`,
        source: 'stdout',
      }
    }
  }

  return null
}

function classifyRow(obj: Record<string, unknown>): {
  kind: TrajectoryLineKind
  id?: string
  parentId?: string | null
  at: number | null
} {
  const atRaw =
    typeof obj.timestamp === 'string'
      ? obj.timestamp
      : isRecord(obj.message) && typeof obj.message.timestamp === 'number'
        ? obj.message.timestamp
        : null
  const at =
    typeof atRaw === 'number'
      ? atRaw
      : typeof atRaw === 'string'
        ? Number.isFinite(Date.parse(atRaw))
          ? Date.parse(atRaw)
          : null
        : null

  const id = typeof obj.id === 'string' ? obj.id : undefined
  const parentId =
    obj.parentId === null
      ? null
      : typeof obj.parentId === 'string'
        ? obj.parentId
        : undefined

  const type = obj.type
  if (type === 'session') return { kind: 'header', id, parentId, at }
  if (type === 'compaction') return { kind: 'compaction', id, parentId, at }
  if (type === 'label') return { kind: 'label', id, parentId, at }

  // Standard Pi session file: { type: 'message', message: { role } }
  // Pi --mode json stdout stream: { type: 'message_end', message: { role } }
  if ((type === 'message' || type === 'message_end') && isRecord(obj.message)) {
    const role = obj.message.role
    if (role === 'user') return { kind: 'user', id, parentId, at }
    if (role === 'assistant') return { kind: 'assistant', id, parentId, at }
    if (role === 'toolResult') return { kind: 'tool_result', id, parentId, at }
    return { kind: 'other', id, parentId, at }
  }

  // Skip noisy streaming deltas in stdout.jsonl if present
  if (
    type === 'message_update' ||
    type === 'message_start' ||
    type === 'turn_start' ||
    type === 'turn_end' ||
    type === 'agent_start' ||
    type === 'agent_end' ||
    type === 'tool_execution_start' ||
    type === 'tool_execution_update' ||
    type === 'tool_execution_end'
  ) {
    return { kind: 'other', id, parentId, at }
  }

  return { kind: 'other', id, parentId, at }
}

export async function buildTrajectoryIndex(
  filePath: string,
  sessionId: string,
  source: 'session' | 'stdout',
): Promise<TrajectoryIndexResponse> {
  const st = await stat(filePath)
  const revision = `${Math.trunc(st.mtimeMs)}.${st.size}`
  const fh = await open(filePath, 'r')
  let buf: Buffer
  try {
    buf = await fh.readFile()
  } finally {
    await fh.close().catch(() => {})
  }

  const rawRows: Array<{
    line: number
    start: number
    end: number
    kind: TrajectoryLineKind
    id?: string
    parentId?: string | null
    at: number | null
    isStdoutDelta: boolean
  }> = []

  let pos = 0
  let lineNo = 0
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos)
    if (nl === -1) break // drop incomplete trailing line
    let end = nl
    if (end > pos && buf[end - 1] === 0x0d) end -= 1
    const slice = buf.subarray(pos, end).toString('utf8').trim()
    const currentLine = lineNo++
    const lineStart = pos
    const lineEnd = nl + 1
    pos = lineEnd

    if (!slice.startsWith('{')) continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(slice) as Record<string, unknown>
    } catch {
      continue
    }

    const meta = classifyRow(parsed)
    const isStdoutDelta =
      source === 'stdout' &&
      parsed.type !== 'session' &&
      parsed.type !== 'message' &&
      parsed.type !== 'message_end' &&
      parsed.type !== 'compaction' &&
      parsed.type !== 'model_change'
    rawRows.push({
      line: currentLine,
      start: lineStart,
      end: lineEnd,
      kind: meta.kind,
      id: meta.id,
      parentId: meta.parentId,
      at: meta.at,
      isStdoutDelta,
    })
  }

  // Mainline branch selection (mirrors review-web core/src/branch.rs)
  const byId = new Map<string, number>()
  let lastLeafIdx = -1
  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i]
    if (row.id) {
      byId.set(row.id, i)
      if (row.kind !== 'label') lastLeafIdx = i
    }
  }

  const onBranchSet = new Set<number>()
  if (lastLeafIdx !== -1) {
    const visited = new Set<number>()
    let cur: number | undefined = lastLeafIdx
    while (cur !== undefined && !visited.has(cur)) {
      visited.add(cur)
      onBranchSet.add(cur)
      const pid: string | null | undefined = rawRows[cur].parentId
      cur = typeof pid === 'string' ? byId.get(pid) : undefined
    }
  }

  const lines: LineIndex[] = []
  const turns: TurnIndex[] = []
  let currentTurn = 0
  let openTurn: TurnIndex | null = null

  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i]
    const onBranch =
      !r.isStdoutDelta && (r.id === undefined ? true : onBranchSet.has(i))

    if (onBranch && r.kind === 'user') {
      if (openTurn) turns.push(openTurn)
      currentTurn += 1
      openTurn = {
        turn: currentTurn,
        firstLine: r.line,
        lastLine: r.line,
        start: r.start,
        end: r.end,
        id: r.id ?? `turn-${currentTurn}`,
        at: r.at,
      }
    } else if (onBranch && openTurn) {
      openTurn.lastLine = r.line
      openTurn.end = r.end
    }

    lines.push({
      line: r.line,
      start: r.start,
      end: r.end,
      kind: r.kind,
      onBranch,
      turn: currentTurn,
      at: r.at,
    })
  }
  if (openTurn) turns.push(openTurn)

  return {
    sessionId,
    source,
    revision,
    len: buf.length,
    lines,
    turns,
  }
}

export async function readTrajectoryRange(
  filePath: string,
  start: number,
  end: number,
): Promise<{ total: number; start: number; end: number; data: Buffer } | { total: number; outOfRange: true }> {
  const st = await stat(filePath)
  const total = st.size
  if (!Number.isFinite(start) || start < 0 || start >= total) {
    return { total, outOfRange: true }
  }
  const clampedEnd = Math.min(total, Math.max(start, Number.isFinite(end) ? end : total))
  const length = clampedEnd - start
  const data = Buffer.alloc(length)
  if (length > 0) {
    const fh = await open(filePath, 'r')
    try {
      await fh.read(data, 0, length, start)
    } finally {
      await fh.close().catch(() => {})
    }
  }
  return { total, start, end: clampedEnd, data }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
