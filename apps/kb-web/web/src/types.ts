import type { CreateDirFn, ListDirFn } from '@ursi/directory-picker'
import type { ItemAction } from '@ursi/entity'

export type KbCardKind = 'knowledge' | 'structure'

export interface KbWordStats {
  total: number
  cjkChars: number
  wordTokens: number
  svgCount: number
  hasUnclosedSvg: boolean
}

export interface KbLintIssue {
  code: string
  message: string
  cardId?: string
  file?: string
  line?: number
}

export interface KbCardRefSummary {
  id: string
  kind: KbCardKind
  title: string
  filename: string
}

export interface KbPlacementInfo {
  structureId: string
  structureTitle: string
  portName: string
  reason: string
  path: Array<{ id: string; title: string }>
  siblings: Array<{ id: string; kind: KbCardKind; title: string; reason: string }>
}

export interface KbResolvedPortEntry {
  targetId: string
  targetKind: KbCardKind
  title: string
  filename: string
  twinIds: string[]
  reason: string
}

export interface KbResolvedBranchPort {
  name: string
  unitCount: number
  entries: KbResolvedPortEntry[]
}

export interface KbCardSummary {
  id: string
  kind: KbCardKind
  isNursery: boolean
  mainId: string | null
  twinSuffix: string | null
  twinIds: string[]
  title: string
  filename: string
  cues: string[]
  refs: string[]
  citedBy: string[]
  created: string
  wordCount: number
  svgCount: number
  portCount: number
  unitCount: number
}

export interface KbCardDetail {
  id: string
  kind: KbCardKind
  isNursery: boolean
  mainId: string | null
  twinSuffix: string | null
  twins: Array<{
    id: string
    title: string
    filename: string
    content: string
    cues: string[]
    refs: string[]
    wordCount: number
    svgCount: number
  }>
  title: string
  filename: string
  cues: string[]
  created: string
  content: string
  raw: string
  wordCount: number
  svgCount: number
  refs: KbCardRefSummary[]
  citedBy: KbCardRefSummary[]
  placements: KbPlacementInfo[]
  ports: KbResolvedBranchPort[]
}

export interface KbForestNode {
  id: string
  title: string
  isNursery: boolean
  wordCount: number
  totalUnitCount: number
  ports: Array<{
    name: string
    unitCount: number
    entries: Array<{
      id: string
      kind: KbCardKind
      title: string
      twinIds: string[]
      reason: string
      childNode?: KbForestNode
    }>
  }>
}

export interface KbSearchSnippet {
  ref: string
  id: string
  path: string
  filename: string
  kind: KbCardKind
  title: string
  cues: string[]
  content: string
  enrichedContent: string
  wordCount: number
  svgCount: number
  score: number
  twins: Array<{ id: string; title: string; content: string }>
  placements: Array<{
    structureId: string
    structureTitle: string
    portName: string
    reason: string
    ancestors: Array<{ id: string; title: string }>
    siblings: Array<{ id: string; title: string; reason: string }>
  }>
  refs: KbCardRefSummary[]
  citedBy: KbCardRefSummary[]
}

export type KbDraftAction =
  | 'create_knowledge'
  | 'create_twin'
  | 'update_card'
  | 'evolve_structure'

export interface KbDraftPlacementInput {
  structureId: string
  portName: string
  reason: string
}

export interface KbDraftStructurePortInput {
  name: string
  entries: Array<{
    targetId: string
    reason: string
  }>
}

export interface KbDraftStructurePatch {
  id?: string
  tempRef?: string
  title: string
  cues?: string[]
  content: string
  ports: KbDraftStructurePortInput[]
}

export interface KbDraftPayload {
  action: KbDraftAction
  targetId?: string
  mainId?: string
  title?: string
  cues?: string[]
  refs?: string[]
  content?: string
  placements?: KbDraftPlacementInput[]
  ports?: KbDraftStructurePortInput[]
  structures?: KbDraftStructurePatch[]
  note?: string
}

export interface KbDraftRecord {
  draftId: string
  createdAt: string
  updatedAt: string
  payload: KbDraftPayload
  summaryTitle: string
  lintIssues: KbLintIssue[]
  previewFiles: Array<{
    id: string
    filename: string
    raw: string
  }>
}

export interface KbOverviewResponse {
  kbHome: string
  rootDir: string
  headSha: string | null
  cards: KbCardSummary[]
  forest: {
    roots: KbForestNode[]
    nursery: KbForestNode | null
  }
  drafts: KbDraftRecord[]
  stats: {
    knowledgeMainCount: number
    knowledgeTwinCount: number
    structureCount: number
    draftCount: number
  }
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
  listDir?: ListDirFn
  createDir?: CreateDirFn
  openInFiles?: (target: {
    uri: string
    source?: string
    label?: string
    filePath?: string
  }) => Promise<void>
  dispatchAgent?: (options: KbDispatchAgentRequest) => Promise<KbDispatchAgentResponse>
  prompt?: (options: KbPromptRequest) => Promise<KbPromptResponse>
}

export interface KbCommands {
  /** 在工作区选中指定卡片（如 "42"、"S1"）或待入盒草稿（"draft:xxx"） */
  openCard: (target: { id: string }) => void
  /** 兼容旧调用方的路径/编号打开入口 */
  openEntry: (target: { path: string }) => void
  /** 面向 Router 与无状态 Agent 的只读 BM25 + 脉络检索契约 */
  search: (params: { query: string; limit?: number }) => Promise<{
    headSha: string | null
    query: string
    total: number
    snippets: KbSearchSnippet[]
  }>
  /** 公共实体契约化检索动作（留存查询快照） */
  query: ItemAction<
    { query: string; limit?: number },
    {
      headSha: string | null
      query: string
      total: number
      snippets: KbSearchSnippet[]
    }
  >
  /** 读取已确认基线的结构卡森林骨架 */
  getForest: () => Promise<{
    headSha: string | null
    roots: KbForestNode[]
    nursery: KbForestNode | null
  }>
  /** 读取单张已确认基线卡片详情 */
  getCard: (id: string) => Promise<{
    headSha: string
    card: KbCardDetail
  }>
}
