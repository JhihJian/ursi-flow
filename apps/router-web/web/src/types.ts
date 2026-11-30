import type { CreateDirFn, ListDirFn } from '@ursi/directory-picker'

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

export interface RouterModuleHost {
  /** 极简知识检索唯一抽象（接 kb-web 的 commands.search） */
  searchKnowledge?: (params: {
    query: string
    limit?: number
  }) => Promise<{
    headSha?: string | null
    query?: string
    total?: number
    snippets: RouterKbSnippet[]
  }>
  /** 打开知识库对应词条或长文（接 kb-web 的 commands.openEntry） */
  openKnowledgeEntry?: (target: { path: string }) => void
  /** 向指定 Agent 派发执行或返工任务（接 agent-web 的 commands.dispatch） */
  dispatchAgent?: (req: {
    target?: 'agy' | 'pi'
    instruct: string
    cwd?: string
    model?: string
    effort?: 'low' | 'medium' | 'high'
    agent?: string
    wait?: boolean
  }) => Promise<{
    target: 'agy' | 'pi'
    sessionId: string
    answer: string | null
  }>
  /** 打开 Agent 交互会话（接 agent-web 的 commands.openSession） */
  openAgentSession?: (target: {
    agentType: 'agy' | 'pi'
    sessionId: string
    cwd?: string
  }) => void
  /** 将路由进度、Audit 验收结果或阻塞原因闭环回写给 todo-web（接 todo-web 的 commands.updateTaskOutcome） */
  syncTodoOutcome?: (input: {
    taskId: string
    status: 'in_progress' | 'blocked' | 'done'
    logAppend?: string
    resultAppend?: string
    blockedReason?: string
  }) => Promise<void>
  /** 在 todo-web 中定位原任务单（接 todo-web 的 commands.openTaskById） */
  openTodoTask?: (target: { taskId: string }) => Promise<void>
  /** 目录选择器数据源（接 fs-web 的 commands.browse） */
  listDir?: ListDirFn
  /** 新建目录（接 fs-web 的 commands.createDir） */
  createDir?: CreateDirFn
}

export interface RouterIngestTaskInput {
  taskId?: string
  source?: string
  title: string
  log?: string
  tags?: string[]
  priority?: 'high' | 'medium' | 'low'
  projectId?: string | null
  projectName?: string | null
  locationUri?: string | null
  autoDispatch?: boolean
}

export interface RouterIngestTriggerInput {
  sourceId: string
  title: string
  rawBody: string
  priority?: 'high' | 'medium' | 'low'
  tags?: string[]
  projectName?: string | null
  locationUri?: string | null
  todoTaskId?: string | null
}

export interface RouterCommands {
  /** 供 todo-web 的 host.routeTask 调用：将待办任务单转入 Router 检索知识、生成 Mandate 并派发把关 */
  ingestTask: (input: RouterIngestTaskInput) => Promise<{ ticketId: string }>
  /** 供 trigger-web 的 host.routeTrigger 调用：将外部事件或触发器工单转入 Router */
  ingestTrigger: (input: RouterIngestTriggerInput) => Promise<{ ticketId: string }>
  /** 在 Router 工作区中打开并选中指定工单 */
  openTicket: (target: { ticketId: string }) => void
}
