import type {
  RouterAnnotation,
  RouterAnnotationTarget,
  RouterContextReference,
  RouterExecutorDescriptor,
  RouterPresetRule,
  RouterTicket,
  RouterTicketStage,
} from './types'

export type RouterMarkdownBlockKind =
  | 'heading'
  | 'code'
  | 'blockquote'
  | 'list'
  | 'table'
  | 'hr'
  | 'paragraph'

export interface RouterMarkdownBlock {
  id: string
  kind: RouterMarkdownBlockKind
  level?: number
  lang?: string
  content: string
  startLine: number
  endLine: number
}

export interface RouterDiffLine {
  kind: 'meta' | 'hunk' | 'context' | 'add' | 'del'
  text: string
  oldLine: number | null
  newLine: number | null
}

export const DEFAULT_ROUTER_RULES: RouterPresetRule[] = [
  {
    id: 'rule-default',
    name: '通用执行路由',
    description: '默认路由规则，使用标准执行器处理常规研发与排查任务',
    matchKeywords: ['dev', 'fix', '实现', '修复', '重构'],
    executorId: 'default',
    defaultOptions: {},
  },
  {
    id: 'rule-strict',
    name: '高慎审阅路由',
    description: '涉及配置变更、数据库或线上操作的任务，建议在 Plan 阶段重点把关',
    matchKeywords: ['prod', 'db', 'config', '网关', '配置', '迁移'],
    executorId: 'default',
    defaultOptions: { mode: 'strict' },
  },
]

export const DEFAULT_EXECUTORS: RouterExecutorDescriptor[] = [
  {
    id: 'default',
    label: '默认执行器',
    description: '标准任务执行通道',
  },
]

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  '任务',
  '需要',
  '进行',
  '一个',
  '我们',
  '处理',
  '问题',
])

export function buildSearchQuery(input: {
  title: string
  brief?: string
  tags?: string[]
}): string {
  const pieces = [
    ...(input.tags ?? []),
    input.title.trim(),
    (input.brief ?? '').trim().split('\n')[0] ?? '',
  ]
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const piece of pieces) {
    for (const token of piece.split(/[\s,，。；;]+/)) {
      const clean = token.trim()
      const lower = clean.toLowerCase()
      if (!clean || clean.length < 2 || STOP_WORDS.has(lower) || seen.has(lower)) continue
      seen.add(lower)
      tokens.push(clean)
      if (tokens.length >= 6) break
    }
    if (tokens.length >= 6) break
  }
  return tokens.join(' ') || input.title.trim()
}

export function resolveExecutor(input: {
  title: string
  brief: string
  tags: string[]
  rules: RouterPresetRule[]
  executors: RouterExecutorDescriptor[]
}): {
  executorId: string
  executorOptions: Record<string, string>
  matchedRule: RouterPresetRule | null
} {
  const hay = `${input.title} ${input.brief} ${input.tags.join(' ')}`.toLowerCase()
  const matched =
    input.rules.find((rule) =>
      rule.matchKeywords.some((kw) => kw.trim() && hay.includes(kw.trim().toLowerCase())),
    ) ?? null

  const fallbackId = input.executors[0]?.id ?? 'default'
  const candidateId = matched?.executorId ?? fallbackId
  const executor =
    input.executors.find((e) => e.id === candidateId) ?? input.executors[0] ?? null

  return {
    executorId: executor?.id ?? candidateId,
    executorOptions: {
      ...(executor?.defaultOptions ?? {}),
      ...(matched?.defaultOptions ?? {}),
    },
    matchedRule: matched,
  }
}

export function synthesizePlan(input: {
  title: string
  brief: string
  tags?: string[]
  references?: RouterContextReference[]
}): string {
  const activeRefs = (input.references ?? []).filter((r) => r.selected !== false)
  const lines: string[] = [
    `# 执行方案：${input.title}`,
    '',
    '## 1. 任务目标与背景',
    input.brief.trim() || '（无额外说明，按标题目标推进）',
  ]

  if (input.tags && input.tags.length > 0) {
    lines.push('', `- **标签**：${input.tags.map((t) => `\`${t}\``).join(' ')}`)
  }

  if (activeRefs.length > 0) {
    lines.push('', '## 2. 参考上下文')
    for (const ref of activeRefs) {
      lines.push(`### ${ref.title}${ref.source ? ` (${ref.source})` : ''}`)
      lines.push(ref.content.trim())
    }
  }

  lines.push(
    '',
    `## ${activeRefs.length > 0 ? '3' : '2'}. 执行约束与验收标准`,
    '- 严格围绕上述目标实施最小必要变更，避免无关改动。',
    '- 执行完成后输出清晰的结果摘要，涉及代码或配置修改时附上 Diff 与验证结论。',
  )

  return lines.join('\n')
}

