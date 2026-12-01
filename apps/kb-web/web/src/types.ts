import type { CreateDirFn, ListDirFn } from '@ursi/directory-picker'
import type { ItemAction } from '@ursi/entity'

export type KbEntryKind = 'card' | 'article'
export type KbChangeStatus = 'A' | 'M' | 'D'

export interface KbLintIssue {
  code: string
  message: string
  line?: number
}

export interface KbSectionSummary {
  heading: string
  slug: string
  lineCount: number
  subheadings?: string[]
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

export type KbAnnotationType = 'DELETION' | 'COMMENT'

export interface KbAnnotation {
  id: string
  path: string
  type: KbAnnotationType
  quote: string
  comment?: string
  lineStart: number
  lineEnd: number
  createdAt: number
}

export type KbAgentTarget = 'agy' | 'pi'

export interface KbPromptRequest {
  instruct: string
  cwd?: string
  wait?: boolean
}

export interface KbPromptResponse {
  sessionId: string
  answer: string | null
}

export interface KbDispatchAgentRequest {
  target?: KbAgentTarget
  instruct: string
  cwd?: string
  wait?: boolean
}

export interface KbDispatchAgentResponse {
  target: string
  sessionId: string
  answer: string | null
}

export interface KbModuleHost {
  /** 目录浏览器数据源（来自 fs-web commands.browse） */
  listDir?: ListDirFn
  /** 新建目录（来自 fs-web commands.createDir） */
  createDir?: CreateDirFn
  /** 在右侧常驻 fs-web 文件管理器中打开知识文件或目录 */
  openInFiles?: (target: {
    uri: string
    source?: string
    label?: string
    filePath?: string
  }) => Promise<void>
  /** 统一 Agent 派发能力（来自 agent-web commands.dispatch），支持在 pi / agy 之间选择 */
  dispatchAgent?: (options: KbDispatchAgentRequest) => Promise<KbDispatchAgentResponse>
  /** 兼容单执行器无头 Agent 调用能力 */
  prompt?: (options: KbPromptRequest) => Promise<KbPromptResponse>
}

export interface KbCatalogQueryParams {
  kind?: KbEntryKind
  tags?: string[]
  match?: 'any' | 'all'
  prefix?: string
  q?: string
}

export interface KbSearchSnippet {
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

export interface KbCommands {
  /** 在知识库工作区打开并选中指定文档 */
  openEntry: (target: { path: string }) => void
  /** 极简知识检索唯一抽象：按自由查询词从 Git HEAD 召回词条或长文章节切片 */
  search: (params: { query: string; limit?: number }) => Promise<{
    headSha: string | null
    query: string
    total: number
    snippets: KbSearchSnippet[]
  }>
  /** 契约化获取结果型动作：检索知识库并留存 item 快照 */
  query: ItemAction<
    { query: string; limit?: number },
    {
      headSha: string | null
      query: string
      total: number
      snippets: KbSearchSnippet[]
    }
  >
  /** 查询 Git HEAD 已入库知识目录清单（含体裁与长文章节大纲） */
  queryCatalog: (params?: KbCatalogQueryParams) => Promise<{
    headSha: string | null
    total: number
    entries: KbCatalogItem[]
  }>
  /** 读取 Git HEAD 指定路径全文或 `path.md#章节名` 精确切片 */
  readDocs: (paths: string[]) => Promise<{
    headSha: string | null
    docs: KbDocItem[]
    missing: string[]
  }>
}
