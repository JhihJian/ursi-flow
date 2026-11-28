/**
 * 集合流的帧合并：纯函数，不碰网络与 React。
 *
 * 服务端每次连接必推一帧 `snapshot`（订阅时刻的完整集合），之后推 `upserted`
 * （整条实体）与 `removed`（id 列表）。帧只在 `revision` 更大时应用，乱序与
 * 重复帧直接丢；`epoch` 变了说明服务端重启，下一帧快照整份替换即可，客户端不用做什么。
 * 流断了由 `useSessions` 退回轮询，连上后拿一帧快照换回去，两者不互相转换。
 */
import type { SessionRow } from './api'

export type CollectionFrame =
  | { type: 'snapshot'; epoch: string; revision: number; sessions: SessionRow[]; heartbeatDetected: boolean; pendingDetails: number; truncated: boolean }
  | { type: 'upserted'; revision: number; sessions: SessionRow[] }
  | { type: 'removed'; revision: number; ids: string[] }
  | { type: 'meta'; revision: number; heartbeatDetected: boolean }
  | { type: 'heartbeat'; revision: number }

export interface Collection {
  epoch: string
  revision: number
  /** 按 id 索引的实体；列表展示时再排序。 */
  byId: Map<string, SessionRow>
  heartbeatDetected: boolean
  pendingDetails: number
  truncated: boolean
}

/** 帧的 revision 不比当前大就丢：重复帧、乱序帧都不会把旧数据盖回去。 */
export function applyFrame(current: Collection | null, frame: CollectionFrame): Collection | null {
  if (frame.type === 'snapshot') {
    return {
      epoch: frame.epoch,
      revision: frame.revision,
      byId: new Map(frame.sessions.map((row) => [row.id, row])),
      heartbeatDetected: frame.heartbeatDetected,
      pendingDetails: frame.pendingDetails,
      truncated: frame.truncated,
    }
  }
  // 非快照帧只在已有集合并且 revision 更大时应用；重复、乱序、首帧之前的都丢。
  if (!current || frame.revision <= current.revision) return current
  current.revision = frame.revision
  switch (frame.type) {
    case 'upserted': {
      // 原地改：上千条会话每来一帧就复制一份 Map 太浪费。
      for (const row of frame.sessions) current.byId.set(row.id, row)
      return current
    }
    case 'removed': {
      for (const id of frame.ids) current.byId.delete(id)
      return current
    }
    case 'meta':
      current.heartbeatDetected = frame.heartbeatDetected
      return current
    case 'heartbeat':
      return current
  }
}
