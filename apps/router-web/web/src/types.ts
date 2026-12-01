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

export interface RouterExecutorDescriptor {
  id: string
  label: string
  description?: string
  defaultOptions?: Record<string, string>
}

export interface RouterModuleHost {
  /** 可选：按需检索参考上下文 */
  contextProvider?: (query: string) => Promise<RouterContextReference[]>
  /** 可选：派发执行定稿方案或返工指令 */
  executor?: (req: {
    executorId: string
    instruction: string
    options?: Record<string, string>
  }) => Promise<{
    runId?: string
    output: string
    diff?: string
  }>
  /** 可选：工单进入终态时向外通知，由调用方自行消费 */
  onTicketClosed?: (ticket: RouterTicket) => void | Promise<void>
}

export interface RouterSubmitInput {
  title: string
  brief: string
  tags?: string[]
  source?: string
}

export interface RouterCommands {
  /** 唯一建单入口：仅需 title 与 brief 两个必填参数 */
  submit: (input: RouterSubmitInput) => Promise<{ ticketId: string }>
  /** 在工作区中打开并选中指定工单 */
  openTicket: (target: { ticketId: string }) => void
}
