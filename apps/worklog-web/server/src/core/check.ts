import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { parseDirName, parseOutline, validateOutlineStructure } from './parse.ts'
import type { CheckIssue, WorklogCheckResult, WorklogFileEdge } from './types.ts'

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/
const INLINE_CODE_RE = /`+[^`]*`+/g
const LINK_RE = /!?\[[^\]]*\]\(([^)]+)\)/g
const SKIP_SCHEMES = ['http://', 'https://', 'mailto:', 'tel:', 'conversation://', 'data:']
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.DS_Store'])

export interface ExtractedLink {
  line: number
  target: string
}

/**
 * 提取 Markdown 正文中的链接，跳过围栏代码块与行内代码。
 */
export function extractMarkdownLinks(mdText: string): ExtractedLink[] {
  const links: ExtractedLink[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  const lines = mdText.replace(/\r\n/g, '\n').split('\n')

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = FENCE_RE.exec(line)
    if (fence) {
      const marker = fence[1]
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false
      }
      continue
    }
    if (inFence) continue

    const cleaned = line.replace(INLINE_CODE_RE, '')
    LINK_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = LINK_RE.exec(cleaned)) !== null) {
      const rawTarget = match[1].trim()
      if (!rawTarget) continue
      let target: string
      if (rawTarget.startsWith('<') && rawTarget.includes('>')) {
        target = rawTarget.slice(1, rawTarget.indexOf('>')).trim()
      } else {
        target = rawTarget.split(/\s+/)[0].trim()
      }
      if (target) {
        links.push({ line: i + 1, target })
      }
    }
  }

  return links
}

export function listMarkdownFiles(dirPath: string): string[] {
  const result: string[] = []

  const walk = (current: string) => {
    let entries: string[]
    try {
      entries = readdirSync(current)
    } catch {
      return
    }
    for (const name of entries) {
      if (IGNORED_DIRS.has(name) || name.startsWith('.')) continue
      const full = path.join(current, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isFile() && name.toLowerCase().endsWith('.md')) {
        const rel = path.relative(dirPath, full).split(path.sep).join('/')
        result.push(rel)
      }
    }
  }

  walk(dirPath)
  return result.sort()
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function checkWorklogDir(dirPath: string, dirName = path.basename(dirPath)): WorklogCheckResult {
  const resolvedRoot = path.resolve(dirPath)
  const issues: CheckIssue[] = []
  const edges: WorklogFileEdge[] = []

  const parsedDir = parseDirName(dirName)
  if (!parsedDir.valid) {
    issues.push({
      code: 'INVALID_DIR_NAME',
      severity: 'error',
      message: `目录名不符合规范「开始日期[-可选工作项目]-简短工作主题[-结束日期]」：${dirName}`,
    })
  }

  const mdFiles = listMarkdownFiles(resolvedRoot)
  const mdSet = new Set(mdFiles)

  if (!mdSet.has('OUTLINE.md')) {
    issues.push({
      code: 'MISSING_OUTLINE',
      severity: 'error',
      message: '工作目录下缺少必需的 OUTLINE.md',
    })
    return {
      id: dirName,
      dirName,
      valid: false,
      errorCount: issues.filter((i) => i.severity === 'error').length,
      warningCount: issues.filter((i) => i.severity === 'warning').length,
      totalMdFiles: mdFiles.length,
      reachableFiles: [],
      unreachableFiles: mdFiles,
      edges: [],
      issues,
    }
  }

  const outlineRaw = readFileSync(path.join(resolvedRoot, 'OUTLINE.md'), 'utf-8')
  const outline = parseOutline(outlineRaw)
  issues.push(...validateOutlineStructure(outline))

  const graph = new Map<string, Set<string>>()
  for (const rel of mdFiles) graph.set(rel, new Set())

  for (const rel of mdFiles) {
    const absPath = path.join(resolvedRoot, rel)
    let text: string
    try {
      text = readFileSync(absPath, 'utf-8')
    } catch {
      continue
    }

    for (const { line, target } of extractMarkdownLinks(text)) {
      const lower = target.toLowerCase()
      if (SKIP_SCHEMES.some((s) => lower.startsWith(s)) || target.startsWith('#')) {
        continue
      }
      if (lower.startsWith('file://')) {
        issues.push({
          code: 'OUTSIDE_DIR',
          severity: 'error',
          file: rel,
          line,
          target,
          message: `不允许使用 file:// 绝对链接：${target}`,
        })
        continue
      }

      const pathPart = safeDecodeUri(target.split('#', 1)[0].split('?', 1)[0])
      if (!pathPart) continue

      const candidate = pathPart.startsWith('/')
        ? path.resolve(resolvedRoot, pathPart.replace(/^\/+/, ''))
        : path.resolve(path.dirname(absPath), pathPart)

      if (!isInsideRoot(resolvedRoot, candidate)) {
        issues.push({
          code: 'OUTSIDE_DIR',
          severity: 'error',
          file: rel,
          line,
          target,
          message: `链接越界逃逸当前工作目录：${target}`,
        })
        continue
      }

      let st
      try {
        st = statSync(candidate)
      } catch {
        issues.push({
          code: 'BROKEN_LINK',
          severity: 'error',
          file: rel,
          line,
          target,
          message: `链接目标不存在：${target}`,
        })
        continue
      }

      const relTarget = path.relative(resolvedRoot, candidate).split(path.sep).join('/')
      if (st.isFile() && mdSet.has(relTarget)) {
        graph.get(rel)?.add(relTarget)
        edges.push({ from: rel, to: relTarget, line })
      } else if (st.isDirectory()) {
        const dirReadme = relTarget ? `${relTarget}/README.md` : 'README.md'
        if (mdSet.has(dirReadme)) {
          graph.get(rel)?.add(dirReadme)
          edges.push({ from: rel, to: dirReadme, line })
        }
      }
    }
  }

  const visited = new Set<string>(['OUTLINE.md'])
  const queue: string[] = ['OUTLINE.md']
  while (queue.length > 0) {
    const cur = queue.shift()!
    const neighbors = Array.from(graph.get(cur) ?? []).sort()
    for (const next of neighbors) {
      if (!visited.has(next)) {
        visited.add(next)
        queue.push(next)
      }
    }
  }

  const reachableFiles = mdFiles.filter((f) => visited.has(f))
  const unreachableFiles = mdFiles.filter((f) => !visited.has(f))

  for (const rel of unreachableFiles) {
    issues.push({
      code: 'UNREACHABLE',
      severity: 'warning',
      file: rel,
      message: `文件无法从 OUTLINE.md 递归索引到达：${rel}`,
    })
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length
  const warningCount = issues.filter((i) => i.severity === 'warning').length

  return {
    id: dirName,
    dirName,
    valid: errorCount === 0 && warningCount === 0,
    errorCount,
    warningCount,
    totalMdFiles: mdFiles.length,
    reachableFiles,
    unreachableFiles,
    edges,
    issues,
  }
}
