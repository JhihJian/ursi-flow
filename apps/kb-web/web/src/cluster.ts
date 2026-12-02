import type { CardSummary } from './types'

export interface ParsedCardId {
  root: number
  stem: string
  adj: string
  cong: string | null
}

export type ClusterMemberKind = 'trunk' | 'congener' | 'adjacent'

export interface ClusteredCardItem {
  card: CardSummary
  parsed: ParsedCardId
  kind: ClusterMemberKind
}

export interface RootCluster {
  root: number
  trunk: CardSummary | null
  items: ClusteredCardItem[]
}

const CARD_ID_RE = /^([1-9]\d*)([A-Z]*)([a-z]?)$/

export function parseCardIdParts(id: string): ParsedCardId {
  const match = CARD_ID_RE.exec(id.trim())
  if (!match) {
    return { root: Number.MAX_SAFE_INTEGER, stem: id, adj: '', cong: null }
  }
  const root = Number.parseInt(match[1], 10)
  const adj = match[2] ?? ''
  const cong = match[3] || null
  return {
    root,
    stem: `${match[1]}${adj}`,
    adj,
    cong,
  }
}

export function isSuperseded(supersededBy?: string | null): boolean {
  return typeof supersededBy === 'string' && supersededBy.trim().length > 0
}

export function filterCards(cards: CardSummary[], keyword: string): CardSummary[] {
  const needle = keyword.trim().toLowerCase()
  if (!needle) return cards
  return cards.filter((card) => {
    if (card.id.toLowerCase().includes(needle)) return true
    if (card.title.toLowerCase().includes(needle)) return true
    if (card.cues.some((cue) => cue.toLowerCase().includes(needle))) return true
    if (card.refs.some((ref) => ref.toLowerCase().includes(needle))) return true
    return false
  })
}

function compareWithinRoot(a: CardSummary, b: CardSummary): number {
  const pa = parseCardIdParts(a.id)
  const pb = parseCardIdParts(b.id)
  const stemA = a.stem || pa.stem
  const stemB = b.stem || pb.stem

  if (stemA !== stemB) {
    if (stemA.length !== stemB.length) {
      // 主干（无大写后缀）排在同前缀扩展支前面，但同长度时按字典序（如 32A < 32B）
      const adjA = stemA.slice(String(pa.root).length)
      const adjB = stemB.slice(String(pb.root).length)
      if (adjA.length === 0) return -1
      if (adjB.length === 0) return 1
      return adjA.localeCompare(adjB)
    }
    return stemA.localeCompare(stemB)
  }

  // 同 stem：主卡在前，congener ('a'..'z') 在后
  if (!pa.cong && pb.cong) return -1
  if (pa.cong && !pb.cong) return 1
  return (pa.cong ?? '').localeCompare(pb.cong ?? '')
}

/**
 * 将卡片按 `root` 根编号聚簇，并在簇内按主干 + congener/adjacent 顺序排列。
 */
export function clusterCardsByRoot(cards: CardSummary[]): RootCluster[] {
  const groups = new Map<number, CardSummary[]>()

  for (const card of cards) {
    const parsed = parseCardIdParts(card.id)
    const root = Number.isFinite(card.root) && card.root > 0 ? card.root : parsed.root
    const list = groups.get(root)
    if (list) {
      list.push(card)
    } else {
      groups.set(root, [card])
    }
  }

  const roots = Array.from(groups.keys()).sort((a, b) => a - b)

  return roots.map((root) => {
    const sorted = (groups.get(root) ?? []).slice().sort(compareWithinRoot)
    const rootId = String(root)
    const trunk = sorted.find((c) => c.id === rootId) ?? null
    const items: ClusteredCardItem[] = sorted.map((card) => {
      const parsed = parseCardIdParts(card.id)
      let kind: ClusterMemberKind = 'adjacent'
      if (card.id === rootId) {
        kind = 'trunk'
      } else if (parsed.cong !== null) {
        kind = 'congener'
      } else if (parsed.adj.length > 0) {
        kind = 'adjacent'
      }
      return { card, parsed, kind }
    })

    return { root, trunk, items }
  })
}
