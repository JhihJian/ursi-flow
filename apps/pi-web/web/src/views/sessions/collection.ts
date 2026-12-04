/**
 * pi 会话列表的集合流适配层：帧格式与合并规则来自 `@ursi/session-collection`，
 * 这里只把 `SessionRow` 的 id 取法告诉它。流断了由 `useSessions` 退回轮询，
 * 连上后拿一帧快照换回去，两者不互相转换。
 */
import {
  applyFrame as applyGenericFrame,
  type Collection,
  type CollectionFrame as GenericFrame,
} from '@ursi/session-collection'
import type { SessionRow } from './api'

export type CollectionFrame = GenericFrame<SessionRow>
export type { Collection }

const idOf = (row: SessionRow): string => row.id

/** pi 会话列表默认不原地改：React 靠引用变化感知列表更新。 */
export function applyFrame(
  current: Collection<SessionRow> | null,
  frame: CollectionFrame,
): Collection<SessionRow> | null {
  return applyGenericFrame(current, frame, { idOf })
}
