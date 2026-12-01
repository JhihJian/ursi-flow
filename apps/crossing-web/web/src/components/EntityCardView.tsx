import { useState } from 'react'
import type { EntityCard, EntityUri, ObjectStatus } from '@ursi/entity'

export const STATUS_LABELS: Record<ObjectStatus, string> = {
  pending: '待开始',
  in_progress: '进行中',
  completed: '已完结',
}

export function EntityCardView({
  card,
  relationVerb,
  compact = false,
  defaultExpanded = false,
  onFocus,
  onNavigate,
  onOpenLocation,
}: {
  card: EntityCard
  relationVerb?: string
  compact?: boolean
  defaultExpanded?: boolean
  onFocus?: (uri: EntityUri) => void
  onNavigate?: (uri: EntityUri) => void
  onOpenLocation?: (locationUri: string) => void
}) {
  const [excerptOpen, setExcerptOpen] = useState(defaultExpanded)

  return (
    <article
      className={[
        'crossing-card',
        card.entityType === 'item' ? 'is-item' : 'is-object',
        compact ? 'is-compact' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="crossing-card-head">
        <span className="crossing-card-app">{card.app}</span>
        <span className="crossing-card-kind">{card.kind}</span>
        {relationVerb ? <span className="crossing-card-verb">{relationVerb}</span> : null}
        {card.entityType === 'object' ? (
          <span className={`crossing-status crossing-status--${card.status}`}>
            <span className="crossing-status-dot" aria-hidden="true" />
            {STATUS_LABELS[card.status]}
          </span>
        ) : (
          <span className="crossing-item-tag">产物</span>
        )}
      </div>

      <div className="crossing-card-title" title={card.title}>
        {card.title}
      </div>

      {card.badges?.length ? (
        <div className="crossing-card-badges">
          {card.badges.map((badge, idx) => (
            <span key={`${badge.label}-${idx}`} className={`crossing-badge tone-${badge.tone ?? 'neutral'}`}>
              {badge.label}
            </span>
          ))}
        </div>
      ) : null}

      {card.fields?.length ? (
        <dl className="crossing-card-fields">
          {card.fields.map((field) => (
            <div key={field.key} className="crossing-field-row">
              <dt>{field.label}</dt>
              <dd className={field.format === 'mono' || field.format === 'uri' ? 'is-mono' : ''}>
                {field.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {card.excerpt ? (
        <div className="crossing-card-excerpt-wrap">
          <button
            type="button"
            className="crossing-excerpt-toggle"
            onClick={() => setExcerptOpen((v) => !v)}
          >
            {excerptOpen ? '收起摘要' : '展开摘要'}
          </button>
          {excerptOpen ? (
            <pre className="crossing-card-excerpt">{card.excerpt.content}</pre>
          ) : null}
        </div>
      ) : null}

      <div className="crossing-card-actions">
        {onFocus ? (
          <button type="button" className="crossing-btn" onClick={() => onFocus(card.uri)}>
            看关联
          </button>
        ) : null}
        {card.locationUri && onOpenLocation ? (
          <button
            type="button"
            className="crossing-btn"
            title={card.locationUri}
            onClick={() => onOpenLocation(card.locationUri!)}
          >
            目录
          </button>
        ) : null}
        {onNavigate && card.entityType === 'object' ? (
          <button type="button" className="crossing-btn is-primary" onClick={() => onNavigate(card.uri)}>
            打开
          </button>
        ) : null}
      </div>
    </article>
  )
}
