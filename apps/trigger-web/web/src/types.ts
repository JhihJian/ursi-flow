import type { CreateDirFn, ListDirFn } from '@ursi/directory-picker'

export type TriggerSourceKind = 'github' | 'feishu' | 'alert' | 'webhook'

export type TriggerPriority = 'high' | 'medium' | 'low'

export type TriggerItemStatus = 'pending' | 'queued_todo' | 'routed' | 'ignored'

export interface TriggerSourceAdapter {
  id: string
  name: string
  kind: TriggerSourceKind
  description: string
  enabled: boolean
  /** 可选：自定义 HTTP JSON 端点或平台标识 */
  endpoint?: string
  /** 默认关联项目名 */
  defaultProjectName?: string
  /** 默认位置契约 URI（如 file:///... 或 ssh://...） */
  defaultLocationUri?: string
  /** 默认自由标签 */
  defaultTags?: string[]
  lastSyncedAt?: number
}

export interface TriggerWorkItem {
  id: string
  externalId: string
  adapterId: string
  sourceKind: TriggerSourceKind
  title: string
  rawBody: string
  requester: string
  priority: TriggerPriority
  tags: string[]
  projectName: string
  locationUri: string
  status: TriggerItemStatus
  linkedTodoTaskId?: string
  linkedRouterTicketId?: string
  createdAt: number
}

export interface TriggerModuleHost {
  /** 接 todo-web 的 commands.enqueueTask */
  enqueueTodoTask?: (input: {
    title: string
    priority?: TriggerPriority
    tags?: string[]
    projectName?: string | null
    locationUri?: string | null
    log?: string | null
  }) => Promise<{ taskId: string; projectId: string | null }>
  /** 接 todo-web 的 commands.openTaskById */
  openTodoTask?: (target: { taskId: string }) => Promise<void>
  /** 接 router-web 的 commands.ingestTrigger */
  routeTrigger?: (input: {
    sourceId: string
    title: string
    rawBody: string
    priority?: TriggerPriority
    tags?: string[]
    projectName?: string | null
    locationUri?: string | null
    todoTaskId?: string | null
  }) => Promise<{ ticketId: string }>
  /** 接 fs-web 的目录浏览与设备清单，用于入列前通过 DirCompleter 校准 locationUri */
  listDir?: ListDirFn
  createDir?: CreateDirFn
  devices?: () => Promise<Array<{ device: string; label: string }>>
  deviceCommandOf?: (device: string) => Promise<string | undefined> | string | undefined
}

export interface TriggerCommands {
  /** 供外部或自动化测试注入新工单，返回生成的工单 id */
  ingestExternalItem: (item: Partial<TriggerWorkItem> & { title: string }) => string
  /** 定位并选中指定工单 */
  openItem: (target: { id: string }) => void
}
