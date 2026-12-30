import {
  FIXED_SECTIONS,
  WORKLOG_STATUSES,
  type CheckIssue,
  type OutlineMeta,
  type OutlineSection,
  type ParsedDirName,
  type ParsedOutline,
  type TimelineEntry,
  type WorklogStatus,
} from './types.ts'

const DATE_COMPACT_RE = /^(\d{4})(\d{2})(\d{2})$/
const DATE_DASH_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const PROJECT_RE = /^[a-zA-Z][a-zA-Z0-9_.]*$/
const H2_RE = /^##\s+(.+?)\s*$/
const TIMELINE_LINE_RE = /^\s*[-*]\s+(?:\*\*)?(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?(?:\*\*)?\s*(?:[:：-]\s*)?(.+)$/

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const dt = new Date(Date.UTC(year, month - 1, day))
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  )
}

export function compactToIsoDate(raw: string): string | undefined {
  const m = DATE_COMPACT_RE.exec(raw)
  if (!m) return undefined
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (!isValidCalendarDate(year, month, day)) return undefined
  return `${m[1]}-${m[2]}-${m[3]}`
}

export function normalizeDateString(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (DATE_COMPACT_RE.test(trimmed)) return compactToIsoDate(trimmed)
  const m = DATE_DASH_RE.exec(trimmed)
  if (!m) return undefined
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (!isValidCalendarDate(year, month, day)) return undefined
  return trimmed
}

export function todayCompact(date: Date = new Date()): string {
  const y = String(date.getFullYear())
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}${m}${d}`
}

export function todayIso(date: Date = new Date()): string {
  const y = String(date.getFullYear())
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function nowTimeHm(date: Date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/**
 * 解析目录名：开始日期[-可选工作项目]-简短工作主题[-结束日期]
 * 示例：
 * - 20261230-ursiflow-工作日报web开发
 * - 20261230-ursiflow-工作日报web开发-20261231
 * - 20261230-环境排查
 */
export function parseDirName(raw: string): ParsedDirName {
  const parts = raw.split('-')
  if (parts.length < 2) {
    return { raw, valid: false, topic: raw }
  }

  const startDate = compactToIsoDate(parts[0])
  if (!startDate) {
    return { raw, valid: false, topic: raw }
  }

  let endIndex = parts.length
  let endDate: string | undefined
  if (parts.length >= 3) {
    const maybeEnd = compactToIsoDate(parts[parts.length - 1])
    if (maybeEnd) {
      endDate = maybeEnd
      endIndex = parts.length - 1
    }
  }

  const middle = parts.slice(1, endIndex).filter((s) => s.length > 0)
  if (middle.length === 0) {
    return { raw, valid: false, startDate, endDate, topic: '' }
  }

  let project: string | undefined
  let topicParts = middle
  if (middle.length >= 2 && PROJECT_RE.test(middle[0])) {
    project = middle[0]
    topicParts = middle.slice(1)
  }

  const topic = topicParts.join('-').trim()
  if (!topic) {
    return { raw, valid: false, startDate, endDate, project, topic: '' }
  }

  return {
    raw,
    valid: true,
    startDate,
    endDate,
    project,
    topic,
  }
}

export function buildDirName(params: {
  start: string
  project?: string
  topic: string
  end?: string
}): string {
  const startCompact = params.start.replaceAll('-', '')
  const parts = [startCompact]
  if (params.project?.trim()) parts.push(params.project.trim())
  parts.push(params.topic.trim().replaceAll('/', '-'))
  if (params.end?.trim()) parts.push(params.end.trim().replaceAll('-', ''))
  return parts.join('-')
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function isWorklogStatus(value: string | undefined): value is WorklogStatus {
  return value !== undefined && (WORKLOG_STATUSES as readonly string[]).includes(value)
}

export function parseFrontmatter(raw: string): {
  meta: OutlineMeta
  body: string
  bodyStartLine: number
} {
  const normalized = raw.replace(/\r\n/g, '\n')
  const meta: OutlineMeta = { extra: {} }

  if (!normalized.startsWith('---\n')) {
    return { meta, body: normalized, bodyStartLine: 1 }
  }

  const endMarker = normalized.indexOf('\n---', 4)
  if (endMarker === -1) {
    return { meta, body: normalized, bodyStartLine: 1 }
  }

  const fmBlock = normalized.slice(4, endMarker)
  const afterMarker = normalized.indexOf('\n', endMarker + 4)
  const body = afterMarker === -1 ? '' : normalized.slice(afterMarker + 1)
  const bodyStartLine = normalized.slice(0, afterMarker === -1 ? normalized.length : afterMarker + 1).split('\n').length

  for (const line of fmBlock.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const sep = trimmed.indexOf(':')
    if (sep <= 0) continue
    const key = trimmed.slice(0, sep).trim().toLowerCase()
    const value = unquote(trimmed.slice(sep + 1))

    if (key === 'status') {
      meta.rawStatus = value || undefined
      if (isWorklogStatus(value)) meta.status = value
    } else if (key === 'start') {
      meta.start = normalizeDateString(value) ?? (value || undefined)
    } else if (key === 'end') {
      meta.end = normalizeDateString(value) ?? (value || undefined)
    } else if (key === 'project') {
      meta.project = value || undefined
    } else if (key === 'title') {
      meta.title = value || undefined
    } else if (value) {
      meta.extra[key] = value
    }
  }

  return { meta, body, bodyStartLine }
}

export function parseTimeline(content: string): TimelineEntry[] {
  const entries: TimelineEntry[] = []
  for (const line of content.split('\n')) {
    const m = TIMELINE_LINE_RE.exec(line)
    if (!m) continue
    entries.push({
      date: m[1],
      time: m[2] || undefined,
      text: m[3].trim(),
      raw: line.trim(),
    })
  }
  return entries
}

export function parseOutline(raw: string): ParsedOutline {
  const { meta, body, bodyStartLine } = parseFrontmatter(raw)
  const lines = body.split('\n')
  const sections: OutlineSection[] = []

  let currentHeading: string | null = null
  let currentLine = bodyStartLine
  let buffer: string[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  const flush = () => {
    if (currentHeading !== null) {
      sections.push({
        heading: currentHeading,
        content: buffer.join('\n').trim(),
        line: currentLine,
      })
    }
    buffer = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      const marker = fence[1]
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false
      }
      if (currentHeading !== null) buffer.push(line)
      continue
    }

    if (!inFence) {
      const m = H2_RE.exec(line)
      if (m) {
        flush()
        currentHeading = m[1].trim()
        currentLine = bodyStartLine + i
        continue
      }
    }

    if (currentHeading !== null) buffer.push(line)
  }
  flush()

  const findSection = (name: string) =>
    sections.find((s) => s.heading === name)?.content ?? ''

  const summary = findSection('完结总结')
  const intent = findSection('意图与目标')
  const timelineRaw = findSection('时间线')
  const indexRaw = findSection('相关文件索引')

  return {
    meta,
    sections,
    summary,
    intent,
    timeline: parseTimeline(timelineRaw),
    timelineRaw,
    indexRaw,
    body,
    raw,
  }
}

export function validateOutlineStructure(outline: ParsedOutline): CheckIssue[] {
  const issues: CheckIssue[] = []

  if (!outline.meta.rawStatus) {
    issues.push({
      code: 'MISSING_STATUS',
      severity: 'error',
      file: 'OUTLINE.md',
      message: '元信息缺少 status 字段（允许值：active、done、paused、dropped）',
    })
  } else if (!outline.meta.status) {
    issues.push({
      code: 'INVALID_STATUS',
      severity: 'error',
      file: 'OUTLINE.md',
      message: `元信息 status 非法：${outline.meta.rawStatus}（允许值：active、done、paused、dropped）`,
    })
  }

  const foundIndices: number[] = []
  for (const name of FIXED_SECTIONS) {
    const idx = outline.sections.findIndex((s) => s.heading === name)
    if (idx === -1) {
      issues.push({
        code: 'MISSING_SECTION',
        severity: 'error',
        file: 'OUTLINE.md',
        message: `缺少固定章节：## ${name}`,
      })
    } else {
      foundIndices.push(idx)
    }
  }

  if (foundIndices.length === FIXED_SECTIONS.length) {
    const inOrder = foundIndices.every((val, i) => i === 0 || val > foundIndices[i - 1])
    if (!inOrder || foundIndices[0] !== 0) {
      issues.push({
        code: 'SECTION_ORDER',
        severity: 'warning',
        file: 'OUTLINE.md',
        message: `固定章节顺序建议为：${FIXED_SECTIONS.join(' → ')}（完结总结需在最顶部）`,
      })
    }
  }

  return issues
}

