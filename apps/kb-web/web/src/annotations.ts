import type { KbAnnotation, KbLintIssue } from './types'

export type KbMarkdownBlockKind =
  | 'heading'
  | 'code'
  | 'blockquote'
  | 'list'
  | 'table'
  | 'hr'
  | 'paragraph'

export interface KbMarkdownBlock {
  id: string
  kind: KbMarkdownBlockKind
  level?: number
  lang?: string
  content: string
  startLine: number
  endLine: number
}

/**
 * 计算正文在原始 `.md` 文件中的起始行号（跳过顶部 Frontmatter）。
 */
export function computeBodyStartLine(rawMarkdown: string): number {
  const lines = rawMarkdown.replace(/\r\n/g, '\n').split('\n')
  if (lines[0]?.trim() !== '---') return 1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === '---') {
      let bodyLine = i + 2
      while (bodyLine <= lines.length && lines[bodyLine - 1]?.trim() === '') {
        bodyLine++
      }
      return bodyLine
    }
  }
  return 1
}

/**
 * 将 Markdown 正文解析为带精确源文件行号的语义块，供阅读与行内划线批注定位。
 */
export function parseMarkdownBlocks(body: string, bodyStartLine = 1): KbMarkdownBlock[] {
  const normalized = body.replace(/\r\n/g, '\n')
  if (!normalized.trim()) return []
  const lines = normalized.split('\n')
  const blocks: KbMarkdownBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    if (!trimmed) {
      i++
      continue
    }

    const startLine = bodyStartLine + i

    // 1. 围栏代码块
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
      const endLine = bodyStartLine + Math.max(i - 1, 0)
      blocks.push({
        id: `block-${blocks.length}`,
        kind: 'code',
        lang: lang || undefined,
        content: buf.join('\n'),
        startLine,
        endLine,
      })
      continue
    }

    // 2. ATX 标题
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      blocks.push({
        id: `block-${blocks.length}`,
        kind: 'heading',
        level: headingMatch[1]!.length,
        content: headingMatch[2]!.trim(),
        startLine,
        endLine: startLine,
      })
      i++
      continue
    }

    // 3. 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({
        id: `block-${blocks.length}`,
        kind: 'hr',
        content: trimmed,
        startLine,
        endLine: startLine,
      })
      i++
      continue
    }

    // 4. 表格块
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      const buf: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('|')) {
        buf.push(lines[i]!)
        i++
      }
      blocks.push({
        id: `block-${blocks.length}`,
        kind: 'table',
        content: buf.join('\n'),
        startLine,
        endLine: bodyStartLine + i - 1,
      })
      continue
    }

    // 5. 引用块
    if (trimmed.startsWith('>')) {
      const buf: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        buf.push(lines[i]!.replace(/^\s*>\s?/, ''))
        i++
      }
      blocks.push({
        id: `block-${blocks.length}`,
        kind: 'blockquote',
        content: buf.join('\n'),
        startLine,
        endLine: bodyStartLine + i - 1,
      })
      continue
    }

    // 6. 列表块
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
        id: `block-${blocks.length}`,
        kind: 'list',
        content: buf.join('\n'),
        startLine,
        endLine: bodyStartLine + i - 1,
      })
      continue
    }

    // 7. 普通段落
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
      id: `block-${blocks.length}`,
      kind: 'paragraph',
      content: buf.join('\n'),
      startLine,
      endLine: bodyStartLine + Math.max(i - 1, 0),
    })
  }

  return blocks
}

export interface KbDiffLine {
  kind: 'meta' | 'hunk' | 'context' | 'add' | 'del'
  text: string
  oldLine: number | null
  newLine: number | null
}

/**
 * 解析 unified diff 文本，给出每行对应的旧/新行号，供 Diff 渲染与点击行批注定位。
 */
