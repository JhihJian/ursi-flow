export type RouterTicketStage =
  | 'evaluating'
  | 'awaiting_mandate'
  | 'executing'
  | 'awaiting_audit'
  | 'blocked'
  | 'completed'

export type RouterPriority = 'high' | 'medium' | 'low'
export type RouterAgentTarget = 'agy' | 'pi'
export type RouterEffortLevel = 'low' | 'medium' | 'high'
export type RouterAnnotationType = 'DELETION' | 'COMMENT'
export type RouterAnnotationTarget = 'mandate' | 'report' | 'diff'

export interface RouterKbSnippet {
  ref: string
  path: string
  title: string
  when: string
  kind: 'card' | 'article'
  slicedSection: string | null
  content: string
  tags?: string[]
  selected?: boolean
}

export interface RouterAnnotation {
  id: string
  target: RouterAnnotationTarget
  type: RouterAnnotationType
  quote: string
  comment?: string
  lineStart: number
  lineEnd: number
  createdAt: number
}

export interface RouterExecutorSpec {
  target: RouterAgentTarget
  agentName?: string
  model?: string
  effort?: RouterEffortLevel
  cwd: string
  sessionId?: string
}

export interface RouterTimelineEvent {
  id: string
  at: string
  stage: RouterTicketStage
  actor: 'router' | 'human' | 'agent'
  summary: string
}

export interface RouterTicket {
  id: string
  source: string
  todoTaskId: string | null
  triggerSourceId: string | null
  rawTitle: string
  rawLog: string
  tags: string[]
  priority: RouterPriority
  projectId: string | null
  projectName: string | null
  locationUri: string | null
  stage: RouterTicketStage
  autoDispatch: boolean
  searchQuery: string
  kbHeadSha: string | null
  kbSnippets: RouterKbSnippet[]
  mandateMarkdown: string
  executor: RouterExecutorSpec
  outputReport: string
  outputDiff: string
  annotations: RouterAnnotation[]
  blockedReason: string | null
  revisionCount: number
  timeline: RouterTimelineEvent[]
  createdAt: string
  updatedAt: string
}

export interface RouterPresetRule {
  id: string
  name: string
  description: string
  matchKeywords: string[]
  target: RouterAgentTarget
  agentName: string
  model: string
  effort: RouterEffortLevel
  defaultCwd: string
  autoDispatchAllowed: boolean
}

export interface RouterStateSnapshot {
  tickets: RouterTicket[]
  rules: RouterPresetRule[]
}
