import { parse } from '@ursi/location'
import type {
  RouterAnnotation,
  RouterAnnotationTarget,
  RouterExecutorSpec,
  RouterKbSnippet,
  RouterPresetRule,
  RouterPriority,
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
    id: 'rule-code-architect',
    name: '代码架构与特性实现 (Agy Executor)',
    description: '适用于前端/后端模块开发、重构与单测闭环，默认走 Antigravity 无头执行器',
    matchKeywords: ['dev', 'code', 'web', 'typescript', 'react', '重构', '实现', '修复'],
    target: 'agy',
    agentName: 'code-executor',
    model: '',
    effort: 'medium',
    defaultCwd: '/data/dev/ursi-flow',
    autoDispatchAllowed: true,
  },
  {
    id: 'rule-netops-guardian',
    name: '网关与远程设备运维 (严审模式)',
    description: '涉及远程 ssh:// 设备、dae 网关或数据库变更，强制停在 awaiting_mandate 事前把关',
    matchKeywords: ['nm105', 'dae', 'ssh://', 'netops', '网关', '运维', 'db', 'sqlite'],
    target: 'agy',
    agentName: 'netops-operator',
    model: '',
    effort: 'high',
    defaultCwd: '/data/dev/ursi-flow',
    autoDispatchAllowed: false,
  },
  {
    id: 'rule-pi-fast',
    name: 'Pi 快速脚本与巡检执行器',
    description: '轻量巡检、日志排查或确定性命令脚本，转交 Pi subagent 执行',
    matchKeywords: ['pi', '巡检', 'check', 'log', '排查'],
    target: 'pi',
    agentName: 'inspector',
    model: '',
    effort: 'low',
    defaultCwd: '/data/dev/ursi-flow',
    autoDispatchAllowed: true,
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
  'http',
  'https',
  'file',
  '任务',
  '需要',
  '进行',
  '一个',
  '我们',
  '处理',
  '查看',
  '问题',
])

/**
 * 从原始简短任务单（标题、日志、自由标签、项目名与位置 URI）自动提炼自由检索词，
 * 不依赖任何固定三维分类器（project/role/device）。
 */
