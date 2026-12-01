import type {
  KbCatalogItem,
  KbCatalogQuery,
  KbDocItem,
  KbEntryKind,
  KbLintIssue,
  KbParsedEntry,
  KbSearchSnippet,
  KbSectionOutline,
  KbSectionSummary,
} from './types.ts'

/** 原子词条（card）单篇最大行数上限。 */
export const MAX_CARD_LINES = 150
/** 向后兼容别名。 */
export const MAX_ENTRY_LINES = MAX_CARD_LINES
/** 体系长文（article）单个 `##` 二级章节的最大行数上限。 */
export const MAX_SECTION_LINES = 200

/** 判断路径是否为某个专题目录的总纲入口 `INDEX.md`。 */
export function isIndexPath(relPath: string): boolean {
  const base = relPath.split('/').pop() ?? relPath
  return base.toUpperCase() === 'INDEX.MD'
}

/**
 * 生成稳定的标题锚点 slug（保留中英文与数字，空白折成短横线）。
 */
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
 * 规范化并校验知识库内相对路径：
 * - 必须是相对路径、以 `.md` 结尾
 * - 禁止空路径、绝对路径、`..`、控制字符、反斜杠或 `.git` 段
 */
export function normalizeEntryPath(rawPath: string): { ok: true; path: string } | { ok: false; message: string } {
  const trimmed = rawPath.trim().replace(/^\/+/, '')
  if (!trimmed) {
    return { ok: false, message: '文档路径不能为空' }
  }
  if (rawPath.startsWith('/') || rawPath.includes('\\') || /[\x00-\x1f]/.test(rawPath)) {
    return { ok: false, message: '文档路径必须是使用正斜杠的相对路径' }
  }
  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return { ok: false, message: `文档路径包含非法段: "${rawPath}"` }
    }
    if (seg.startsWith('.')) {
      return { ok: false, message: `禁止访问隐藏或受保护路径: "${seg}"` }
    }
  }
  const normalized = segments.join('/')
  const upper = normalized.toUpperCase()
  if (upper === 'AGENTS.MD' || upper === 'README.MD') {
    return { ok: false, message: `${normalized} 为仓库元文件，不作为知识条目管理` }
  }
  if (!normalized.toLowerCase().endsWith('.md')) {
    return { ok: false, message: '知识文档必须是 .md 文件' }
  }
  return { ok: true, path: normalized }
}

function unquoteScalar(raw: string): string {
  const s = raw.trim()
  if (s.length >= 2) {
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.slice(1, -1).trim()
    }
  }
  return s
}

function parseInlineList(raw: string): string[] {
  const inner = raw.slice(1, -1).trim()
  if (!inner) return []
  const items: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ',') {
      const cleaned = unquoteScalar(current)
      if (cleaned) items.push(cleaned)
      current = ''
      continue
    }
    current += ch
  }
  const tail = unquoteScalar(current)
  if (tail) items.push(tail)
  return items
}

