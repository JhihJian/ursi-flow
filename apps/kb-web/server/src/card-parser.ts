import type {
  KbCardKind,
  KbDraftStructurePortInput,
  KbLintIssue,
  KbParsedCardFile,
  KbRawBranchPort,
  KbWordStats,
} from './types.ts'

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g
const WORD_TOKEN_RE = /[A-Za-z0-9]+(?:[._/:@+-][A-Za-z0-9]+)*/g
const CLOSED_SVG_RE = /<svg\b[^>]*>[\s\S]*?<\/svg>/gi
const ANY_SVG_TAG_RE = /<\/?svg\b/i
const FORBIDDEN_TITLE_CHAR_RE = /[\/\\:*?"<>|\r\n\x00-\x1f]/

export const NURSERY_ID = 'S0'
export const NURSERY_TITLE = '未分化前沿苗圃'
export const NURSERY_FILENAME = `${NURSERY_ID}-${NURSERY_TITLE}.md`

const RESERVED_ROOT_FILES = new Set(['AGENTS.md', 'README.md'])

export function isIgnoredRootFile(name: string): boolean {
  return name.startsWith('.') || RESERVED_ROOT_FILES.has(name)
}

export interface ClassifiedCardId {
  valid: boolean
  kind: KbCardKind
  isNursery: boolean
  rootNumber: number | null
  twinSuffix: string | null
  mainId: string | null
}

export function classifyCardId(rawId: string): ClassifiedCardId {
  const trimmed = rawId.trim()
  const structMatch = /^S(0|[1-9]\d*)$/.exec(trimmed)
  if (structMatch) {
    const num = Number(structMatch[1])
    return {
      valid: true,
      kind: 'structure',
      isNursery: num === 0,
      rootNumber: num,
      twinSuffix: null,
      mainId: null,
    }
  }

  const mainMatch = /^([1-9]\d*)$/.exec(trimmed)
  if (mainMatch) {
    return {
      valid: true,
      kind: 'knowledge',
      isNursery: false,
      rootNumber: Number(mainMatch[1]),
      twinSuffix: null,
      mainId: trimmed,
    }
  }

  const twinMatch = /^([1-9]\d*)([a-z])$/.exec(trimmed)
  if (twinMatch) {
    return {
      valid: true,
      kind: 'knowledge',
      isNursery: false,
      rootNumber: Number(twinMatch[1]),
      twinSuffix: twinMatch[2]!,
      mainId: twinMatch[1]!,
    }
  }

  return {
    valid: false,
    kind: 'knowledge',
    isNursery: false,
    rootNumber: null,
    twinSuffix: null,
    mainId: null,
  }
}

export function compareCardIds(a: string, b: string): number {
  const ca = classifyCardId(a)
  const cb = classifyCardId(b)
  if (ca.kind !== cb.kind) {
    return ca.kind === 'structure' ? -1 : 1
  }
  if (ca.rootNumber !== null && cb.rootNumber !== null && ca.rootNumber !== cb.rootNumber) {
    return ca.rootNumber - cb.rootNumber
  }
  const sa = ca.twinSuffix ?? ''
  const sb = cb.twinSuffix ?? ''
  if (sa !== sb) return sa.localeCompare(sb)
  return a.localeCompare(b)
}

/**
 * 混合字数统计：
 * - 完整剥离 `<svg>...</svg>` 图形块（SVG 完全不计入字数），同时统计 SVG 数量与未闭合异常
 * - 每个中日韩（CJK）字符计 1 字
 * - 连续拉丁字母、数字或标识符序列按词切分计 1 字
 */
export function countCardWords(markdownText: string): KbWordStats {
  let svgCount = 0
  const withoutSvg = markdownText.replace(CLOSED_SVG_RE, () => {
    svgCount += 1
    return ' '
  })
  const hasUnclosedSvg = ANY_SVG_TAG_RE.test(withoutSvg)

  const cjkMatches = withoutSvg.match(CJK_CHAR_RE)
  const cjkChars = cjkMatches ? cjkMatches.length : 0

  const nonCjk = withoutSvg.replace(CJK_CHAR_RE, ' ')
  const wordMatches = nonCjk.match(WORD_TOKEN_RE)
  const wordTokens = wordMatches ? wordMatches.length : 0

  return {
    total: cjkChars + wordTokens,
    cjkChars,
    wordTokens,
    svgCount,
    hasUnclosedSvg,
  }
}

export function countInlineWords(text: string): number {
  const cjkMatches = text.match(CJK_CHAR_RE)
  const cjkChars = cjkMatches ? cjkMatches.length : 0
  const nonCjk = text.replace(CJK_CHAR_RE, ' ')
  const wordMatches = nonCjk.match(WORD_TOKEN_RE)
  const wordTokens = wordMatches ? wordMatches.length : 0
  return cjkChars + wordTokens
}

export function extractSvgTextForIndex(markdownText: string): string {
  const svgLabels: string[] = []
  const withoutSvg = markdownText.replace(CLOSED_SVG_RE, (svgBlock) => {
    const textTagRe = /<(?:text|tspan|title|desc)\b[^>]*>([\s\S]*?)<\/(?:text|tspan|title|desc)>/gi
    let m: RegExpExecArray | null
    while ((m = textTagRe.exec(svgBlock)) !== null) {
      const inner = m[1]!.replace(/<[^>]+>/g, ' ').trim()
      if (inner) svgLabels.push(inner)
    }
    return ' '
  })
  return svgLabels.length > 0 ? `${withoutSvg}\n${svgLabels.join(' ')}` : withoutSvg
}

export function buildCardFilename(id: string, title: string): string {
  return `${id.trim()}-${title.trim()}.md`
}

export function splitCardFilename(filename: string): {
  ok: boolean
  fileId: string | null
  fileTitle: string | null
} {
  if (!filename.endsWith('.md') || filename.includes('/') || filename.includes('\\')) {
    return { ok: false, fileId: null, fileTitle: null }
  }
  const stem = filename.slice(0, -3)
  const dashIdx = stem.indexOf('-')
  if (dashIdx <= 0 || dashIdx === stem.length - 1) {
    return { ok: false, fileId: null, fileTitle: null }
  }
  return {
    ok: true,
    fileId: stem.slice(0, dashIdx),
    fileTitle: stem.slice(dashIdx + 1),
  }
}

function stripScalarQuotes(raw: string): string {
  const s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim()
  }
  return s
}