export function buildNaturalSearchQuery(input: {
  title: string
  log?: string | null
  tags?: string[]
  projectName?: string | null
  locationUri?: string | null
}): string {
  const pieces: string[] = []

  if (input.projectName?.trim()) {
    pieces.push(input.projectName.trim())
  }

  if (input.locationUri?.trim()) {
    try {
      const loc = parse(input.locationUri.trim())
      if (loc.scheme === 'ssh' && loc.device) {
        pieces.push(loc.device)
      }
      const segments = loc.path
        .split('/')
        .map((s) => s.trim())
        .filter((s) => s.length >= 2 && s !== 'data' && s !== 'dev' && s !== 'home' && s !== 'srv')
      if (segments.length > 0) {
        pieces.push(segments[segments.length - 1]!)
      }
    } catch {
      const rawSegs = input.locationUri
        .split(/[/:]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2 && s !== 'file' && s !== 'ssh')
      if (rawSegs.length > 0) {
        pieces.push(rawSegs[rawSegs.length - 1]!)
      }
    }
  }

  for (const rawTag of input.tags ?? []) {
    const clean = rawTag.includes(':') ? rawTag.split(':').slice(1).join(':') : rawTag
    if (clean.trim()) pieces.push(clean.trim())
  }

  pieces.push(input.title.trim())

  if (input.log?.trim()) {
    const firstLines = input.log
      .trim()
      .split('\n')
      .slice(0, 2)
      .join(' ')
      .slice(0, 120)
    pieces.push(firstLines)
  }

  const rawTokens = pieces
    .join(' ')
    .replace(/[`"'()[\]{}<>,;!?|]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t.toLowerCase()))

  const seen = new Set<string>()
  const deduped: string[] = []
  for (const tok of rawTokens) {
    const key = tok.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(tok)
    if (deduped.length >= 10) break
  }

  return deduped.join(' ') || input.title.trim()
}

/**
 * 将位置 URI 解析为本机或远程执行器工作目录，并提供风险判定。
 */
export function resolveExecutorFromContext(input: {
  title: string
  log?: string
  tags?: string[]
  locationUri?: string | null
  rules?: RouterPresetRule[]
}): {
  executor: RouterExecutorSpec
  matchedRule: RouterPresetRule | null
  isRemoteOrHighRisk: boolean
} {
  const rules = input.rules && input.rules.length > 0 ? input.rules : DEFAULT_ROUTER_RULES
  const haystack = [
    input.title,
    input.log ?? '',
    ...(input.tags ?? []),
    input.locationUri ?? '',
  ]
    .join(' ')
    .toLowerCase()

  let matchedRule: RouterPresetRule | null = null
  let bestHits = 0
  for (const rule of rules) {
    const hits = rule.matchKeywords.filter((kw) => haystack.includes(kw.toLowerCase())).length
    if (hits > bestHits) {
      bestHits = hits
      matchedRule = rule
    }
  }
  if (!matchedRule) {
    matchedRule = rules[0] ?? null
  }

  let cwd = matchedRule?.defaultCwd || '/data/dev/ursi-flow'
  let isRemote = false

  if (input.locationUri?.trim()) {
    const rawUri = input.locationUri.trim()
    if (rawUri.startsWith('ssh://')) {
      isRemote = true
    }
    try {
      const loc = parse(rawUri)
      if (loc.scheme === 'file' && loc.path) {
        cwd = loc.path
      } else if (loc.scheme === 'ssh') {
        isRemote = true
        cwd = loc.path || cwd
      }
    } catch {
      if (rawUri.startsWith('/')) {
        cwd = rawUri
      }
    }
  }

  const highRiskWords = ['rm -rf', 'drop ', 'delete ', 'kill -9', 'production', '生产', '迁移']
  const hasHighRiskWord = highRiskWords.some((w) => haystack.includes(w))
  const isRemoteOrHighRisk =
    isRemote || hasHighRiskWord || (matchedRule ? !matchedRule.autoDispatchAllowed : false)

  return {
    executor: {
      target: matchedRule?.target ?? 'agy',
      agentName: matchedRule?.agentName || 'executor',
      model: matchedRule?.model || '',
      effort: matchedRule?.effort ?? 'medium',
      cwd,
    },
    matchedRule,
    isRemoteOrHighRisk,
  }
}

/**
 * 零延迟确定性知识合成引擎（Deterministic Knowledge Enricher）：
 * 将「原始简短任务单 + 项目/设备位置 URI + 命中的知识库规程/参数切片 + 操作边界与验收口径」
 * 合成为结构严谨、上下文极其清晰的 Markdown Mandate 任务单。
 * 若提供 mandateAnnotations 或 globalNote，则将人工批注与修正要求一并编入 Mandate。
 */
export function synthesizeDeterministicMandate(input: {
  rawTitle: string
  rawLog?: string
  tags?: string[]
  priority?: RouterPriority
  projectName?: string | null
  locationUri?: string | null
  searchQuery: string
  snippets: RouterKbSnippet[]
  executor: RouterExecutorSpec
  mandateAnnotations?: RouterAnnotation[]
  revisionNote?: string
}): string {
  const activeSnippets = input.snippets.filter((s) => s.selected !== false)
  const priorityLabel =
    input.priority === 'high' ? 'HIGH (高优)' : input.priority === 'low' ? 'LOW (低优)' : 'MEDIUM (标准)'

  const lines: string[] = [
    `# Mandate: ${input.rawTitle.trim()}`,
    '',
    '## 1. 任务意图与上下文背景',
    `- **原始任务**：${input.rawTitle.trim()}`,
    `- **优先级**：\`${priorityLabel}\``,
    `- **关联项目**：${input.projectName ? `\`${input.projectName}\`` : '未指定（通用工作区）'}`,
    `- **位置契约 URI**：\`${input.locationUri || `file://${input.executor.cwd}`}\``,
    `- **执行工作目录 (cwd)**：\`${input.executor.cwd}\``,
    `- **推荐执行器**：\`${input.executor.target.toUpperCase()}\`${
      input.executor.agentName ? ` · Profile \`${input.executor.agentName}\`` : ''
    }${input.executor.effort ? ` · Effort \`${input.executor.effort}\`` : ''}`,
  ]

  if (input.tags && input.tags.length > 0) {
    lines.push(`- **任务标签**：${input.tags.map((t) => `\`${t}\``).join(', ')}`)
  }

  if (input.rawLog?.trim()) {
    lines.push('', '### 原始补充说明 / 现场日志', '```text', input.rawLog.trim(), '```')
  }

  lines.push('', '## 2. 命中的知识库规程与参数引用 (Git HEAD)')
  if (activeSnippets.length === 0) {
    lines.push(
      `> 检索词 \`${input.searchQuery || input.rawTitle}\` 暂未在正式知识库（Git HEAD）命中特定词条，请遵循仓库通用工程规范并谨慎核实现场路径。`,
    )
  } else {
    lines.push(
      `已从 \`kb-web\` (Git HEAD) 检索并注入 **${activeSnippets.length}** 条必读规程切片（查询词：\`${input.searchQuery}\`）：`,
    )
    activeSnippets.forEach((snip, idx) => {
      const kindLabel = snip.kind === 'article' ? '体系长文切片' : '原子词条'
      const sectionSuffix = snip.slicedSection ? ` (章节: #${snip.slicedSection})` : ''
      lines.push(
        '',
        `### [KB-${idx + 1}] ${snip.title}${sectionSuffix}`,
        `- **引用路径**：\`${snip.ref}\` · **体裁**：${kindLabel}`,
        `- **触发条件 (when)**：${snip.when || '命中当前任务上下文'}`,
        '',
        snip.content.trim(),
      )
    })
  }

  // 从知识切片中自动提炼含“禁”、“严禁”、“不要”、“约束”的硬性边界行
  const extractedGuardrails: string[] = []
  for (const snip of activeSnippets) {
    for (const rawLine of snip.content.split('\n')) {
      const clean = rawLine.trim().replace(/^[-*+]\s+/, '')
      if (
        clean.length >= 6 &&
        clean.length <= 160 &&
        /(严禁|禁止|切勿|不得|不要|禁区|必须|只允许)/.test(clean)
      ) {
        if (!extractedGuardrails.includes(clean)) {
          extractedGuardrails.push(clean)
        }
      }
    }
  }

  lines.push('', '## 3. 执行边界与硬性禁止项 (Guardrails)')
  lines.push(
    `- **作用域限制**：仅在目标目录 \`${input.executor.cwd}\`（位置 \`${
      input.locationUri || `file://${input.executor.cwd}`
    }\`）规定的范围内操作，禁止越界修改无关模块。`,
  )
  if (input.locationUri?.startsWith('ssh://')) {
    lines.push(
      `- **远程设备安全门禁**：目标位于远程设备 \`${input.locationUri}\`，执行变更前必须先备份原配置并校验语法，严禁直接中断主进程或断开管理连接。`,
    )
  }
  for (const g of extractedGuardrails.slice(0, 6)) {
    lines.push(`- **知识库规程约束**：${g}`)
  }

  if (input.mandateAnnotations && input.mandateAnnotations.length > 0) {
    lines.push('', '## 4. 人工 Plannotator 事前批注修正要求')
    for (const ann of input.mandateAnnotations) {
      if (ann.type === 'DELETION') {
        lines.push(`- **[已划掉 Redline 禁用表述]**：~~${ann.quote}~~（严禁按此已被划掉的表述执行）`)
      } else {
        lines.push(
          `- **[人工行内批注 Comment]**：针对“${ann.quote}” → **${ann.comment || '请按此批注修正执行方案'}**`,
        )
      }
    }
  }

  if (input.revisionNote?.trim()) {
    lines.push('', '### 人工补充指示', `- ${input.revisionNote.trim()}`)
  }

  const acceptSecNum =
    input.mandateAnnotations && input.mandateAnnotations.length > 0 ? '5' : '4'
  lines.push(
    '',
    `## ${acceptSecNum}. 验收标准与交付要求 (Acceptance Criteria)`,
    '1. 严格遵循上述命中的知识库规程参数与标准命令完成任务。',
    '2. 执行自动化验证或状态检查，确保零回归、零语法/类型错误。',
    '3. 输出结构化 **执行报告 (Markdown)**（含根因/改动摘要、执行的验证命令与结果）及必要的 **变更 Diff**，提交至 Router Plannotator Audit 供人工最终把关。',
  )

  return lines.join('\n').trim()
}