function dedupeTags(tags: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tags) {
    const t = raw.trim()
    if (!t || seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  return out
}

export function countLines(text: string): number {
  if (!text) return 0
  const normalized = text.replace(/\r\n/g, '\n')
  const parts = normalized.split('\n')
  if (parts.length > 1 && parts[parts.length - 1] === '') {
    return parts.length - 1
  }
  return parts.length
}

/**
 * 提取正文中的 `##` / `###` 章节结构（自动跳过围栏代码块内部）。
 */
export function extractMarkdownSections(
  body: string,
  bodyStartLine = 1,
): KbSectionOutline[] {
  const normalized = body.replace(/\r\n/g, '\n')
  if (!normalized.trim()) return []
  const lines = normalized.split('\n')
  const rawHeadings: Array<{
    heading: string
    slug: string
    level: 2 | 3
    lineIndex: number
  }> = []

  let activeFence: string | null = null
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!
      if (!activeFence) {
        activeFence = marker
      } else if (trimmed.startsWith(activeFence.repeat(3))) {
        activeFence = null
      }
      continue
    }
    if (activeFence) continue

    const hMatch = /^(#{2,3})\s+(.+)$/.exec(trimmed)
    if (hMatch) {
      const level = hMatch[1]!.length as 2 | 3
      const heading = hMatch[2]!.replace(/\s+#+\s*$/, '').trim()
      if (heading) {
        rawHeadings.push({
          heading,
          slug: slugifyHeading(heading),
          level,
          lineIndex: i,
        })
      }
    }
  }

  return rawHeadings.map((item, idx) => {
    let endLineIndex = lines.length - 1
    for (let j = idx + 1; j < rawHeadings.length; j++) {
      if (rawHeadings[j]!.level <= item.level) {
        endLineIndex = rawHeadings[j]!.lineIndex - 1
        break
      }
    }
    // 去掉章节末尾多余空行以反映真实章节跨度
    while (endLineIndex > item.lineIndex && lines[endLineIndex]?.trim() === '') {
      endLineIndex--
    }
    const startLine = bodyStartLine + item.lineIndex
    const endLine = bodyStartLine + endLineIndex
    return {
      heading: item.heading,
      slug: item.slug,
      level: item.level,
      startLine,
      endLine,
      lineCount: endLine - startLine + 1,
    }
  })
}

/**
 * 将详细大纲压缩为 `/api/catalog` 友好的二级章节目录摘要（附带子标题列表）。
 */
export function summarizeSections(sections: KbSectionOutline[]): KbSectionSummary[] {
  const result: KbSectionSummary[] = []
  for (const sec of sections) {
    if (sec.level === 2) {
      result.push({
        heading: sec.heading,
        slug: sec.slug,
        lineCount: sec.lineCount,
      })
    } else if (sec.level === 3) {
      const lastH2 = result[result.length - 1]
      if (lastH2) {
        if (!lastH2.subheadings) lastH2.subheadings = []
        lastH2.subheadings.push(sec.heading)
      } else {
        result.push({
          heading: sec.heading,
          slug: sec.slug,
          lineCount: sec.lineCount,
        })
      }
    }
  }
  return result
}

/**
 * 解析知识文档的 YAML Frontmatter（kind / title / when / tags）、正文与章节大纲。
 */
export function parseEntryContent(raw: string): KbParsedEntry {
  const normalized = raw.replace(/\r\n/g, '\n')
  const lineCount = countLines(normalized)
  const lines = normalized.split('\n')

  if (lines[0]?.trim() !== '---') {
    const body = normalized.trim()
    return {
      kind: 'card',
      rawKind: null,
      title: '',
      when: '',
      tags: [],
      body,
      raw: normalized,
      lineCount,
      bodyStartLine: 1,
      sections: extractMarkdownSections(body, 1),
      hasFrontmatter: false,
    }
  }

  let endIdx = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === '---') {
      endIdx = i
      break
    }
  }

  if (endIdx === -1) {
    const body = normalized.trim()
    return {
      kind: 'card',
      rawKind: null,
      title: '',
      when: '',
      tags: [],
      body,
      raw: normalized,
      lineCount,
      bodyStartLine: 1,
      sections: extractMarkdownSections(body, 1),
      hasFrontmatter: false,
    }
  }

  let rawKind: string | null = null
  let title = ''
  let when = ''
  const rawTags: string[] = []
  let activeListKey: string | null = null

  for (let i = 1; i < endIdx; i++) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const listMatch = /^\s*-\s+(.+)$/.exec(line)
    if (listMatch && activeListKey === 'tags') {
      const val = unquoteScalar(listMatch[1]!)
      if (val) rawTags.push(val)
      continue
    }

    const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!kvMatch) {
      activeListKey = null
      continue
    }

    const key = kvMatch[1]!.toLowerCase()
    const rest = kvMatch[2]!.trim()
    activeListKey = null

    if (key === 'kind' || key === 'type') {
      rawKind = unquoteScalar(rest).toLowerCase()
    } else if (key === 'title') {
      title = unquoteScalar(rest)
    } else if (key === 'when') {
      when = unquoteScalar(rest)
    } else if (key === 'tags') {
      if (!rest) {
        activeListKey = 'tags'
      } else if (rest.startsWith('[') && rest.endsWith(']')) {
        rawTags.push(...parseInlineList(rest))
      } else {
        for (const piece of rest.split(',')) {
          const v = unquoteScalar(piece)
          if (v) rawTags.push(v)
        }
      }
    }
  }

  let firstBodyLineIdx = endIdx + 1
  while (firstBodyLineIdx < lines.length && lines[firstBodyLineIdx]?.trim() === '') {
    firstBodyLineIdx++
  }
  const bodyStartLine = firstBodyLineIdx + 1
  const body = lines.slice(firstBodyLineIdx).join('\n').trimEnd()
  const kind: KbEntryKind = rawKind === 'article' ? 'article' : 'card'

  return {
    kind,
    rawKind,
    title,
    when,
    tags: dedupeTags(rawTags),
    body,
    raw: normalized,
    lineCount,
    bodyStartLine,
    sections: extractMarkdownSections(body, bodyStartLine),
    hasFrontmatter: true,
  }
}

