import type {
  KbCatalogItem,
  KbCatalogQuery,
  KbDocItem,
  KbLintIssue,
  KbParsedEntry,
} from './types.ts'

/** 单篇知识最大行数上限：强制原子化与精炼表达。 */
export const MAX_ENTRY_LINES = 150

/**
 * 规范化并校验知识库内相对路径：
 * - 必须是相对路径、以 `.md` 结尾
 * - 禁止空路径、绝对路径、`..`、控制字符、反斜杠或 `.git` 段
 */
export function normalizeEntryPath(rawPath: string): { ok: true; path: string } | { ok: false; message: string } {
  const trimmed = rawPath.trim().replace(/^\/+/, '')
  if (!trimmed) {
    return { ok: false, message: '词条路径不能为空' }
  }
  if (rawPath.startsWith('/') || rawPath.includes('\\') || /[\x00-\x1f]/.test(rawPath)) {
    return { ok: false, message: '词条路径必须是使用正斜杠的相对路径' }
  }
  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return { ok: false, message: `词条路径包含非法段: "${rawPath}"` }
    }
    if (seg === '.git' || seg.startsWith('.kb-')) {
      return { ok: false, message: `禁止访问受保护目录: "${seg}"` }
    }
  }
  const normalized = segments.join('/')
  if (!normalized.toLowerCase().endsWith('.md')) {
    return { ok: false, message: '知识词条必须是 .md 文件' }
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
  // 末尾常规换行不额外多算一行空行
  if (parts.length > 1 && parts[parts.length - 1] === '') {
    return parts.length - 1
  }
  return parts.length
}

/**
 * 解析知识词条的 YAML Frontmatter（title / when / tags）与正文。
 */
export function parseEntryContent(raw: string): KbParsedEntry {
  const normalized = raw.replace(/\r\n/g, '\n')
  const lineCount = countLines(normalized)
  const lines = normalized.split('\n')

  if (lines[0]?.trim() !== '---') {
    return {
      title: '',
      when: '',
      tags: [],
      body: normalized.trim(),
      raw: normalized,
      lineCount,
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
    return {
      title: '',
      when: '',
      tags: [],
      body: normalized.trim(),
      raw: normalized,
      lineCount,
      hasFrontmatter: false,
    }
  }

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

    if (key === 'title') {
      title = unquoteScalar(rest)
    } else if (key === 'when') {
      when = unquoteScalar(rest)
    } else if (key === 'tags') {
      if (!rest) {
        activeListKey = 'tags'
      } else if (rest.startsWith('[') && rest.endsWith(']')) {
        rawTags.push(...parseInlineList(rest))
      } else {
        // 兼容逗号或空格分隔简写
        for (const piece of rest.split(',')) {
          const v = unquoteScalar(piece)
          if (v) rawTags.push(v)
        }
      }
    }
  }

  const body = lines.slice(endIdx + 1).join('\n').replace(/^\n+/, '').trimEnd()

  return {
    title,
    when,
    tags: dedupeTags(rawTags),
    body,
    raw: normalized,
    lineCount,
    hasFrontmatter: true,
  }
}

/**
 * 序列化标准词条 Markdown。
 */
export function serializeEntry(input: {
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
  return [
    '---',
    `title: ${quoteIfNeeded(input.title)}`,
    `when: ${quoteIfNeeded(input.when)}`,
    `tags: [${tagsText}]`,
    '---',
    '',
    cleanBody,
    '',
  ].join('\n')
}

/**
 * 门禁校验器：不满足结构规范的知识禁止合入 Git HEAD。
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
  }

  if (parsed.lineCount > MAX_ENTRY_LINES) {
    issues.push({
      code: 'too_long',
      message: `篇幅超过 ${MAX_ENTRY_LINES} 行上限（当前 ${parsed.lineCount} 行），请拆分或删减冗余背景`,
      line: MAX_ENTRY_LINES + 1,
    })
  }

  return { parsed, issues }
}

/**
 * 标签匹配规则：
 * - 查询 `device:nm105` 精确匹配 `device:nm105`（大小写不敏感）
 * - 查询裸词 `nm105` 可匹配 `nm105` 或任意 `<prefix>:nm105`
 */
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
 * 在内存中的 HEAD 词条集合上执行结构化目录过滤与相关性排序。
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
      const bodyLower = doc.body.toLowerCase()

      let allHit = true
      for (const kw of keywords) {
        let hitScore = 0
        if (titleLower.includes(kw)) hitScore += 8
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

    scored.push({
      item: {
        path: doc.path,
        title: doc.title || doc.path,
        when: doc.when,
        tags: doc.tags,
        lineCount: doc.lineCount,
      },
      score: matchedTagCount * 20 + kwScore,
    })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.item.path.localeCompare(b.item.path)
  })

  return scored.map((s) => s.item)
}

/**
 * 为未跟踪新增（A）或整篇删除（D）构造统一的 unified diff 文本，并统计增删行数。
 */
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