/**
 * 组装调用 Router Agent 深度重写 Mandate 的 Prompt（当开启 AI 模型丰富或带批注返工 Mandate 时使用）。
 */
export function buildMandateEnrichPrompt(input: {
  ticket: RouterTicket
  mandateAnnotations: RouterAnnotation[]
  globalNote?: string
}): string {
  const { ticket, mandateAnnotations, globalNote } = input
  const activeSnippets = ticket.kbSnippets.filter((s) => s.selected !== false)

  const lines: string[] = [
    '你是 ursi-flow 的 Router Agent。请根据原始任务单、命中的知识库切片以及人工批注，编写或修订一份结构清晰、可直接派发给执行 Agent 的 Markdown Mandate（丰富后的任务单）。',
    '',
    '## 原始任务信息',
    `- 标题：${ticket.rawTitle}`,
    `- 补充日志：${ticket.rawLog || '无'}`,
    `- 位置 URI：${ticket.locationUri || `file://${ticket.executor.cwd}`}`,
    `- 标签：${ticket.tags.join(', ') || '无'}`,
    '',
    '## 命中的知识库切片 (kb-web Git HEAD)',
  ]

  if (activeSnippets.length === 0) {
    lines.push('（未命中特定知识切片）')
  } else {
    activeSnippets.forEach((s, i) => {
      lines.push(`### [${i + 1}] ${s.title} (${s.ref})`, `when: ${s.when}`, s.content, '')
    })
  }

  if (ticket.mandateMarkdown.trim()) {
    lines.push('', '## 当前 Mandate 草稿', ticket.mandateMarkdown)
  }

  if (mandateAnnotations.length > 0) {
    lines.push('', '## 人工在 Mandate 上的 Plannotator 框选批注（必须逐条落实）')
    mandateAnnotations.forEach((ann, idx) => {
      if (ann.type === 'DELETION') {
        lines.push(
          `${idx + 1}. [划掉 Redline · L${ann.lineStart}-${ann.lineEnd}] 删除原文：${JSON.stringify(ann.quote)}`,
        )
      } else {
        lines.push(
          `${idx + 1}. [行内批注 Comment · L${ann.lineStart}-${ann.lineEnd}] 原文：${JSON.stringify(
            ann.quote,
          )} → 修改要求：${ann.comment || '请修正'}`,
        )
      }
    })
  }

  if (globalNote?.trim()) {
    lines.push('', `## 补充整体说明\n${globalNote.trim()}`)
  }

  lines.push(
    '',
    '请直接输出修订后的完整 Markdown Mandate 正文（包含：1. 任务意图与上下文背景；2. 命中的知识库规程与参数引用；3. 执行边界与硬性禁止项；4. 验收标准与交付要求）。',
  )

  return lines.join('\n')
}

