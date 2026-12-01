import type { EntityUri } from './uri.ts'

export type ObjectStatus = 'pending' | 'in_progress' | 'completed'

export interface EntityBadge {
  label: string
  tone?: 'strong' | 'neutral' | 'muted'
}

export interface EntityField {
  key: string
  label: string
  value: string
  format?: 'text' | 'mono' | 'uri'
}

export interface EntityExcerpt {
  format: 'text' | 'markdown' | 'code' | 'list'
  content: string
  collapsedLines?: number
}

export type EntityCard = {
  uri: EntityUri
  app: string
  kind: string
  title: string
  /** 可选：关联的位置 URI（file:// 或 ssh://），可直接联动 fs-web 打开目录 */
  locationUri?: string
  /** 应用自控：小标签（如内部细状态、优先级、模型名） */
  badges?: EntityBadge[]
  /** 应用自控：键值字段（如 Token 用量、命中条数、返工次数） */
  fields?: EntityField[]
  /** 应用自控：内容摘要（如查询命中的标题列表、Agent 回复摘录） */
  excerpt?: EntityExcerpt
  createdAt: string
  updatedAt: string
} & (
  | { entityType: 'object'; status: ObjectStatus }
  | { entityType: 'item'; status?: never }
)

export interface EntityRelation {
  from: EntityUri
  to: EntityUri
  /** 产生这条关联的动作名（如 'submit' | 'query' | 'prompt'） */
  verb: string
  createdAt: string
}

export interface EntityMeta {
  app: string
  title: string
  primaryObjectKind: string
  objectKinds: Array<{ kind: string; label: string }>
  itemKinds: Array<{ kind: string; label: string }>
}

export interface EntityListFilter {
  status?: ObjectStatus | ObjectStatus[]
  kind?: string
  locationUri?: string
  query?: string
  limit?: number
}

export interface EntityResolveResult {
  cards: EntityCard[]
  relations: EntityRelation[]
  missing: EntityUri[]
}

export interface EntityProvider {
  meta: () => Promise<EntityMeta>
  /** 按三态、目录位置或关键词查本应用的工作对象 */
  listObjects: (filter?: EntityListFilter) => Promise<EntityCard[]>
  /** 按 URI 批量返回实体卡片（含 object 与 item）以及关联的边 */
  resolve: (uris: EntityUri[]) => Promise<EntityResolveResult>
}

/** 公共入参：任何跨应用动作都必须携带发起方实体 URI */
export type ActionInput<TPayload> = TPayload & {
  caller: EntityUri
}

/** 第一类：获取结果型接口（返回无状态 item + 本次结果数据） */
export interface ItemActionReceipt<TData> {
  entity: EntityUri
  entityType: 'item'
  data: TData
}

export type ItemAction<TPayload, TData> = (
  input: ActionInput<TPayload>,
) => Promise<ItemActionReceipt<TData>>

/** 第二类：派发工作型接口（在接收方创建新的有状态 object） */
export interface ObjectActionReceipt<TExtra = void> {
  entity: EntityUri
  entityType: 'object'
  data?: TExtra
}

export type ObjectAction<TPayload, TExtra = void> = (
  input: ActionInput<TPayload>,
) => Promise<ObjectActionReceipt<TExtra>>
