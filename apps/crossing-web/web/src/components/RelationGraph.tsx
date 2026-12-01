import type { EntityCard, EntityRelation, EntityUri } from '@ursi/entity'
import type { NeighborhoodResult } from '../graph.ts'
import { STATUS_LABELS } from './EntityCardView.tsx'

interface GraphNodeLayout {
  card: EntityCard
  col: number
  row: number
  x: number
  y: number
}

const NODE_W = 168
const NODE_H = 62
const COL_GAP = 64
const ROW_GAP = 16

export function RelationGraph({
  neighborhood,
  onFocus,
  onNavigate,
}: {
  neighborhood: NeighborhoodResult | null
  onFocus: (uri: EntityUri) => void
  onNavigate: (uri: EntityUri) => void
}) {
  if (!neighborhood) {
    return (
      <div className="crossing-empty">
        在左侧列表或看板中点击任意实体的「看关联」，即可在此查看上下游关系图。
      </div>
    )
  }

  const { center, upstream, items, downstream, relations } = neighborhood
  const nodes: GraphNodeLayout[] = []
  const posByUri = new Map<EntityUri, { x: number; y: number }>()

  const leftCards = upstream.map((u) => u.card)
  const rightCards = [...downstream.map((d) => d.card), ...items.map((it) => it.card)]
  const activeCols = [leftCards, [center], rightCards].filter((col) => col.length > 0)

  const maxRows = Math.max(1, ...activeCols.map((c) => c.length))
  const totalHeight = maxRows * (NODE_H + ROW_GAP) + 24

  const placeColumn = (cards: EntityCard[], col: number) => {
    const colHeight = cards.length * NODE_H + Math.max(0, cards.length - 1) * ROW_GAP
    const startY = Math.max(12, (totalHeight - colHeight) / 2)
    cards.forEach((card, idx) => {
      const x = 16 + col * (NODE_W + COL_GAP)
      const y = startY + idx * (NODE_H + ROW_GAP)
      nodes.push({ card, col, row: idx, x, y })
      posByUri.set(card.uri, { x, y })
    })
  }

  activeCols.forEach((cards, colIdx) => placeColumn(cards, colIdx))

  const svgWidth = 16 * 2 + activeCols.length * NODE_W + Math.max(0, activeCols.length - 1) * COL_GAP
  const svgHeight = Math.max(200, totalHeight)

  const visibleRelations: EntityRelation[] = relations.filter(
    (rel) => posByUri.has(rel.from) && posByUri.has(rel.to),
  )

  return (
    <div className="crossing-graph-scroll">
      <div className="crossing-graph-canvas" style={{ width: svgWidth, height: svgHeight }}>
        <svg className="crossing-graph-svg" width={svgWidth} height={svgHeight} aria-hidden="true">
          <defs>
            <marker
              id="crossing-arrow"
              markerWidth="8"
              markerHeight="8"
              refX="7"
              refY="3"
              orient="auto"
            >
              <path d="M0,0 L7,3 L0,6 Z" fill="currentColor" />
            </marker>
          </defs>
          {visibleRelations.map((rel) => {
            const from = posByUri.get(rel.from)!
            const to = posByUri.get(rel.to)!
            const x1 = from.x + NODE_W
            const y1 = from.y + NODE_H / 2
            const x2 = to.x
            const y2 = to.y + NODE_H / 2
            const mx = (x1 + x2) / 2
            const my = (y1 + y2) / 2
            return (
              <g key={`${rel.from}-${rel.verb}-${rel.to}`}>
                <path
                  d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  markerEnd="url(#crossing-arrow)"
                />
                <rect x={mx - 26} y={my - 9} width="52" height="18" rx="2" className="crossing-edge-bg" />
                <text x={mx} y={my + 4} textAnchor="middle" className="crossing-edge-label">
                  {rel.verb}
                </text>
              </g>
            )
          })}
        </svg>

        {nodes.map(({ card, x, y }) => {
          const isCenter = card.uri === center.uri
          return (
            <div
              key={card.uri}
              style={{ left: x, top: y, width: NODE_W, height: NODE_H }}
              className={[
                'crossing-graph-node',
                card.entityType === 'item' ? 'is-item' : 'is-object',
                isCenter ? 'is-center' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onClick={() => onFocus(card.uri)}
              onDoubleClick={() => {
                if (card.entityType === 'object') onNavigate(card.uri)
              }}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onFocus(card.uri)
              }}
            >
              <div className="crossing-graph-node-meta">
                <span>
                  {card.app}.{card.kind}
                </span>
                <span>
                  {card.entityType === 'object' ? STATUS_LABELS[card.status] : 'item'}
                </span>
              </div>
              <div className="crossing-graph-node-title" title={card.title}>
                {card.title}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
