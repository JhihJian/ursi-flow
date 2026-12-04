/**
 * 活跃会话集合流的帧合并：纯函数，不碰网络与 React。
 *
 * 服务端每次连接必推一帧 `snapshot`（订阅时刻的完整集合），之后推 `upserted`
 * （整条实体）与 `removed`（id 列表）。帧只在 `revision` 更大时应用，乱序与
 * 重复帧直接丢；`epoch` 变了说明服务端重启，下一帧快照整份替换即可。
 *
 * 这份逻辑原本有四份拷贝：pi-web 服务端、agy-web 服务端、pi-web 前端、agent-web
 * 的观测台。合并规则一旦漂移，会出现「同一条流在侧栏与观测台里数量不一致」这种
 * 很难查的问题，所以收到这里，只保留一份。
 */

/** 一帧集合流：`snapshot` 整份替换，其余按 id 增量。 */
export type CollectionFrame<T> =
  | {
      type: 'snapshot'
      epoch: string
      revision: number
      sessions: T[]
      heartbeatDetected: boolean
    }
  | { type: 'upserted'; revision: number; sessions: T[] }
  | { type: 'removed'; revision: number; ids: string[] }
  | { type: 'meta'; revision: number; heartbeatDetected: boolean }
  | { type: 'heartbeat'; revision: number }

/** 合并后的集合：按实体 id 索引，列表展示时再排序。 */
export interface Collection<T> {
  epoch: string
  revision: number
  byId: Map<string, T>
  heartbeatDetected: boolean
}

export interface ApplyOptions<T> {
  /** 从实体取 id：pi 与 agy 的投影形状不同，取 id 的方式由调用方给。 */
  idOf: (item: T) => string
  /**
   * 是否原地修改当前集合。默认 `false`（复制一份 Map，React 能感知引用变化）。
   * 上千条会话每帧复制一次 Map 太浪费时，由调用方声明原地修改并自己处理渲染。
   */
  mutate?: boolean
}

/** 帧的 revision 不比当前大就丢：重复帧、乱序帧都不会把旧数据盖回去。 */
export function applyFrame<T>(
  current: Collection<T> | null,
  frame: CollectionFrame<T>,
  options: ApplyOptions<T>,
): Collection<T> | null {
  if (frame.type === 'snapshot') {
    return {
      epoch: frame.epoch,
      revision: frame.revision,
      byId: new Map(frame.sessions.map((item) => [options.idOf(item), item])),
      heartbeatDetected: frame.heartbeatDetected,
    }
  }
  // 非快照帧只在已有集合并且 revision 更大时应用；重复、乱序、首帧之前的都丢。
  if (!current || frame.revision <= current.revision) return current

  const mutate = options.mutate === true
  // 只有真的动实体时才复制 Map：`meta` 与 `heartbeat` 每十几秒来一次，不值得复制上千条。
  const withMap = (): Collection<T> =>
    mutate ? current : { ...current, byId: new Map(current.byId) }

  switch (frame.type) {
    case 'upserted': {
      const base = withMap()
      base.revision = frame.revision
      for (const item of frame.sessions) base.byId.set(options.idOf(item), item)
      return base
    }
    case 'removed': {
      const base = withMap()
      base.revision = frame.revision
      for (const id of frame.ids) base.byId.delete(id)
      return base
    }
    case 'meta':
      return { ...current, revision: frame.revision, heartbeatDetected: frame.heartbeatDetected }
    case 'heartbeat':
      return { ...current, revision: frame.revision }
  }
}

/**
 * 解析服务端推来的原始文本帧：只认字段形状，实体投影交给调用方给的 `project`。
 * 形状不认识时返回 null，让调用方忽略这一帧。
 */
export function parseFrame<T>(
  raw: string,
  project: (item: unknown) => T,
): CollectionFrame<T> | null {
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
  if (!payload || typeof payload !== 'object') return null
  const revision = Number(payload.revision ?? 0)
  const list = (value: unknown): T[] =>
    Array.isArray(value) ? value.map((item) => project(item)) : []

  switch (payload.type) {
    case 'snapshot':
      return {
        type: 'snapshot',
        epoch: String(payload.epoch ?? ''),
        revision,
        sessions: list(payload.sessions),
        heartbeatDetected: payload.heartbeatDetected === true,
      }
    case 'upserted':
      return { type: 'upserted', revision, sessions: list(payload.sessions) }
    case 'removed':
      return {
        type: 'removed',
        revision,
        ids: Array.isArray(payload.ids) ? payload.ids.map(String) : [],
      }
    case 'meta':
      return { type: 'meta', revision, heartbeatDetected: payload.heartbeatDetected === true }
    case 'heartbeat':
      return { type: 'heartbeat', revision }
    default:
      return null
  }
}