/**
 * 序列化标准知识 Markdown（支持 card 与 article 两种体裁）。
 */
export function serializeEntry(input: {
  kind?: KbEntryKind
  title: string
  when: string
  tags: string[]
  body: string
}): string {
  const quoteIfNeeded = (val: string) => {
    const clean = val.replace(/\r?\n/g, ' ').trim()
    if (/[:#\[\]{},&*!|>'"%@`]/.test(clean)) {
      return JSON.stringify(clean)
    }
    return clean
  }
  const tagsText = input.tags.map((t) => quoteIfNeeded(t.trim())).filter(Boolean).join(', ')
  const cleanBody = input.body.replace(/\r\n/g, '\n').replace(/^\n+/, '').trimEnd()
  const headerLines = ['---']
  if (input.kind === 'article') {
    headerLines.push('kind: article')
  }
  headerLines.push(
    `title: ${quoteIfNeeded(input.title)}`,
    `when: ${quoteIfNeeded(input.when)}`,
    `tags: [${tagsText}]`,
    '---',
    '',
    cleanBody,
    '',
  )
  return headerLines.join('\n')
}

/**
 * 双体裁门禁校验器：
 * - `card`（默认）：单篇总行数 ≤ 150 行
 * - `article`（体系长文）：不限总行数，但必须包含 `##` 逻辑章节且每个 `##` 章节 ≤ 200 行
 */
export function lintEntry(relPath: string, rawContent: string): {
  parsed: KbParsedEntry
  issues: KbLintIssue[]
} {
  const issues: KbLintIssue[] = []
  const pathCheck = normalizeEntryPath(relPath)
  if (!pathCheck.ok) {
    issues.push({ code: 'invalid_path', message: pathCheck.message })
  }

  const parsed = parseEntryContent(rawContent)

  if (!parsed.hasFrontmatter) {
    issues.push({
      code: 'missing_frontmatter',
      message: '缺少顶部 YAML Frontmatter（需包含 title、when、tags）',
      line: 1,
    })
  } else {
    if (parsed.rawKind !== null && parsed.rawKind !== '' && parsed.rawKind !== 'card' && parsed.rawKind !== 'article') {
      issues.push({
        code: 'invalid_kind',
        message: `Frontmatter kind "${parsed.rawKind}" 非法：仅支持 card（原子词条）或 article（体系长文）`,
        line: 1,
      })
    }
    if (!parsed.title) {
      issues.push({
        code: 'missing_title',
        message: 'Frontmatter 缺少必填字段 title（单行标题）',
        line: 1,
      })
    }
    if (!parsed.when) {
      issues.push({
        code: 'missing_when',
        message: 'Frontmatter 缺少必填字段 when（说明 Router Agent 何时必读本篇）',
        line: 1,
      })
    }
    if (parsed.tags.length === 0) {
      issues.push({
        code: 'missing_tags',
        message: 'Frontmatter 至少声明 1 个标签（如 project:xxx、device:xxx、role:xxx）',
        line: 1,
      })
    }
  }

  if (!parsed.body.trim()) {
    issues.push({
      code: 'empty_body',
      message: '知识正文不能为空',
    })
    return { parsed, issues }
  }

  if (parsed.kind === 'card') {
    if (parsed.lineCount > MAX_CARD_LINES) {
      issues.push({
        code: 'too_long',
        message: `原子词条（card）超过 ${MAX_CARD_LINES} 行上限（当前 ${parsed.lineCount} 行）：请精简拆分，或将体系化长文声明为 kind: article 并按 ## 章节组织`,
        line: MAX_CARD_LINES + 1,
      })
    }
  } else {
    const h2Sections = parsed.sections.filter((s) => s.level === 2)
    if (h2Sections.length === 0) {
      issues.push({
        code: 'article_missing_sections',
        message: '体系长文（kind: article）必须使用 `## ` 二级标题划分逻辑章节，以便生成大纲并支持 Router 按节切片',
        line: parsed.bodyStartLine,
      })
    } else {
      const firstH2 = h2Sections[0]!
      const preambleLines = firstH2.startLine - parsed.bodyStartLine
      if (preambleLines > MAX_SECTION_LINES) {
        issues.push({
          code: 'section_too_long',
          message: `长文导言部分超过 ${MAX_SECTION_LINES} 行上限（当前 ${preambleLines} 行），请尽早用 ## 划分章节`,
          line: parsed.bodyStartLine,
        })
      }
      for (const sec of h2Sections) {
        if (sec.lineCount > MAX_SECTION_LINES) {
          issues.push({
            code: 'section_too_long',
            message: `章节「${sec.heading}」超过 ${MAX_SECTION_LINES} 行上限（当前 ${sec.lineCount} 行），请拆分为更细的 ## 章节`,
            line: sec.startLine,
          })
        }
      }
    }
  }

  return { parsed, issues }
}

/**
 * 拆分 `path/to/doc.md#章节名` 请求描述符。
 */
export function splitDocSpec(rawSpec: string): { pathPart: string; sectionRef: string | null } {
  const trimmed = rawSpec.trim()
  const hashIdx = trimmed.indexOf('#')
  if (hashIdx === -1) {
    return { pathPart: trimmed, sectionRef: null }
  }
  const pathPart = trimmed.slice(0, hashIdx).trim()
  const sectionRef = trimmed.slice(hashIdx + 1).trim()
  return { pathPart, sectionRef: sectionRef || null }
}

/**
 * 按 `#章节标题` 或 `#slug` 从完整文档中精确切出目标章节（附带简短导言，保留完整元信息）。
 */
export function sliceDocBySection(doc: KbDocItem, sectionQuery: string): KbDocItem | null {
  const parsed = parseEntryContent(doc.raw)
  if (parsed.sections.length === 0) return null

  const targetLower = sectionQuery.trim().toLowerCase()
  const targetSlug = slugifyHeading(sectionQuery)

  const matched =
    parsed.sections.find((s) => s.heading.toLowerCase() === targetLower) ??
    parsed.sections.find((s) => s.slug === targetSlug && targetSlug.length > 0) ??
    parsed.sections.find((s) => s.heading.toLowerCase().includes(targetLower))

  if (!matched) return null

  const rawLines = parsed.raw.split('\n')
  const sectionSlice = rawLines.slice(matched.startLine - 1, matched.endLine).join('\n').trimEnd()

  // 若文章首个 ## 之前有一段简短导言（≤ 25 行），一并附上避免丢失顶层前提
  const firstHeadingLine = parsed.sections[0]!.startLine
  let preamble = ''
  if (firstHeadingLine > parsed.bodyStartLine) {
    const preLines = rawLines.slice(parsed.bodyStartLine - 1, firstHeadingLine - 1)
    if (preLines.length <= 25) {
      const cleaned = preLines.join('\n').trim()
      if (cleaned) preamble = `${cleaned}\n\n`
    }
  }

  const slicedBody = `${preamble}${sectionSlice}`
  return {
    ...doc,
    body: slicedBody,
    lineCount: countLines(slicedBody),
    slicedSection: matched.heading,
  }
}

export function entryMatchesTag(entryTags: string[], queryTag: string): boolean {
  const needle = queryTag.trim().toLowerCase()
  if (!needle) return true
  const hasColon = needle.includes(':')
  for (const raw of entryTags) {
    const t = raw.toLowerCase()
    if (t === needle) return true
    if (!hasColon) {
      const idx = t.indexOf(':')
      if (idx !== -1 && t.slice(idx + 1) === needle) return true
    }
  }
  return false
}

/**
 * 在内存中的 HEAD 知识集合上执行结构化过滤与相关性排序（含章节大纲匹配与 INDEX.md 总纲优先）。
 */
export function filterAndRankCatalog(docs: KbDocItem[], query: KbCatalogQuery): KbCatalogItem[] {
  const prefix = query.prefix ? query.prefix.trim().replace(/^\/+/, '') : ''
  const tags = (query.tags ?? []).map((t) => t.trim()).filter(Boolean)
  const matchMode = query.match === 'all' ? 'all' : 'any'
  const keywords = (query.q ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  const scored: Array<{ item: KbCatalogItem; score: number }> = []

  for (const doc of docs) {
    if (query.kind && doc.kind !== query.kind) continue
    if (prefix && !doc.path.startsWith(prefix)) continue

    let matchedTagCount = 0
    if (tags.length > 0) {
      for (const qt of tags) {
        if (entryMatchesTag(doc.tags, qt)) matchedTagCount++
      }
      if (matchMode === 'all' && matchedTagCount < tags.length) continue
      if (matchMode === 'any' && matchedTagCount === 0) continue
    }

    let kwScore = 0
    if (keywords.length > 0) {
      const pathLower = doc.path.toLowerCase()
      const titleLower = doc.title.toLowerCase()
      const whenLower = doc.when.toLowerCase()
      const tagsLower = doc.tags.join(' ').toLowerCase()
      const sectionsLower = doc.sections
        .map((s) => `${s.heading} ${(s.subheadings ?? []).join(' ')}`)
        .join(' ')
        .toLowerCase()
      const bodyLower = doc.body.toLowerCase()

      let allHit = true
      for (const kw of keywords) {
        let hitScore = 0
        if (titleLower.includes(kw)) hitScore += 8
        if (sectionsLower.includes(kw)) hitScore += 7
        if (whenLower.includes(kw)) hitScore += 6
        if (tagsLower.includes(kw)) hitScore += 6
        if (pathLower.includes(kw)) hitScore += 5
        if (bodyLower.includes(kw)) hitScore += 1
        if (hitScore === 0) {
          allHit = false
          break
        }
        kwScore += hitScore
      }
      if (!allHit) continue
    }

    const indexBonus = doc.isIndex ? 3 : 0

    scored.push({
      item: {
        path: doc.path,
        kind: doc.kind,
        isIndex: doc.isIndex,
        title: doc.title || doc.path,
        when: doc.when,
        tags: doc.tags,
        lineCount: doc.lineCount,
        sections: doc.sections,
      },
      score: matchedTagCount * 20 + kwScore + indexBonus,
    })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.item.isIndex !== b.item.isIndex) return a.item.isIndex ? -1 : 1
    return a.item.path.localeCompare(b.item.path, undefined, { numeric: true })
  })

  return scored.map((s) => s.item)
}

