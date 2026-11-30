import type { CreateDirFn, ListDirFn } from '@ursi/directory-picker'

export type KbChangeStatus = 'A' | 'M' | 'D'

export interface KbLintIssue {
  code: string
  message: string
  line?: number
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

export interface KbPromptRequest {
  instruct: string
  cwd?: string
  wait?: boolean
}

export interface KbPromptResponse {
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
  /** 无头 Agent 调用能力（来自 agy-web / pi-web 的 commands.prompt），用于行内批注返工与目录整理 */
  prompt?: (options: KbPromptRequest) => Promise<KbPromptResponse>
}

export interface KbCatalogQueryParams {
  tags?: string[]
  match?: 'any' | 'all'
  prefix?: string
  q?: string
}

export interface KbCommands {
  /** 在知识库工作区打开并选中指定词条 */
  openEntry: (target: { path: string }) => void
  /** 查询 Git HEAD 已入库知识目录清单（供 Router Agent 或其它模块消费） */
  queryCatalog: (params?: KbCatalogQueryParams) => Promise<{
    headSha: string | null
    total: number
    entries: KbCatalogItem[]
  }>
  /** 读取 Git HEAD 指定路径的完整知识文档 */
  readDocs: (paths: string[]) => Promise<{
    headSha: string | null
    docs: KbDocItem[]
    missing: string[]
  }>
}