function parseYamlStringArray(inlineVal: string, followingLines: string[]): {
  items: string[]
  consumedLines: number
} {
  const trimmed = inlineVal.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return { items: [], consumedLines: 0 }
    const items = inner
      .split(',')
      .map((part) => stripScalarQuotes(part))
      .filter(Boolean)
    return { items, consumedLines: 0 }
  }
  if (!trimmed) {
    const items: string[] = []
    let consumed = 0
    for (const line of followingLines) {
      const m = /^\s*-\s*(.+)$/.exec(line)
      if (!m) break
      const v = stripScalarQuotes(m[1]!)
      if (v) items.push(v)
      consumed += 1
    }
    return { items, consumedLines: consumed }
  }
  return { items: [stripScalarQuotes(trimmed)], consumedLines: 0 }
}

function parseFrontmatterBlock(raw: string): {
  hasFrontmatter: boolean
  fields: Record<string, string | string[]>
  body: string
  bodyStartLine: number
} {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n') && normalized !== '---') {
    return { hasFrontmatter: false, fields: {}, body: normalized, bodyStartLine: 1 }
  }
  const lines = normalized.split('\n')
  let endIdx = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]!.trim() === '---') {
      endIdx = i
      break
    }
  }
  if (endIdx === -1) {
    return { hasFrontmatter: false, fields: {}, body: normalized, bodyStartLine: 1 }
  }

  const fmLines = lines.slice(1, endIdx)
  const fields: Record<string, string | string[]> = {}
  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i]!
    if (!line.trim() || line.trim().startsWith('#')) continue
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line)
    if (!kv) continue
    const key = kv[1]!
    const rest = kv[2]!
    if (key === 'cues' || key === 'refs') {
      const parsedArr = parseYamlStringArray(rest, fmLines.slice(i + 1))
      fields[key] = parsedArr.items
      i += parsedArr.consumedLines
    } else {
      fields[key] = stripScalarQuotes(rest)
    }
  }

  const body = lines.slice(endIdx + 1).join('\n')
  return {
    hasFrontmatter: true,
    fields,
    body,
    bodyStartLine: endIdx + 2,
  }
}