export function updateFrontmatterFields(
  raw: string,
  updates: Record<string, string | undefined>,
): string {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    const header = Object.entries(updates)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}: ${v ?? ''}`)
      .join('\n')
    return `---\n${header}\n---\n\n${normalized}`
  }

  const endMarker = normalized.indexOf('\n---', 4)
  if (endMarker === -1) return normalized

  const fmLines = normalized.slice(4, endMarker).split('\n')
  const remaining = new Map(Object.entries(updates))
  const nextLines = fmLines.map((line) => {
    const sep = line.indexOf(':')
    if (sep <= 0) return line
    const key = line.slice(0, sep).trim().toLowerCase()
    if (!remaining.has(key)) return line
    const val = remaining.get(key)
    remaining.delete(key)
    return `${key}: ${val ?? ''}`
  })

  for (const [k, v] of remaining.entries()) {
    if (v !== undefined) nextLines.push(`${k}: ${v}`)
  }

  return `---\n${nextLines.join('\n')}${normalized.slice(endMarker)}`
}

export function renderOutlineTemplate(params: {
  title: string
  start: string
  project?: string
  status?: WorklogStatus
  time?: string
}): string {
  const status = params.status ?? 'active'
  const time = params.time ? ` ${params.time}` : ''
  const lines = [
    '---',
    `status: ${status}`,
    `start: ${params.start}`,
    'end:',
    `project: ${params.project ?? ''}`,
    `title: ${params.title}`,
    '---',
    '',
    '## 完结总结',
    '',
    '（进行中：完成后在此补充最终结论与可验收结果。）',
    '',
    '## 意图与目标',
    '',
    '- 说明本次工作的背景与预期目标。',
    '',
    '## 时间线',
    '',
    `- ${params.start}${time} 创建工作记录。`,
    '',
    '## 相关文件索引',
    '',
    '- 暂无关联子文档。',
    '',
  ]
  return lines.join('\n')
}