export function applyPlanRevision(input: {
  planMarkdown: string
  annotations: RouterAnnotation[]
  extraNote?: string
}): string {
  let next = input.planMarkdown
  for (const ann of input.annotations) {
    if (ann.type === 'DELETION' && ann.quote.trim() && next.includes(ann.quote)) {
      next = next.replace(ann.quote, `~~${ann.quote}~~`)
    }
  }
  const comments = input.annotations.filter((a) => a.type === 'COMMENT')
  if (comments.length > 0 || input.extraNote?.trim()) {
    const notes: string[] = ['', '## 审阅修订批注']
    for (const ann of comments) {
      notes.push(`- 针对「${ann.quote.slice(0, 80)}」(L${ann.lineStart})：${ann.comment ?? ''}`)
    }
    if (input.extraNote?.trim()) {
      notes.push(`- 补充要求：${input.extraNote.trim()}`)
    }
    next = `${next.trimEnd()}\n${notes.join('\n')}`
  }
  return next
}

export function buildDispatchInstruction(ticket: RouterTicket): string {
  const optionEntries = Object.entries(ticket.executorOptions).filter(([, v]) => v.trim())
  const lines = [
    `请严格遵循以下已审阅的 Plan 执行任务，完成后返回结构化结果报告（如涉及代码或配置改动请附 Unified Diff）：`,
    '',
    ticket.planMarkdown,
  ]
  if (optionEntries.length > 0) {
    lines.push('', '## 执行参数', ...optionEntries.map(([k, v]) => `- ${k}: ${v}`))
  }
  return lines.join('\n')
}

export function buildResultRevisePrompt(input: {
  ticket: RouterTicket
  annotations: RouterAnnotation[]
  globalNote?: string
}): string {
  const deletions = input.annotations.filter((a) => a.type === 'DELETION')
  const comments = input.annotations.filter((a) => a.type === 'COMMENT')

  const lines: string[] = [
    `# 产出审阅返工指令 (第 ${input.ticket.revisionCount + 1} 轮)`,
    '',
    `原任务：**${input.ticket.title}**`,
    '',
    '请严格对照以下审阅批注对产出进行修订：',
  ]

  if (deletions.length > 0) {
    lines.push('', '## 1. 需移除/纠正的内容 (Redline)')
    deletions.forEach((ann, i) => {
      lines.push(
        `${i + 1}. [${ann.target.toUpperCase()} L${ann.lineStart}${
          ann.lineEnd > ann.lineStart ? `-${ann.lineEnd}` : ''
        }] 移除或替换：\`${ann.quote.slice(0, 140)}\``,
      )
    })
  }

  if (comments.length > 0) {
    lines.push('', `## ${deletions.length > 0 ? '2' : '1'}. 行内修改意见 (Comment)`)
    comments.forEach((ann, i) => {
      lines.push(
        `${i + 1}. [${ann.target.toUpperCase()} L${ann.lineStart}${
          ann.lineEnd > ann.lineStart ? `-${ann.lineEnd}` : ''
        }] 针对 \`${ann.quote.slice(0, 120)}\`：${ann.comment ?? ''}`,
      )
    })
  }

  if (input.globalNote?.trim()) {
    lines.push('', '## 整体补充要求', input.globalNote.trim())
  }

  lines.push('', '## 原始 Plan 参考', input.ticket.planMarkdown)
  return lines.join('\n')
}