const PORT_ENTRY_RE = /^-\s*\[\[\s*([^\]]+?)\s*\]\]\s*[：:]\s*(.*)$/

export function parseCardMarkdown(filename: string, rawContent: string): KbParsedCardFile {
  const fileParts = splitCardFilename(filename)
  const { hasFrontmatter, fields, body, bodyStartLine } = parseFrontmatterBlock(rawContent)

  const fmId = typeof fields.id === 'string' ? fields.id.trim() : ''
  const id = fmId || fileParts.fileId || ''
  const classified = classifyCardId(id)

  const title = typeof fields.title === 'string' ? fields.title.trim() : fileParts.fileTitle ?? ''
  const cues = Array.isArray(fields.cues) ? fields.cues : []
  const refs = Array.isArray(fields.refs) ? fields.refs : []
  const created =
    typeof fields.created === 'string' && fields.created.trim()
      ? fields.created.trim()
      : new Date().toISOString().slice(0, 10)

  const bodyLines = body.split('\n')
  const syntaxIssues: KbLintIssue[] = []
  const ports: KbRawBranchPort[] = []
  const unexpectedHeadings: number[] = []

  if (classified.kind === 'structure') {
    const commonalityLines: string[] = []
    let currentPort: KbRawBranchPort | null = null
    let inCodeFence = false
    let inSvg = false

    for (let i = 0; i < bodyLines.length; i += 1) {
      const line = bodyLines[i]!
      const lineNo = bodyStartLine + i
      const trimmed = line.trim()

      if (trimmed.startsWith('```')) {
        inCodeFence = !inCodeFence
      }
      if (!inCodeFence && /<svg\b/i.test(line) && !/<\/svg>/i.test(line)) {
        inSvg = true
      } else if (!inCodeFence && inSvg && /<\/svg>/i.test(line)) {
        inSvg = false
      }

      if (!inCodeFence && !inSvg && line.startsWith('## ')) {
        const portName = line.slice(3).trim()
        currentPort = { name: portName, entries: [], line: lineNo }
        ports.push(currentPort)
        continue
      }

      if (!currentPort) {
        commonalityLines.push(line)
      } else {
        if (!trimmed) continue
        const entryMatch = PORT_ENTRY_RE.exec(trimmed)
        if (!entryMatch) {
          syntaxIssues.push({
            code: 'invalid_port_entry',
            message: `结构卡分叉端口「${currentPort.name}」内仅允许 "- [[编号]]：一行思考原因" 格式`,
            cardId: id,
            file: filename,
            line: lineNo,
          })
          continue
        }
        currentPort.entries.push({
          targetId: entryMatch[1]!.trim(),
          reason: entryMatch[2]!.trim(),
          line: lineNo,
        })
      }
    }

    const content = commonalityLines.join('\n').trim()
    return {
      filename,
      fileId: fileParts.fileId,
      fileTitle: fileParts.fileTitle,
      hasFrontmatter,
      id,
      kind: 'structure',
      isNursery: classified.isNursery,
      rootNumber: classified.rootNumber,
      twinSuffix: null,
      mainId: null,
      title,
      cues,
      refs,
      created,
      content,
      raw: rawContent,
      wordStats: countCardWords(content),
      ports,
      unexpectedHeadings: [],
      syntaxIssues,
    }
  }

  // 知识卡：检查是否混入了长文式的二级标题 `## `
  let inCodeFence = false
  let inSvg = false
  for (let i = 0; i < bodyLines.length; i += 1) {
    const line = bodyLines[i]!
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) inCodeFence = !inCodeFence
    if (!inCodeFence && /<svg\b/i.test(line) && !/<\/svg>/i.test(line)) {
      inSvg = true
    } else if (!inCodeFence && inSvg && /<\/svg>/i.test(line)) {
      inSvg = false
    }
    if (!inCodeFence && !inSvg && line.startsWith('## ')) {
      unexpectedHeadings.push(bodyStartLine + i)
    }
  }

  const content = body.trim()
  return {
    filename,
    fileId: fileParts.fileId,
    fileTitle: fileParts.fileTitle,
    hasFrontmatter,
    id,
    kind: 'knowledge',
    isNursery: false,
    rootNumber: classified.rootNumber,
    twinSuffix: classified.twinSuffix,
    mainId: classified.mainId,
    title,
    cues,
    refs,
    created,
    content,
    raw: rawContent,
    wordStats: countCardWords(content),
    ports: [],
    unexpectedHeadings,
    syntaxIssues,
  }
}

