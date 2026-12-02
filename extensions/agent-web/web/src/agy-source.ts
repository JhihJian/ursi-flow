import {
  applyPiCollectionFrame,
  parsePiCollectionFrame,
  toPiSessionCard,
  type PiCollectionFrame,
  type PiCollectionState,
  type PiRawSession,
} from './pi-source'
import type { AgentSessionCardModel } from './types'

/**
 * agy-web 活跃会话数据源适配器。
 *
 * 消费 agy-web 的 `GET /api/sessions` 与 `GET /api/sessions/events`（SSE 集合流），
 * 将 AgySessionEntity 投影转换成通用的 `AgentSessionCardModel`（`agentType: 'agy'`）。
 */

export type AgyRawSession = PiRawSession & {
  agentType?: 'agy'
}

export function toAgySessionCard(raw: AgyRawSession): AgentSessionCardModel {
  const base = toPiSessionCard(raw)
  return {
    ...base,
    cardId: `agy:${raw.id}`,
    agentType: 'agy',
  }
}

export function parseAgyCollectionFrame(rawText: string): PiCollectionFrame | null {
  const parsed = parsePiCollectionFrame(rawText)
  if (!parsed) return null
  if (parsed.type === 'snapshot') {
    return {
      ...parsed,
      sessions: parsed.sessions.map((card) => ({
        ...card,
        cardId: `agy:${card.sessionId}`,
        agentType: 'agy',
      })),
    }
  }
  if (parsed.type === 'upserted') {
    return {
      ...parsed,
      sessions: parsed.sessions.map((card) => ({
        ...card,
        cardId: `agy:${card.sessionId}`,
        agentType: 'agy',
      })),
    }
  }
  return parsed
}

export function applyAgyCollectionFrame(
  current: PiCollectionState | null,
  frame: PiCollectionFrame,
): PiCollectionState | null {
  return applyPiCollectionFrame(current, frame)
}
