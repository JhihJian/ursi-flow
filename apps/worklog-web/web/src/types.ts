export type WorklogStatus = 'active' | 'done' | 'paused' | 'dropped'

export interface CheckIssue {
  code: string
  severity: 'error' | 'warning'
  message: string
  file?: string
  line?: number
  target?: string
}

export interface TimelineEntry {
  date: string
  time?: string
  text: string
  raw: string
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

export interface WorklogCheckReport {
  rootDir: string
  totalDirs: number
  validDirs: number
  errorCount: number
  warningCount: number
  items: WorklogCheckResult[]
}

export type WorklogViewMode = 'daily' | 'list' | 'check'

export const STATUS_LABELS: Record<WorklogStatus | 'unknown', string> = {
  active: '进行中',
  done: '已完成',
  paused: '暂停',
  dropped: '已废弃',
  unknown: '未标注',
}