function formatYamlArray(items: string[]): string {
  if (items.length === 0) return '[]'
  const escaped = items.map((item) => {
    const v = item.trim()
    if (/^[A-Za-z0-9_\u4e00-\u9fff.-]+$/.test(v) && !/^\d+$/.test(v)) {
      return v
    }
    return JSON.stringify(v)
  })
  return `[${escaped.join(', ')}]`
}

function formatYamlScalarId(id: string): string {
  return /^\d+$/.test(id) ? JSON.stringify(id) : id
}

export function serializeKnowledgeCard(input: {
  id: string
  title: string
  cues?: string[]
  refs?: string[]
  created?: string
  content: string
}): string {
  const created = input.created?.trim() || new Date().toISOString().slice(0, 10)
  const cues = (input.cues ?? []).map((c) => c.trim()).filter(Boolean)
  const refs = (input.refs ?? []).map((r) => r.trim()).filter(Boolean)
  const lines = [
    '---',
    `id: ${formatYamlScalarId(input.id.trim())}`,
    `title: ${input.title.trim()}`,
  ]
  if (cues.length > 0) {
    lines.push(`cues: ${formatYamlArray(cues)}`)
  }
  lines.push(`refs: ${formatYamlArray(refs)}`)
  lines.push(`created: ${created}`)
  lines.push('---', '', input.content.trim(), '')
  return lines.join('\n')
}

export function serializeStructureCard(input: {
  id: string
  title: string
  cues?: string[]
  created?: string
  content: string
  ports: KbDraftStructurePortInput[]
}): string {
  const created = input.created?.trim() || new Date().toISOString().slice(0, 10)
  const cues = (input.cues ?? []).map((c) => c.trim()).filter(Boolean)
  const lines = [
    '---',
    `id: ${input.id.trim()}`,
    `title: ${input.title.trim()}`,
  ]
  if (cues.length > 0) {
    lines.push(`cues: ${formatYamlArray(cues)}`)
  }
  lines.push(`created: ${created}`, '---', '')

  if (input.content.trim()) {
    lines.push(input.content.trim(), '')
  }

  for (const port of input.ports) {
    lines.push(`## ${port.name.trim()}`)
    for (const entry of port.entries) {
      lines.push(`- [[${entry.targetId.trim()}]]：${entry.reason.trim()}`)
    }
    lines.push('')
  }

  return `${lines.join('\n').trimEnd()}\n`
}

