export type KbEntryKind = 'card' | 'article'

export type KbLintCode =
  | 'invalid_path'
  | 'missing_frontmatter'
  | 'invalid_kind'
  | 'missing_title'
  | 'missing_when'
  | 'missing_tags'
  | 'empty_body'
  | 'too_long'
  | 'article_missing_sections'
  | 'section_too_long'

export interface KbLintIssue {
  code: KbLintCode
  message: string
  line?: number
}

export interface KbSectionOutline {
  heading: string
  slug: string
  level: 2 | 3
  startLine: number
  endLine: number
  lineCount: number
}

export interface KbSectionSummary {
  heading: string
  slug: string
  lineCount: number
  subheadings?: string[]
}

export interface KbParsedEntry {
  kind: KbEntryKind
  rawKind: string | null
  title: string
  when: string
  tags: string[]
  body: string
  raw: string
  lineCount: number
  bodyStartLine: number
  sections: KbSectionOutline[]
  hasFrontmatter: boolean
}

export interface KbCatalogItem {
  path: string
  kind: KbEntryKind
  isIndex: boolean
  title: string
  when: string
  tags: string[]
  lineCount: number
  sections: KbSectionSummary[]
}

export interface KbDocItem extends KbCatalogItem {
  body: string
  raw: string
  requestedRef?: string
  slicedSection?: string | null
}

export type KbChangeStatus = 'A' | 'M' | 'D'

export interface KbPendingChange {
  path: string
  kind: KbEntryKind
  isIndex: boolean
  status: KbChangeStatus
  title: string
  when: string
  tags: string[]
  lineCount: number
  sections: KbSectionSummary[]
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
  kind: KbEntryKind
  isIndex: boolean
  raw: string
  title: string
  when: string
  tags: string[]
  body: string
  lineCount: number
  sections: KbSectionSummary[]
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
  kind?: KbEntryKind
  tags?: string[]
  match?: 'any' | 'all'
  prefix?: string
  q?: string
}

export interface KbSearchSnippet {
  /** 引用定位符：词条为 `path.md`，长文章节切片为 `path.md#章节名` */
  ref: string
  path: string
  kind: KbEntryKind
  isIndex: boolean
  title: string
  when: string
  tags: string[]
  slicedSection: string | null
  content: string
  lineCount: number
  score: number
}

export interface KbGitRemoteStatus {
  hasOrigin: boolean
  remoteUrl: string | null
  branch: string | null
  ahead: number
  behind: number
  ghAvailable: boolean
  ghAuthenticated: boolean
}

export interface KbPullRequestSummary {
  number: number
  title: string
  headRefName: string
  baseRefName: string
  author: string
  url: string
  updatedAt: string
  additions: number
  deletions: number
  changedFiles: number
}

export interface KbPullRequestFile {
  path: string
  isKbEntry: boolean
  kind: KbEntryKind
  isIndex: boolean
  status: KbChangeStatus
  title: string
  when: string
  tags: string[]
  lineCount: number
  addedLines: number
  removedLines: number
  diff: string
  raw: string | null
  lintIssues: KbLintIssue[]
}

export interface KbPullRequestDetail {
  pr: KbPullRequestSummary
  files: KbPullRequestFile[]
  lintIssues: Array<{ path: string; issues: KbLintIssue[] }>
  worktreePath: string | null
}
