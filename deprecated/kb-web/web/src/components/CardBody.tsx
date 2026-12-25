import { useMemo, type MouseEvent } from 'react'
import { renderSafeCardMarkdown } from '../markdown'

export interface CardBodyProps {
  body: string
  onNavigate: (cardId: string) => void
}

export function CardBody({ body, onNavigate }: CardBodyProps) {
  const rendered = useMemo(() => renderSafeCardMarkdown(body), [body])

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    const link = target?.closest<HTMLElement>('[data-card-id]')
    if (!link) return
    const cardId = link.getAttribute('data-card-id')
    if (!cardId) return
    event.preventDefault()
    onNavigate(cardId)
  }

  return (
    <div className="kb-card-body-wrap">
      <div
        className="kb-card-body"
        onClick={handleClick}
        dangerouslySetInnerHTML={{ __html: rendered.html }}
      />
      {rendered.droppedSvgCount > 0 ? (
        <p className="kb-svg-notice">
          提示：单卡最多展示 1 张内嵌 SVG 矢量图，已省略其余 {rendered.droppedSvgCount} 张。
        </p>
      ) : null}
    </div>
  )
}