export function buildSyntheticDiff(
  relPath: string,
  oldText: string | null,
  newText: string | null,
): { diff: string; addedLines: number; removedLines: number } {
  const splitContentLines = (txt: string | null): string[] => {
    if (txt === null || txt === '') return []
    const norm = txt.replace(/\r\n/g, '\n')
    const arr = norm.split('\n')
    if (arr.length > 0 && arr[arr.length - 1] === '') arr.pop()
    return arr
  }

  const oldLines = splitContentLines(oldText)
  const newLines = splitContentLines(newText)

  if (oldText === null && newText !== null) {
    const header = [
      `diff --git a/${relPath} b/${relPath}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${relPath}`,
      `@@ -0,0 +1,${newLines.length} @@`,
    ]
    const body = newLines.map((l) => `+${l}`)
    return {
      diff: [...header, ...body].join('\n'),
      addedLines: newLines.length,
      removedLines: 0,
    }
  }

  if (oldText !== null && newText === null) {
    const header = [
      `diff --git a/${relPath} b/${relPath}`,
      'deleted file mode 100644',
      `--- a/${relPath}`,
      '+++ /dev/null',
      `@@ -1,${oldLines.length} +0,0 @@`,
    ]
    const body = oldLines.map((l) => `-${l}`)
    return {
      diff: [...header, ...body].join('\n'),
      addedLines: 0,
      removedLines: oldLines.length,
    }
  }

  return { diff: '', addedLines: 0, removedLines: 0 }
}