export function parseMarkdownBlocks(body: string, startLineOffset = 1): RouterMarkdownBlock[] {
  const normalized = body.replace(/\r\n/g, '\n')
  if (!normalized.trim()) return []
  const lines = normalized.split('\n')
  const blocks: RouterMarkdownBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    if (!trimmed) {
      i++
      continue
    }

    const startLine = startLineOffset + i

    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed)
    if (fenceMatch) {
      const fence = fenceMatch[1]!
      const lang = fenceMatch[2]!.trim()
      const buf: string[] = []
      i++
      while (i < lines.length && !lines[i]!.trim().startsWith(fence)) {
        buf.push(lines[i]!)
        i++
      }
      if (i < lines.length) i++
      const endLine = startLineOffset + Math.max(i - 1, 0)
      blocks.push({
        id: `rblock-${blocks.length}`,
        kind: 'code',
        lang: lang || undefined,
        content: buf.join('\n'),
        startLine,
        endLine,
      })
      continue
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const headingText = headingMatch[2]!.replace(/\s+#+\s*$/, '').trim()
      blocks.push({
        id: `rblock-${blocks.length}`,
        kind: 'heading',
        level: headingMatch[1]!.length,
        content: headingText,
        startLine,
        endLine: startLine,
      })
      i++
      continue
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({
        id: `rblock-${blocks.length}`,
        kind: 'hr',
        content: trimmed,
        startLine,
        endLine: startLine,
      })
      i++
      continue
    }

    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      const buf: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('|')) {
        buf.push(lines[i]!)
        i++
      }
      blocks.push({
        id: `rblock-${blocks.length}`,
        kind: 'table',
        content: buf.join('\n'),
        startLine,
        endLine: startLineOffset + i - 1,
      })
      continue
    }

    if (trimmed.startsWith('>')) {
      const buf: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        buf.push(lines[i]!.replace(/^\s*>\s?/, ''))
        i++
      }
      blocks.push({
        id: `rblock-${blocks.length}`,
        kind: 'blockquote',
        content: buf.join('\n'),
        startLine,
        endLine: startLineOffset + i - 1,
      })
      continue
    }

    if (/^(\s*[-*+]|\s*\d+\.)\s+/.test(line)) {
      const buf: string[] = []
      while (
        i < lines.length &&
        lines[i]!.trim() !== '' &&
        (/^(\s*[-*+]|\s*\d+\.)\s+/.test(lines[i]!) || /^\s{2,}\S/.test(lines[i]!))
      ) {
        buf.push(lines[i]!)
        i++
      }
      blocks.push({
        id: `rblock-${blocks.length}`,
        kind: 'list',
        content: buf.join('\n'),
        startLine,
        endLine: startLineOffset + i - 1,
      })
      continue
    }

    const buf: string[] = []
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !/^(#{1,6}\s+|`{3,}|~{3,}|>\s*|(-{3,}|\*{3,}|_{3,})$|\|.*\|$)/.test(lines[i]!.trim()) &&
      !/^(\s*[-*+]|\s*\d+\.)\s+/.test(lines[i]!)
    ) {
      buf.push(lines[i]!)
      i++
    }
    blocks.push({
      id: `rblock-${blocks.length}`,
      kind: 'paragraph',
      content: buf.join('\n'),
      startLine,
      endLine: startLineOffset + Math.max(i - 1, 0),
    })
  }

  return blocks
}

export function parseUnifiedDiff(diffText: string): RouterDiffLine[] {
  if (!diffText.trim()) return []
  const rawLines = diffText.replace(/\r\n/g, '\n').split('\n')
  const out: RouterDiffLine[] = []
  let oldNum = 0
  let newNum = 0
  let inHunk = false

  for (const line of rawLines) {
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode') ||
      line.startsWith('deleted file mode') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ')
    ) {
      inHunk = false
      out.push({ kind: 'meta', text: line, oldLine: null, newLine: null })
      continue
    }

    const hunkMatch = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line)
    if (hunkMatch) {
      oldNum = Number(hunkMatch[1])
      newNum = Number(hunkMatch[2])
      inHunk = true
      out.push({ kind: 'hunk', text: line, oldLine: null, newLine: null })
      continue
    }

    if (!inHunk) {
      if (line.trim()) {
        out.push({ kind: 'meta', text: line, oldLine: null, newLine: null })
      }
      continue
    }

    if (line.startsWith('+')) {
      out.push({
        kind: 'add',
        text: line.slice(1),
        oldLine: null,
        newLine: newNum++,
      })
    } else if (line.startsWith('-')) {
      out.push({
        kind: 'del',
        text: line.slice(1),
        oldLine: oldNum++,
        newLine: null,
      })
    } else if (line.startsWith('\\')) {
      out.push({ kind: 'meta', text: line, oldLine: null, newLine: null })
    } else {
      out.push({
        kind: 'context',
        text: line.startsWith(' ') ? line.slice(1) : line,
        oldLine: oldNum++,
        newLine: newNum++,
      })
    }
  }

  return out
}

export function stageLabel(stage: RouterTicketStage): string {
  switch (stage) {
    case 'plan_review':
      return '待批 Plan'
    case 'running':
      return '执行中'
    case 'result_review':
      return '待审产出'
    case 'closed':
      return '已闭环'
  }
}

export function isNeedsAttentionStage(stage: RouterTicketStage): boolean {
  return stage === 'plan_review' || stage === 'result_review'
}

export function isActiveStage(stage: RouterTicketStage): boolean {
  return stage === 'running'
}

export function isClosedStage(stage: RouterTicketStage): boolean {
  return stage === 'closed'
}

export function filterAnnotationsByTarget(
  annotations: RouterAnnotation[],
  target: RouterAnnotationTarget | 'result',
): RouterAnnotation[] {
  if (target === 'result') {
    return annotations.filter((a) => a.target === 'output' || a.target === 'diff')
  }
  return annotations.filter((a) => a.target === target)
}
