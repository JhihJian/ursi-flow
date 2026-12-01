import type {
  KbAnnotation,
  KbCatalogItem,
  KbEntryKind,
  KbLintIssue,
} from './types'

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
  slug?: string
  lang?: string
  content: string
  startLine: number
  endLine: number
}

export function slugifyHeading(rawHeading: string): string {
  return rawHeading
    .trim()
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_~[\]()]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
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
 * 将 Markdown 正文解析为带精确源文件行号与标题锚点的语义块。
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
      const headingText = headingMatch[2]!.replace(/\s+#+\s*$/, '').trim()
      blocks.push({
        id: `block-${blocks.length}`,
        kind: 'heading',
        level: headingMatch[1]!.length,
        slug: slugifyHeading(headingText),
        content: headingText,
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

// ---------------------------------------------------------------------------
// 递归多级专题目录树构建与同专题章节翻页导航
// ---------------------------------------------------------------------------

export interface KbFolderNode {
  name: string
  /** 含末尾 `/` 的相对目录前缀，如 `netops-gateway/runbooks/` */
  prefix: string
  entries: KbCatalogItem[]
  children: KbFolderNode[]
  totalCount: number
  hasIndex: boolean
}

function compareEntriesInFolder(a: KbCatalogItem, b: KbCatalogItem): number {
  if (a.isIndex !== b.isIndex) return a.isIndex ? -1 : 1
  return a.path.localeCompare(b.path, undefined, { numeric: true })
}

/**
 * 将扁平的 HEAD 知识列表构造为任意深度的多级目录树：
 * - 每个目录下的 `INDEX.md` 自动置顶
 * - 章节文件（如 `01-arch.md`、`02-deploy.md`）与子目录按自然数字序排列
 */
export function buildKnowledgeTree(entries: KbCatalogItem[]): {
  rootEntries: KbCatalogItem[]
  folders: KbFolderNode[]
} {
  interface MutableNode {
    name: string
    prefix: string
    entries: KbCatalogItem[]
    childMap: Map<string, MutableNode>
  }

  const rootEntries: KbCatalogItem[] = []
  const topMap = new Map<string, MutableNode>()

  for (const item of entries) {
    const parts = item.path.split('/')
    if (parts.length <= 1) {
      rootEntries.push(item)
      continue
    }

    let currentMap = topMap
    let currentPrefix = ''
    let targetFolder: MutableNode | null = null

    for (let i = 0; i < parts.length - 1; i++) {
      const folderName = parts[i]!
      currentPrefix += `${folderName}/`
      let node = currentMap.get(folderName)
      if (!node) {
        node = {
          name: folderName,
          prefix: currentPrefix,
          entries: [],
          childMap: new Map(),
        }
        currentMap.set(folderName, node)
      }
      targetFolder = node
      currentMap = node.childMap
    }

    targetFolder?.entries.push(item)
  }

  rootEntries.sort(compareEntriesInFolder)

  function finalize(node: MutableNode): KbFolderNode {
    node.entries.sort(compareEntriesInFolder)
    const children = [...node.childMap.values()]
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
      .map(finalize)
    const childSum = children.reduce((acc, c) => acc + c.totalCount, 0)
    return {
      name: node.name,
      prefix: node.prefix,
      entries: node.entries,
      children,
      totalCount: node.entries.length + childSum,
      hasIndex: node.entries.some((e) => e.isIndex),
    }
  }

  const folders = [...topMap.values()]
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .map(finalize)

  return { rootEntries, folders }
}

function dirOfPath(relPath: string): string {
  const idx = relPath.lastIndexOf('/')
  return idx === -1 ? '' : relPath.slice(0, idx + 1)
}

/**
 * 计算当前文档在同一专题目录内的总纲入口、上一篇与下一篇，供连贯阅读翻页。
 */
export function computeSiblingNavigation(
  allHeadEntries: KbCatalogItem[],
  currentPath: string,
): {
  folderPrefix: string
  indexEntry: KbCatalogItem | null
  prevEntry: KbCatalogItem | null
  nextEntry: KbCatalogItem | null
} {
  const folderPrefix = dirOfPath(currentPath)
  const siblings = allHeadEntries
    .filter((e) => dirOfPath(e.path) === folderPrefix)
    .sort(compareEntriesInFolder)

  if (siblings.length <= 1) {
    return { folderPrefix, indexEntry: null, prevEntry: null, nextEntry: null }
  }

  const indexEntry = siblings.find((s) => s.isIndex && s.path !== currentPath) ?? null
  const idx = siblings.findIndex((s) => s.path === currentPath)
  if (idx === -1) {
    return { folderPrefix, indexEntry, prevEntry: null, nextEntry: null }
  }

  return {
    folderPrefix,
    indexEntry,
    prevEntry: idx > 0 ? siblings[idx - 1]! : null,
    nextEntry: idx < siblings.length - 1 ? siblings[idx + 1]! : null,
  }
}

export interface KbDiffLine {
  kind: 'meta' | 'hunk' | 'context' | 'add' | 'del'
  text: string
  oldLine: number | null
  newLine: number | null
}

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
 * 将行内划线删除（Redline）、行内批注（Comment）与双体裁门禁报错编译为确定性的 Agent 返工指令。
 */
export function buildRevisePrompt(input: {
  rootDir: string
  path: string
  kind?: KbEntryKind
  annotations: KbAnnotation[]
  lintIssues?: KbLintIssue[]
  globalNote?: string
}): string {
  const cleanRoot = input.rootDir.replace(/\/+$/, '')
  const targetAbs = `${cleanRoot}/${input.path}`
  const isArticle = input.kind === 'article'
  const kindRule = isArticle
    ? '体裁为 `kind: article`（须用 `## ` 分节，单节 ≤ 200 行）。'
    : '体裁为 `kind: card`（全文 ≤ 150 行；若属长篇原理请改为 `kind: article` 并按 `## ` 分节）。'

  const sections: string[] = [
    `请遵循工作目录 \`${cleanRoot}/AGENTS.md\` 的知识库维护规范，原地修订文件 \`${targetAbs}\`（相对路径 \`${input.path}\`）。`,
    '',
    '## 本次修订约束',
    `1. 只修改 \`${targetAbs}\` 这一处文件，${kindRule}`,
    '2. **严禁执行 `git add` 或 `git commit`**：只修改工作区文件，留给人工在 kb-web 审阅后 Approve 入库。',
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
 * 构造 PR 分支返工指令：引导 Agent 在 PR 对应 worktree 分支原地修订后 commit 并 push 更新 PR。
 */
export function buildPrRevisePrompt(input: {
  worktreePath: string
  prNumber: number
  branch: string
  path: string
  kind?: KbEntryKind
  annotations: KbAnnotation[]
  lintIssues?: KbLintIssue[]
  globalNote?: string
}): string {
  const cleanRoot = input.worktreePath.replace(/\/+$/, '')
  const targetAbs = `${cleanRoot}/${input.path}`
  const isArticle = input.kind === 'article'
  const kindRule = isArticle
    ? '体裁为 `kind: article`（须用 `## ` 分节，单节 ≤ 200 行）。'
    : '体裁为 `kind: card`（全文 ≤ 150 行；若属长篇原理请改为 `kind: article` 并按 `## ` 分节）。'

  const sections: string[] = [
    `请遵循工作目录 \`${cleanRoot}/AGENTS.md\` 的知识库维护规范，在 PR #${input.prNumber}（分支 \`${input.branch}\`）的 worktree 目录 \`${cleanRoot}\` 中修订文件 \`${targetAbs}\`。`,
    '',
    '## 本次 PR 返工约束',
    `1. 只修改 \`${targetAbs}\` 这一处文件，${kindRule}`,
    `2. 修改完成后请在 \`${cleanRoot}\` 执行 \`git add\`、\`git commit\` 并 \`git push origin ${input.branch}\` 更新 PR #${input.prNumber}。`,
    '3. **严禁切换或推送到 `main` 分支**。',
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
 * 构造专题级持续整理（Tidy）指令：驱动「实战词条 → 体系长文 / INDEX.md 总纲」的归纳演进。
 */
export function buildTidyPrompt(input: {
  rootDir: string
  folderPrefix: string
  extraInstruction?: string
}): string {
  const cleanRoot = input.rootDir.replace(/\/+$/, '')
  const targetDesc = input.folderPrefix
    ? `专题目录 \`${cleanRoot}/${input.folderPrefix.replace(/\/+$/, '')}\``
    : `知识库根目录 \`${cleanRoot}\``

  const lines = [
    `请遵循工作目录 \`${cleanRoot}/AGENTS.md\` 的知识库维护规范，对 ${targetDesc} 执行一次双层结构整理（Tidy）：`,
    '',
    '1. 区分慢变量（`INDEX.md` / `kind: article`）与快变量（`kind: card`），将零散词条中的共性规律归纳进 `INDEX.md` 或长文 `## ` 章节，并清理已被覆盖的临时碎词条；具体参数、命令与坑点保留为精悍的 `card`。',
    '2. 若现有目录已经清晰精炼、无重复与冲突，则不做无意义改动（Nothing to change）。',
    '3. 若仓库已绑定 GitHub `origin` 远端，请先拉出独立分支完成整理后通过 `gh pr create` 提交 PR（并切回 `main`）；若为纯本地仓库则留在工作区，严禁直接提交到 `main`。',
  ]

  if (input.extraInstruction?.trim()) {
    lines.push('', `人工附加整理意图：${input.extraInstruction.trim()}`)
  }

  return lines.join('\n')
}

export type KbTemplatePreset = 'card' | 'article' | 'index'

export function buildDefaultEntryTemplate(input: {
  preset?: KbTemplatePreset
  title: string
  when: string
  tags: string[]
}): string {
  const preset = input.preset ?? 'card'
  const quote = (s: string) =>
    /[:#\[\]{},&*!|>'"%@`]/.test(s) ? JSON.stringify(s) : s
  const tagsLine = input.tags.map((t) => quote(t.trim())).filter(Boolean).join(', ')

  if (preset === 'index') {
    return [
      '---',
      'kind: article',
      `title: ${quote(input.title.trim())}`,
      `when: ${quote(input.when.trim())}`,
      `tags: [${tagsLine}]`,
      '---',
      '',
      '一句话说明本专题解决什么核心领域问题，以及不可违背的顶层边界。',
      '',
      '## 全局架构与核心原则',
      '',
      '- ',
      '',
      '## 章节与实操词条导航',
      '',
      '| 场景 / 问题 | 对应文档 | 类型 |',
      '| --- | --- | --- |',
      '| 理解核心原理与架构 | `01-architecture.md` | 体系长文 |',
      '| 具体设备参数与标准操作 | `runbooks/...` | 原子词条 |',
      '',
    ].join('\n')
  }

  if (preset === 'article') {
    return [
      '---',
      'kind: article',
      `title: ${quote(input.title.trim())}`,
      `when: ${quote(input.when.trim())}`,
      `tags: [${tagsLine}]`,
      '---',
      '',
      '一句话点明本文的核心设计论断与适用边界（Router 按节切片时会附带本导言）。',
      '',
      '## 核心原理与设计取舍',
      '',
      '- ',
      '',
      '## 架构机制与关键流程',
      '',
      '- ',
      '',
      '## 架构边界与常见反模式',
      '',
      '- ',
      '',
    ].join('\n')
  }

  return [
    '---',
    `title: ${quote(input.title.trim())}`,
    `when: ${quote(input.when.trim())}`,
    `tags: [${tagsLine}]`,
    '---',
    '',
    '## 核心结论与现场参数',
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
