import type { CSSProperties } from 'react'

export type ChevronDirection = 'up' | 'down' | 'left' | 'right'

const ROTATION: Record<ChevronDirection, number> = {
  down: 0,
  left: 90,
  up: 180,
  right: -90,
}

/** 统一细线折角图标：12px 网格直角线条，与工作区出版物式版面一致。 */
export function ChevronIcon({
  direction,
  size = 12,
  className,
}: {
  direction: ChevronDirection
  size?: number
  className?: string
}) {
  const style: CSSProperties = { transform: `rotate(${ROTATION[direction]}deg)` }
  return (
    <svg
      className={className ? `ws-icon ${className}` : 'ws-icon'}
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      style={style}
    >
      <path
        d="M2.5 4.25L6 7.75L9.5 4.25"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
    </svg>
  )
}

/** 统一细线关闭图标，用于模块移除等紧凑图标按钮。 */
export function CloseIcon({
  size = 11,
  className,
}: {
  size?: number
  className?: string
}) {
  return (
    <svg
      className={className ? `ws-icon ${className}` : 'ws-icon'}
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3 3L9 9M9 3L3 9"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="square"
      />
    </svg>
  )
}

/** 标题栏左右侧栏开关图标：14px 直角矩形，直观标示左/右侧栏展开态。 */
export function PanelToggleIcon({
  side,
  open,
  size = 14,
}: {
  side: 'left' | 'right'
  open: boolean
  size?: number
}) {
  const splitX = side === 'left' ? 5.25 : 8.75
  const fillX = side === 'left' ? 2 : 9
  return (
    <svg
      className="ws-icon"
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      {open ? <rect x={fillX} y="2.5" width="3" height="9" fill="currentColor" opacity="0.22" /> : null}
      <rect x="1.75" y="2.25" width="10.5" height="9.5" stroke="currentColor" strokeWidth="1.2" />
      <line x1={splitX} y1="2.25" x2={splitX} y2="11.75" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  )
}