export function countDiffStats(diffText: string): { addedLines: number; removedLines: number } {
  let addedLines = 0
  let removedLines = 0
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) addedLines++
    else if (line.startsWith('-')) removedLines++
  }
  return { addedLines, removedLines }
}

/**
 * 极简单一检索接口抽象：
 * 接收自由查询字符串 `query`（无需固定三维标签），在 Git HEAD 知识集合中按任意 token 召回，
 * 自动对体系长文（article）定位最佳匹配章节并切片，对原子词条（card）返回完整正文。
 */
export function searchHeadSnippets(
  docs: KbDocItem[],
  rawQuery: string,
  limit = 6,
): KbSearchSnippet[] {
  const safeLimit = Math.max(1, Math.min(20, Math.floor(limit || 6)))
  const rawTokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/[\s,，;；/、|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)

  if (rawTokens.length === 0) {
    return docs.slice(0, safeLimit).map((doc) => ({
      ref: doc.path,
      path: doc.path,
      kind: doc.kind,
      isIndex: doc.isIndex,
      title: doc.title,
      when: doc.when,
      tags: doc.tags,
      slicedSection: null,
      content: doc.body,
      lineCount: doc.lineCount,
      score: doc.isIndex ? 3 : 1,
    }))
  }

  const results: KbSearchSnippet[] = []

  for (const doc of docs) {
    const titleLower = doc.title.toLowerCase()
    const whenLower = doc.when.toLowerCase()
    const pathLower = doc.path.toLowerCase()
    const tagsLower = doc.tags.join(' ').toLowerCase()
    const bodyLower = doc.body.toLowerCase()

    let docScore = 0
    for (const token of rawTokens) {
      const bare = token.includes(':') ? token.slice(token.indexOf(':') + 1) : token
      if (!bare) continue
      if (doc.tags.some((t) => entryMatchesTag([t], token) || entryMatchesTag([t], bare))) {
        docScore += 12
      } else if (tagsLower.includes(bare)) {
        docScore += 8
      }
      if (titleLower.includes(bare)) docScore += 10
      if (whenLower.includes(bare)) docScore += 8
      if (pathLower.includes(bare)) docScore += 6
      if (bodyLower.includes(bare)) docScore += 2
    }

    if (docScore === 0) continue
    if (doc.isIndex) docScore += 2

    if (doc.kind === 'article' && doc.sections.length > 0) {
      let bestHeading: string | null = null
      let bestSecScore = 0
      for (const sec of doc.sections) {
        const secText = `${sec.heading} ${(sec.subheadings ?? []).join(' ')}`.toLowerCase()
        const sliced = sliceDocBySection(doc, sec.heading)
        const secBodyLower = (sliced?.body ?? '').toLowerCase()
        let secScore = 0
        for (const token of rawTokens) {
          const bare = token.includes(':') ? token.slice(token.indexOf(':') + 1) : token
          if (!bare) continue
          if (secText.includes(bare)) secScore += 9
          if (secBodyLower.includes(bare)) secScore += 3
        }
        if (secScore > bestSecScore) {
          bestSecScore = secScore
          bestHeading = sec.heading
        }
      }

      if (bestHeading) {
        const sliced = sliceDocBySection(doc, bestHeading)
        if (sliced) {
          results.push({
            ref: `${doc.path}#${bestHeading}`,
            path: doc.path,
            kind: doc.kind,
            isIndex: doc.isIndex,
            title: doc.title,
            when: doc.when,
            tags: doc.tags,
            slicedSection: bestHeading,
            content: sliced.body,
            lineCount: sliced.lineCount,
            score: docScore + bestSecScore,
          })
          continue
        }
      }
    }

    results.push({
      ref: doc.path,
      path: doc.path,
      kind: doc.kind,
      isIndex: doc.isIndex,
      title: doc.title,
      when: doc.when,
      tags: doc.tags,
      slicedSection: null,
      content: doc.body,
      lineCount: doc.lineCount,
      score: docScore,
    })
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.isIndex !== b.isIndex) return a.isIndex ? -1 : 1
    return a.ref.localeCompare(b.ref, undefined, { numeric: true })
  })

  return results.slice(0, safeLimit)
}
