export type KbLintCode =
  | 'invalid_path'
  | 'missing_frontmatter'
  | 'missing_title'
  | 'missing_when'
  | 'missing_tags'
  | 'empty_body'
  | 'too_long'

export interface KbLintIssue {
  code: KbLintCode
  message: string
  line?: number
}

export interface KbParsedEntry {
  title: string
  when: string
  tags: string[]
  body: string
  raw: string
  lineCount: number
  hasFrontmatter: boolean
}

export interface KbCatalogItem {
  path: string
  title: string
  when: string
  tags: string[]
  lineCount: number
}

export interface KbDocItem extends KbCatalogItem {
  body: string
  raw: string
}

export type KbChangeStatus = 'A' | 'M' | 'D'

export interface KbPendingChange {
  path: string
  status: KbChangeStatus
  title: string
  when: string
  tags: string[]
  lineCount: number
  addedLines: number
  removedLines: number
  lintIssues: KbLintIssue[]
}

export interface KbCommitRecord {
  sha: string
  shortSha: string
  subject: string
  committedAt: string
}

export interface KbEntryWorkingDetail {
  status: KbChangeStatus
  raw: string
  title: string
  when: string
  tags: string[]
  body: string
  lineCount: number
  addedLines: number
  removedLines: number
  diff: string
  lintIssues: KbLintIssue[]
}

export interface KbEntryDetail {
  path: string
  inHead: boolean
  head: KbDocItem | null
  working: KbEntryWorkingDetail | null
  commits: KbCommitRecord[]
}

export interface KbTagStat {
  tag: string
  count: number
}

export interface KbOverviewResponse {
  kbHome: string
  rootDir: string
  headSha: string | null
  headEntries: KbCatalogItem[]
  pendingChanges: KbPendingChange[]
  allTags: KbTagStat[]
}

export interface KbCatalogQuery {
  tags?: string[]
  match?: 'any' | 'all'
  prefix?: string
  q?: string
}
