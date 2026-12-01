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

export interface KbRawPortEntry {
  targetId: string
  reason: string
  line: number
}

export interface KbRawBranchPort {
  name: string
  entries: KbRawPortEntry[]
  line: number
}

export interface KbParsedCardFile {
  filename: string
  fileId: string | null
  fileTitle: string | null
  hasFrontmatter: boolean
  id: string
  kind: KbCardKind
  isNursery: boolean
  rootNumber: number | null
  twinSuffix: string | null
  mainId: string | null
  title: string
  cues: string[]
  refs: string[]
  created: string
  /** 知识卡全文正文，或结构卡首个 `## ` 之前的共性思考正文 */
  content: string
  raw: string
  wordStats: KbWordStats
  /** 仅结构卡拥有分叉端口 */
  ports: KbRawBranchPort[]
  /** 知识卡中是否误写了 `## ` 二级标题分叉 */
  unexpectedHeadings: number[]
  syntaxIssues: KbLintIssue[]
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
  /** 从根结构卡到当前宿主结构卡的祖先路径（含宿主自身） */
  path: Array<{ id: string; title: string }>
  /** 同端口下的相邻条目摘要 */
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
  /** 独立逻辑单元计数：主卡及其所有孪生续卡合并计为 1，子结构卡计为 1 */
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
  /** 结构卡分叉数量；知识卡为 0 */
  portCount: number
  /** 结构卡挂载的独立逻辑单元总数；知识卡为所属结构卡数 */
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
  /** 兼容上游 Router 调用契约：卡片唯一编号 */
  ref: string
  id: string
  /** 兼容上游 Router 调用契约：文件名 */
  path: string
  filename: string
  kind: KbCardKind
  title: string
  cues: string[]
  content: string
  /** 面向无状态 Agent 组装的带脉络正文（含孪生续卡、宿主结构原因与引文摘要） */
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
  /** 若为空或 'NEW' 表示新建一张结构卡（入盒时自动分配 S<n>），否则为更新既有 S<n> */
  id?: string
  /** 在同一演化提案内部供父结构卡引用的临时占位符（例如 '$NEW_1'） */
  tempRef?: string
  title: string
  cues?: string[]
  content: string
  ports: KbDraftStructurePortInput[]
}

export interface KbDraftPayload {
  action: KbDraftAction
  /** create_knowledge / create_twin / update_card 使用 */
  targetId?: string
  mainId?: string
  title?: string
  cues?: string[]
  refs?: string[]
  content?: string
  placements?: KbDraftPlacementInput[]
  /** update_card（针对结构卡）使用 */
  ports?: KbDraftStructurePortInput[]
  /** evolve_structure（支持多张结构卡原子分裂/换根/立树）使用 */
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
