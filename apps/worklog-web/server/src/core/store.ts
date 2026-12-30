import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checkWorklogDir, listMarkdownFiles } from './check.ts'
import {
  buildDirName,
  normalizeDateString,
  nowTimeHm,
  parseDirName,
  parseOutline,
  renderOutlineTemplate,
  todayIso,
  updateFrontmatterFields,
} from './parse.ts'
import type {
  WorklogCheckReport,
  WorklogDetail,
  WorklogFilter,
  WorklogSummary,
} from './types.ts'

export function resolveDefaultWorklogDir(): string {
  if (process.env.WORKLOG_DIR?.trim()) {
    return path.resolve(process.env.WORKLOG_DIR.trim())
  }
  const ursiHome = process.env.URSI_HOME?.trim() || path.join(os.homedir(), '.ursi')
  return path.join(ursiHome, 'worklog')
}

function isSafeSingleName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false
  return !name.includes('/') && !name.includes('\\') && !name.includes('\0')
}

function listWorklogDirNames(rootDir: string): string[] {
  if (!existsSync(rootDir)) return []
  const names: string[] = []
  for (const entry of readdirSync(rootDir)) {
    if (entry.startsWith('.')) continue
    try {
      if (statSync(path.join(rootDir, entry)).isDirectory()) {
        names.push(entry)
      }
    } catch {
      continue
    }
  }
  return names.sort((a, b) => b.localeCompare(a))
}

function buildSummary(rootDir: string, dirName: string): {
  summary: WorklogSummary
  detail: WorklogDetail
} {
  const dirPath = path.join(rootDir, dirName)
  const parsedDir = parseDirName(dirName)
  const check = checkWorklogDir(dirPath, dirName)
  const files = listMarkdownFiles(dirPath)

  const outlinePath = path.join(dirPath, 'OUTLINE.md')
  const outline = existsSync(outlinePath)
    ? parseOutline(readFileSync(outlinePath, 'utf-8'))
    : null

  let updatedAt = ''
  try {
    updatedAt = statSync(outlinePath).mtime.toISOString()
  } catch {
    try {
      updatedAt = statSync(dirPath).mtime.toISOString()
    } catch {
      updatedAt = ''
    }
  }

  const title = outline?.meta.title || parsedDir.topic || dirName
  const project = outline?.meta.project || parsedDir.project
  const status = outline?.meta.status ?? 'unknown'
  const startDate = outline?.meta.start || parsedDir.startDate
  const endDate = outline?.meta.end || parsedDir.endDate
  const summaryText = outline?.summary ?? ''
  const timelineDates = Array.from(new Set(outline?.timeline.map((e) => e.date) ?? [])).sort(
    (a, b) => b.localeCompare(a),
  )

  const summary: WorklogSummary = {
    id: dirName,
    dirName,
    title,
    project,
    status,
    startDate,
    endDate,
    summary: summaryText,
    timelineDates,
    timelineCount: outline?.timeline.length ?? 0,
    fileCount: files.length,
    errorCount: check.errorCount,
    warningCount: check.warningCount,
    updatedAt,
  }

  const detail: WorklogDetail = {
    ...summary,
    outline,
    check,
    files,
  }

  return { summary, detail }
}

