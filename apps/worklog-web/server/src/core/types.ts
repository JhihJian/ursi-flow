export type WorklogStatus = 'active' | 'done' | 'paused' | 'dropped'

export const WORKLOG_STATUSES: readonly WorklogStatus[] = [
  'active',
  'done',
  'paused',
  'dropped',
]

export const FIXED_SECTIONS = [
  '完结总结',
  '意图与目标',
  '时间线',
  '相关文件索引',
] as const

export type FixedSectionName = (typeof FIXED_SECTIONS)[number]

export type CheckIssueCode =
  | 'INVALID_DIR_NAME'
  | 'MISSING_OUTLINE'
  | 'MISSING_STATUS'
  | 'INVALID_STATUS'
  | 'MISSING_SECTION'
  | 'SECTION_ORDER'
  | 'OUTSIDE_DIR'
  | 'BROKEN_LINK'
  | 'UNREACHABLE'

export type CheckSeverity = 'error' | 'warning'

export interface CheckIssue {
  code: CheckIssueCode
  severity: CheckSeverity
  message: string
  file?: string
  line?: number
  target?: string
}

export interface ParsedDirName {
  raw: string
  valid: boolean
  startDate?: string
  endDate?: string
  project?: string
  topic: string
}

export interface OutlineMeta {
  status?: WorklogStatus
  rawStatus?: string
  start?: string
  end?: string
  project?: string
  title?: string
  extra: Record<string, string>
}

export interface OutlineSection {
  heading: string
  content: string
  line: number
}

export interface TimelineEntry {
  date: string
  time?: string
  text: string
  raw: string
}

export interface ParsedOutline {
  meta: OutlineMeta
  sections: OutlineSection[]
  summary: string
  intent: string
  timeline: TimelineEntry[]
  timelineRaw: string
  indexRaw: string
  body: string
  raw: string
}

export interface WorklogFileEdge {
  from: string
  to: string
  line: number
}

export interface WorklogCheckResult {
  id: string
  dirName: string
  valid: boolean
  errorCount: number
  warningCount: number
  totalMdFiles: number
  reachableFiles: string[]
  unreachableFiles: string[]
  edges: WorklogFileEdge[]
  issues: CheckIssue[]
}

export interface WorklogSummary {
  id: string
  dirName: string
  title: string
  project?: string
  status: WorklogStatus | 'unknown'
  startDate?: string
  endDate?: string
  summary: string
  timelineDates: string[]
  timelineCount: number
  fileCount: number
  errorCount: number
  warningCount: number
  updatedAt: string
}

export interface WorklogDetail extends WorklogSummary {
  outline: ParsedOutline | null
  check: WorklogCheckResult
  files: string[]
}

export interface WorklogFilter {
  q?: string
  project?: string
  status?: string
  date?: string
}

export interface WorklogCheckReport {
  rootDir: string
  totalDirs: number
  validDirs: number
  errorCount: number
  warningCount: number
  items: WorklogCheckResult[]
}
