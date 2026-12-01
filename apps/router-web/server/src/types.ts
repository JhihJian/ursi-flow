export type RouterTicketStage =
  | 'plan_review'
  | 'running'
  | 'result_review'
  | 'closed'

export type RouterTicketResolution = 'delivered' | 'rejected' | null
export type RouterAnnotationType = 'DELETION' | 'COMMENT'
export type RouterAnnotationTarget = 'plan' | 'output' | 'diff'

export interface RouterContextReference {
  id: string
  title: string
  content: string
  source?: string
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

export interface RouterTimelineEvent {
  id: string
  at: string
  stage: RouterTicketStage
  actor: 'router' | 'human' | 'executor'
  summary: string
}

export interface RouterTicket {
  id: string
  title: string
  brief: string
  tags: string[]
  source: string
  stage: RouterTicketStage
  resolution: RouterTicketResolution
  resolutionReason: string | null
  references: RouterContextReference[]
  planMarkdown: string
  executorId: string
  executorOptions: Record<string, string>
  runId: string | null
  output: string
  diff: string
  annotations: RouterAnnotation[]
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
  executorId: string
  defaultOptions: Record<string, string>
}

import type { EntityRelation } from '@ursi/entity'

export interface RouterStateSnapshot {
  tickets: RouterTicket[]
  rules: RouterPresetRule[]
  relations?: EntityRelation[]
}