export function listWorklogs(rootDir: string, filter: WorklogFilter = {}): WorklogSummary[] {
  const q = filter.q?.trim().toLowerCase()
  const projectFilter = filter.project?.trim().toLowerCase()
  const statusFilter = filter.status?.trim().toLowerCase()
  const dateFilter = normalizeDateString(filter.date)

  const items = listWorklogDirNames(rootDir).map((dirName) => buildSummary(rootDir, dirName).summary)

  return items.filter((item) => {
    if (projectFilter && (item.project?.toLowerCase() ?? '') !== projectFilter) {
      return false
    }
    if (statusFilter && item.status.toLowerCase() !== statusFilter) {
      return false
    }
    if (dateFilter) {
      const hitStart = item.startDate === dateFilter
      const hitEnd = item.endDate === dateFilter
      const hitTimeline = item.timelineDates.includes(dateFilter)
      if (!hitStart && !hitEnd && !hitTimeline) return false
    }
    if (q) {
      const hay = [
        item.dirName,
        item.title,
        item.project ?? '',
        item.summary,
        item.startDate ?? '',
        item.endDate ?? '',
      ]
        .join('\n')
        .toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

export function getWorklogDetail(rootDir: string, id: string): WorklogDetail | null {
  if (!isSafeSingleName(id)) return null
  const dirPath = path.join(rootDir, id)
  if (!existsSync(dirPath)) return null
  try {
    if (!statSync(dirPath).isDirectory()) return null
  } catch {
    return null
  }
  return buildSummary(rootDir, id).detail
}

export function readWorklogFile(
  rootDir: string,
  id: string,
  relPath: string,
): { path: string; content: string } | null {
  if (!isSafeSingleName(id)) return null
  const dirPath = path.resolve(rootDir, id)
  if (!existsSync(dirPath)) return null

  const cleanRel = relPath.replace(/^\/+/, '').replace(/\\/g, '/')
  if (!cleanRel || cleanRel.includes('\0')) return null

  const candidate = path.resolve(dirPath, cleanRel)
  const relCheck = path.relative(dirPath, candidate)
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return null
  }
  if (!candidate.toLowerCase().endsWith('.md')) return null

  try {
    if (!statSync(candidate).isFile()) return null
    return {
      path: relCheck.split(path.sep).join('/'),
      content: readFileSync(candidate, 'utf-8'),
    }
  } catch {
    return null
  }
}

export function checkAllWorklogs(rootDir: string): WorklogCheckReport {
  const dirs = listWorklogDirNames(rootDir)
  const items = dirs.map((dirName) => checkWorklogDir(path.join(rootDir, dirName), dirName))
  const errorCount = items.reduce((sum, i) => sum + i.errorCount, 0)
  const warningCount = items.reduce((sum, i) => sum + i.warningCount, 0)
  const validDirs = items.filter((i) => i.valid).length
  return {
    rootDir,
    totalDirs: items.length,
    validDirs,
    errorCount,
    warningCount,
    items,
  }
}

export function createWorklog(
  rootDir: string,
  params: {
    topic: string
    project?: string
    start?: string
  },
): { dirName: string; dirPath: string; outlinePath: string } {
  const start = normalizeDateString(params.start) ?? todayIso()
  const topic = params.topic.trim()
  if (!topic) throw new Error('工作主题不能为空')

  const dirName = buildDirName({
    start,
    project: params.project,
    topic,
  })
  const dirPath = path.join(rootDir, dirName)
  if (existsSync(dirPath)) {
    throw new Error(`工作目录已存在：${dirName}`)
  }

  mkdirSync(dirPath, { recursive: true })
  const outlinePath = path.join(dirPath, 'OUTLINE.md')
  const content = renderOutlineTemplate({
    title: topic,
    start,
    project: params.project?.trim() || undefined,
    time: nowTimeHm(),
  })
  writeFileSync(outlinePath, content, 'utf-8')
  return { dirName, dirPath, outlinePath }
}

export function finishWorklog(
  rootDir: string,
  targetName: string,
  endInput?: string,
): { oldDirName: string; newDirName: string; dirPath: string } {
  if (!isSafeSingleName(targetName)) {
    throw new Error(`非法目录名：${targetName}`)
  }
  const oldPath = path.join(rootDir, targetName)
  if (!existsSync(oldPath)) {
    throw new Error(`工作目录不存在：${targetName}`)
  }

  const end = normalizeDateString(endInput) ?? todayIso()
  const outlinePath = path.join(oldPath, 'OUTLINE.md')
  if (existsSync(outlinePath)) {
    const raw = readFileSync(outlinePath, 'utf-8')
    const updated = updateFrontmatterFields(raw, {
      status: 'done',
      end,
    })
    writeFileSync(outlinePath, updated, 'utf-8')
  }

  const parsed = parseDirName(targetName)
  let newDirName = targetName
  if (parsed.valid && !parsed.endDate && parsed.startDate) {
    newDirName = buildDirName({
      start: parsed.startDate,
      project: parsed.project,
      topic: parsed.topic,
      end,
    })
  }

  const newPath = path.join(rootDir, newDirName)
  if (newDirName !== targetName) {
    if (existsSync(newPath)) {
      throw new Error(`目标完结目录已存在：${newDirName}`)
    }
    renameSync(oldPath, newPath)
  }

  return { oldDirName: targetName, newDirName, dirPath: newPath }
}