export function buildInitialNurseryCard(created?: string): string {
  return serializeStructureCard({
    id: NURSERY_ID,
    title: NURSERY_TITLE,
    created: created ?? new Date().toISOString().slice(0, 10),
    content: '承接尚未分化出稳定共性与差异维度的前沿知识卡片。当若干卡片在此浮现共性与差异时，提炼正式结构卡收编。',
    ports: [
      {
        name: '待归拢前沿卡片',
        entries: [],
      },
    ],
  })
}

/**
 * 全库五项确定性门禁校验（O(V + E) 纯内存校验）：
 * 1. 标题与文件名一致性（title <= 9 字，与 {id}-{title}.md 严格一致）
 * 2. 正文字数 150-350 字与单 SVG 豁免（S0 豁免字数下限）
 * 3. 编号合法性（主卡正整数、孪生卡单层小写字母且主卡存在、结构卡 S<n>）
 * 4. 结构归属、2~4 路差异分叉、单行思考原因、无环 DAG 与全库覆盖不变量（每张主知识卡至少关联 1 张结构卡）
 * 5. 有效参考引文链 refs（存在性、禁自指、禁重复）
 */
export function lintCardSnapshot(cards: KbParsedCardFile[]): KbLintIssue[] {
  const issues: KbLintIssue[] = []
  const byId = new Map<string, KbParsedCardFile>()

  for (const card of cards) {
    for (const syn of card.syntaxIssues) {
      issues.push(syn)
    }

    if (!card.hasFrontmatter) {
      issues.push({
        code: 'missing_frontmatter',
        message: '缺少顶部 YAML 元信息块（--- ... ---）',
        cardId: card.id || undefined,
        file: card.filename,
        line: 1,
      })
    }

    const classified = classifyCardId(card.id)
    if (!classified.valid) {
      issues.push({
        code: 'invalid_card_id',
        message: `卡片编号「${card.id}」不合法：主知识卡须为正整数，孪生续卡为 <根号><a-z>，结构卡为 S<非负整数>`,
        cardId: card.id || undefined,
        file: card.filename,
      })
    }

    if (card.id && byId.has(card.id)) {
      issues.push({
        code: 'duplicate_card_id',
        message: `卡片编号「${card.id}」重复（与 ${byId.get(card.id)!.filename} 冲突）`,
        cardId: card.id,
        file: card.filename,
      })
    } else if (card.id) {
      byId.set(card.id, card)
    }

    if (!card.title) {
      issues.push({
        code: 'empty_title',
        message: '卡片标题不能为空',
        cardId: card.id,
        file: card.filename,
      })
    } else {
      if (FORBIDDEN_TITLE_CHAR_RE.test(card.title)) {
        issues.push({
          code: 'invalid_title_chars',
          message: '卡片标题包含路径分隔符或非法文件名字符',
          cardId: card.id,
          file: card.filename,
        })
      }
      const titleLen = countInlineWords(card.title)
      if (titleLen > 9) {
        issues.push({
          code: 'title_too_long',
          message: `卡片标题「${card.title}」为 ${titleLen} 字，超出 9 字上限`,
          cardId: card.id,
          file: card.filename,
        })
      }
    }

    if (card.id && card.title) {
      const expectedFilename = buildCardFilename(card.id, card.title)
      if (card.filename !== expectedFilename) {
        issues.push({
          code: 'filename_mismatch',
          message: `文件名「${card.filename}」与卡片编号和标题不一致，应为「${expectedFilename}」`,
          cardId: card.id,
          file: card.filename,
        })
      }
    }

    if (card.wordStats.hasUnclosedSvg) {
      issues.push({
        code: 'unclosed_svg',
        message: '正文存在未闭合的 <svg> 标签',
        cardId: card.id,
        file: card.filename,
      })
    }
    if (card.wordStats.svgCount > 1) {
      issues.push({
        code: 'too_many_svgs',
        message: `正文包含 ${card.wordStats.svgCount} 张 SVG 图，单卡最多允许 1 张 SVG`,
        cardId: card.id,
        file: card.filename,
      })
    }

    if (!card.isNursery) {
      const wc = card.wordStats.total
      if (wc < 150) {
        issues.push({
          code: 'content_too_short',
          message: `${card.kind === 'structure' ? '共性思考' : '卡片'}正文仅 ${wc} 字，不足 150 字下限（SVG 不计入字数）`,
          cardId: card.id,
          file: card.filename,
        })
      } else if (wc > 350) {
        issues.push({
          code: 'content_too_long',
          message: `${card.kind === 'structure' ? '共性思考' : '卡片'}正文达 ${wc} 字，超出 350 字上限（可拆分同源孪生续卡或精简）`,
          cardId: card.id,
          file: card.filename,
        })
      }
    }
  }

  const mountedKnowledgeMainIds = new Set<string>()
  const structureEdges = new Map<string, string[]>()

  for (const card of cards) {
    if (card.kind === 'knowledge') {
      if (card.unexpectedHeadings.length > 0) {
        issues.push({
          code: 'unexpected_heading_in_knowledge',
          message: '知识卡禁止使用 `## ` 二级标题划分章节；超出篇幅请使用同源孪生续卡，共性分叉请建结构卡',
          cardId: card.id,
          file: card.filename,
          line: card.unexpectedHeadings[0],
        })
      }

      if (card.twinSuffix !== null && card.mainId) {
        const mainCard = byId.get(card.mainId)
        if (!mainCard || mainCard.kind !== 'knowledge') {
          issues.push({
            code: 'missing_main_card',
            message: `孪生续卡「${card.id}」缺少对应的主知识卡「${card.mainId}」`,
            cardId: card.id,
            file: card.filename,
          })
        }
      }

      const seenRefs = new Set<string>()
      for (const refId of card.refs) {
        if (refId === card.id) {
          issues.push({
            code: 'self_ref',
            message: `有效参考 refs 禁止自引用（${refId}）`,
            cardId: card.id,
            file: card.filename,
          })
          continue
        }
        if (seenRefs.has(refId)) {
          issues.push({
            code: 'duplicate_ref',
            message: `有效参考 refs 存在重复编号「${refId}」`,
            cardId: card.id,
            file: card.filename,
          })
          continue
        }
        seenRefs.add(refId)
        if (!byId.has(refId)) {
          issues.push({
            code: 'dangling_ref',
            message: `有效参考 refs 指向不存在的卡片编号「${refId}」`,
            cardId: card.id,
            file: card.filename,
          })
        }
      }
    } else {
      // 结构卡校验
      const childrenStructs: string[] = []
      if (!card.isNursery) {
        if (card.ports.length < 2 || card.ports.length > 4) {
          issues.push({
            code: 'invalid_port_count',
            message: `结构卡「${card.id}」当前有 ${card.ports.length} 个分叉端口，必须包含 2~4 个差异分叉端口`,
            cardId: card.id,
            file: card.filename,
          })
        }
      }

      const seenPortNames = new Set<string>()
      const seenTargetsInCard = new Set<string>()

      for (const port of card.ports) {
        if (!port.name) {
          issues.push({
            code: 'empty_port_name',
            message: '结构卡分叉端口名称不能为空',
            cardId: card.id,
            file: card.filename,
            line: port.line,
          })
        } else if (seenPortNames.has(port.name)) {
          issues.push({
            code: 'duplicate_port_name',
            message: `结构卡内存在重复的分叉端口名「${port.name}」`,
            cardId: card.id,
            file: card.filename,
            line: port.line,
          })
        } else {
          seenPortNames.add(port.name)
        }

        for (const entry of port.entries) {
          if (!entry.reason || entry.reason.includes('\n')) {
            issues.push({
              code: 'empty_port_reason',
              message: `挂载项 [[${entry.targetId}]] 必须提供单行精简思考原因`,
              cardId: card.id,
              file: card.filename,
              line: entry.line,
            })
          } else if (countInlineWords(entry.reason) > 60) {
            issues.push({
              code: 'port_reason_too_long',
              message: `挂载项 [[${entry.targetId}]] 的思考原因过长（应精简在一行 60 字以内）`,
              cardId: card.id,
              file: card.filename,
              line: entry.line,
            })
          }

          if (entry.targetId === card.id) {
            issues.push({
              code: 'self_mount',
              message: `结构卡「${card.id}」禁止挂载自身`,
              cardId: card.id,
              file: card.filename,
              line: entry.line,
            })
            continue
          }
          if (entry.targetId === NURSERY_ID) {
            issues.push({
              code: 'mount_nursery_forbidden',
              message: `禁止将苗圃结构卡「${NURSERY_ID}」作为子项挂载`,
              cardId: card.id,
              file: card.filename,
              line: entry.line,
            })
            continue
          }
          if (seenTargetsInCard.has(entry.targetId)) {
            issues.push({
              code: 'duplicate_mount_in_structure',
              message: `同一张结构卡「${card.id}」内重复挂载了「${entry.targetId}」`,
              cardId: card.id,
              file: card.filename,
              line: entry.line,
            })
          }
          seenTargetsInCard.add(entry.targetId)

          const target = byId.get(entry.targetId)
          if (!target) {
            issues.push({
              code: 'dangling_port_target',
              message: `结构卡分叉端口引用了不存在的卡片编号「${entry.targetId}」`,
              cardId: card.id,
              file: card.filename,
              line: entry.line,
            })
            continue
          }

          if (target.kind === 'knowledge') {
            if (target.twinSuffix !== null) {
              issues.push({
                code: 'twin_mount_forbidden',
                message: `孪生续卡「${entry.targetId}」随主卡「${target.mainId}」自动归组，结构卡端口只能挂载主知识卡`,
                cardId: card.id,
                file: card.filename,
                line: entry.line,
              })
            } else {
              mountedKnowledgeMainIds.add(target.id)
            }
          } else {
            childrenStructs.push(target.id)
          }
        }
      }

      structureEdges.set(card.id, childrenStructs)
    }
  }

  // 结构卡有向无环图（DAG）检测
  const color = new Map<string, 0 | 1 | 2>()
  const stack: string[] = []
  const dfs = (u: string) => {
    color.set(u, 1)
    stack.push(u)
    for (const v of structureEdges.get(u) ?? []) {
      const state = color.get(v) ?? 0
      if (state === 1) {
        const idx = stack.indexOf(v)
        const cyclePath = [...stack.slice(idx), v].join(' → ')
        const structCard = byId.get(u)
        issues.push({
          code: 'structure_cycle',
          message: `结构卡挂载关系出现循环嵌套：${cyclePath}`,
          cardId: u,
          file: structCard?.filename,
        })
      } else if (state === 0) {
        dfs(v)
      }
    }
    stack.pop()
    color.set(u, 2)
  }

  for (const structId of structureEdges.keys()) {
    if ((color.get(structId) ?? 0) === 0) {
      dfs(structId)
    }
  }

  // 全库覆盖不变量：每一张主知识卡必须至少关联 1 张结构卡
  for (const card of cards) {
    if (card.kind === 'knowledge' && card.twinSuffix === null && card.id) {
      if (!mountedKnowledgeMainIds.has(card.id)) {
        issues.push({
          code: 'unmounted_knowledge_card',
          message: `主知识卡「${card.id}（${card.title}）」未挂载到任何结构卡（含 ${NURSERY_ID}）的分叉端口中`,
          cardId: card.id,
          file: card.filename,
        })
      }
    }
  }

  return issues
}