/**
 * 组装首次派发给执行 Agent (`agy` / `pi`) 的执行指令。
 */
export function buildDispatchInstruction(ticket: RouterTicket): string {
  return [
    `请严格按照以下经 Router 丰富并批准的 Mandate 任务单执行任务（Ticket ID: \`${ticket.id}\`）：`,
    '',
    ticket.mandateMarkdown.trim(),
    '',
    '---',
    '执行完成后，请输出清晰的 Markdown 执行报告（包含：修改摘要、遵循的知识库规程条款、验证步骤与输出）。',
  ].join('\n')
}

/**
 * 事后把关（Plannotator Result & Diff Review）：
 * 将人在「执行报告 Markdown」或「变更 Diff」上框选的 Redline (`DELETION`) 与 Comment (`COMMENT`)
 * 编译为结构化返工指令，再次通过 `host.dispatchAgent` 发给执行 Agent 返工！
 */
export function buildAuditRevisePrompt(input: {
  ticket: RouterTicket
  auditAnnotations: RouterAnnotation[]
  globalNote?: string
}): string {
  const { ticket, auditAnnotations, globalNote } = input
  const lines: string[] = [
    `请根据人工在 Router Plannotator Audit 阶段的审阅批注，对任务 \`${ticket.rawTitle}\` (Ticket: \`${ticket.id}\`) 执行返工修正（第 ${ticket.revisionCount + 1} 轮返工）。`,
    '',
    '## 原始批准的 Mandate 约束',
    ticket.mandateMarkdown.trim(),
    '',
    '## 上一轮执行报告摘要',
    ticket.outputReport.trim() || '（无报告）',
  ]

  if (auditAnnotations.length > 0) {
    lines.push('', '## 人工审阅行内批注与划线驳回（必须逐项修复）')
    const sorted = [...auditAnnotations].sort((a, b) => a.lineStart - b.lineStart)
    sorted.forEach((ann, idx) => {
      const surfaceLabel =
        ann.target === 'diff'
          ? '变更 Diff'
          : ann.target === 'report'
            ? '执行报告'
            : 'Mandate 任务单'
      const lineSpan =
        ann.lineStart === ann.lineEnd
          ? `第 ${ann.lineStart} 行`
          : `第 ${ann.lineStart}-${ann.lineEnd} 行`

      if (ann.type === 'DELETION') {
        lines.push(
          `### ${idx + 1}. [划线删除 Redline · ${surfaceLabel} ${lineSpan}]`,
          `被驳回原文/代码：${JSON.stringify(ann.quote)}`,
          '返工要求：删除或回滚该处不当改动/错误表述，并确保上下文与测试通过。',
          '',
        )
      } else {
        lines.push(
          `### ${idx + 1}. [行内批注 Comment · ${surfaceLabel} ${lineSpan}]`,
          `定位原文/代码：${JSON.stringify(ann.quote)}`,
          `人工批注要求：${ann.comment || '请核实并修正此处实现'}`,
          '',
        )
      }
    })
  }

  if (globalNote?.trim()) {
    lines.push('', '## 整体返工补充要求', globalNote.trim())
  }

  lines.push(
    '',
    '请完成返工修改与验证后，返回最新的完整 Markdown 执行报告。',
  )

  return lines.join('\n').trim()
}

/**
 * 将 Markdown 正文解析为带精确行号跨度的语义块，供鼠标框选 Redline / Comment 定位。
 */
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
    case 'evaluating':
      return '检索丰富中'
    case 'awaiting_mandate':
      return '待批 Mandate'
    case 'executing':
      return 'Agent 执行中'
    case 'awaiting_audit':
      return '待审产出 Audit'
    case 'blocked':
      return '已阻塞'
    case 'completed':
      return '已验收闭环'
  }
}

export function isNeedsAttentionStage(stage: RouterTicketStage): boolean {
  return stage === 'awaiting_mandate' || stage === 'awaiting_audit'
}

export function isActiveStage(stage: RouterTicketStage): boolean {
  return stage === 'evaluating' || stage === 'executing'
}

export function isResolvedStage(stage: RouterTicketStage): boolean {
  return stage === 'completed' || stage === 'blocked'
}

export function filterAnnotationsByTarget(
  annotations: RouterAnnotation[],
  target: RouterAnnotationTarget | 'audit',
): RouterAnnotation[] {
  if (target === 'audit') {
    return annotations.filter((a) => a.target === 'report' || a.target === 'diff')
  }
  return annotations.filter((a) => a.target === target)
}