export function parseUnifiedDiff(diffText: string): KbDiffLine[] {
  if (!diffText.trim()) return []
  const rawLines = diffText.replace(/\r\n/g, '\n').split('\n')
  const out: KbDiffLine[] = []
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

function formatLineSpan(start: number, end: number): string {
  return start === end ? `第 ${start} 行` : `第 ${start}-${end} 行`
}

/**
 * 将行内划线删除（Redline）、行内批注（Comment）与门禁报错编译为确定性的 Agent 返工指令。
 */
export function buildRevisePrompt(input: {
  rootDir: string
  path: string
  annotations: KbAnnotation[]
  lintIssues?: KbLintIssue[]
  globalNote?: string
}): string {
  const targetAbs = `${input.rootDir.replace(/\/+$/, '')}/${input.path}`
  const sections: string[] = [
    `请根据以下人工审阅批注，原地修订知识库文件 \`${targetAbs}\`（相对路径 \`${input.path}\`）。`,
    '',
    '## 硬性约束',
    `1. 只允许修改 \`${targetAbs}\` 这一处文件，严禁新建其它重复文件。`,
    '2. 必须保留合法的顶部 YAML Frontmatter，包含非空单行 `title`、非空 `when`（Router 何时必读本篇）与非空 `tags` 数组。',
    '3. 全文总行数不得超过 150 行，直给结论、路径、命令与禁区，删掉空洞背景话术。',
    '4. **严禁执行 `git add` 或 `git commit`**：只修改工作区文件，留给人工在 kb-web 最终 Approve 入库。',
  ]

  if (input.lintIssues && input.lintIssues.length > 0) {
    sections.push('', '## 必须同时修复的格式门禁问题')
    input.lintIssues.forEach((issue, idx) => {
      sections.push(`${idx + 1}. [${issue.code}] ${issue.message}`)
    })
  }

  if (input.annotations.length > 0) {
    sections.push('', '## 行内批注与划线修改（按源文件位置）')
    const sorted = [...input.annotations].sort((a, b) => a.lineStart - b.lineStart)
    sorted.forEach((ann, idx) => {
      const span = formatLineSpan(ann.lineStart, ann.lineEnd)
      if (ann.type === 'DELETION') {
        sections.push(
          `### ${idx + 1}. [划线删除 Redline] (${span})`,
          `选中原文：${JSON.stringify(ann.quote)}`,
          '要求：删除该处错误或冗余表述，并保持上下文衔接通顺。',
          '',
        )
      } else {
        sections.push(
          `### ${idx + 1}. [行内批注 Comment] (${span})`,
          `选中原文：${JSON.stringify(ann.quote)}`,
          `人工批注：${ann.comment || '请核实并修正此处'}`,
          '',
        )
      }
    })
  }

  if (input.globalNote?.trim()) {
    sections.push('', '## 补充整体修订要求', input.globalNote.trim())
  }

  return sections.join('\n').trim()
}

/**
 * 构造目录级持续整理（Tidy）指令：合并重复词条、精简废话，所有改动留在工作区等待人工 Approve。
 */
export function buildTidyPrompt(input: {
  rootDir: string
  folderPrefix: string
  extraInstruction?: string
}): string {
  const cleanRoot = input.rootDir.replace(/\/+$/, '')
  const targetDesc = input.folderPrefix
    ? `目录 \`${cleanRoot}/${input.folderPrefix.replace(/\/+$/, '')}\``
    : `知识库根目录 \`${cleanRoot}\``

  const lines = [
    `请对 ${targetDesc} 下的 Markdown 知识词条执行一次持续整理（Tidy）：`,
    '',
    '1. 通读该范围内的 `.md` 文件：若存在主题重叠或相互矛盾的词条，将有效事实合并进主词条并删除冗余旧文件；若各词条已经清晰精炼、无重复冲突，则不要做无意义改动（Nothing to change）。',
    '2. 确保修改后的每篇 `.md` 都具备合法的顶部 YAML Frontmatter（`title`、`when`、`tags` 均非空），且单文件总行数 ≤ 150 行。',
    '3. 正文保持结构优先、结论优先（关键路径、准确命令、明确禁区），删去客套话与过时噪音。',
    '4. **严禁执行 `git commit`**：所有文件增删改均留在 Git 工作区，由人工在 kb-web 审阅 Diff 后 Approve 入库。',
  ]

  if (input.extraInstruction?.trim()) {
    lines.push('', `人工附加整理意图：${input.extraInstruction.trim()}`)
  }

  return lines.join('\n')
}

export function buildDefaultEntryTemplate(input: {
  title: string
  when: string
  tags: string[]
}): string {
  const quote = (s: string) =>
    /[:#\[\]{},&*!|>'"%@`]/.test(s) ? JSON.stringify(s) : s
  const tagsLine = input.tags.map((t) => quote(t.trim())).filter(Boolean).join(', ')
  return [
    '---',
    `title: ${quote(input.title.trim())}`,
    `when: ${quote(input.when.trim())}`,
    `tags: [${tagsLine}]`,
    '---',
    '',
    '## 核心结论与关键事实',
    '',
    '- ',
    '',
    '## 标准步骤 / 命令',
    '',
    '```bash',
    '# 在此填写确定性可执行命令',
    '```',
    '',
    '## 约束与禁区',
    '',
    '- ',
    '',
  ].join('\n')
}
