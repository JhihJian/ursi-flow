import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export interface DialogProps {
  open: boolean
  title: string
  onClose: () => void
  /** 宽度 px，默认 420。 */
  width?: number
  children?: ReactNode
}

/** 面板内可聚焦的元素。面板自身 tabIndex=-1，落在选择器之外，不算候选。 */
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

function focusablesWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => element.getAttribute('aria-hidden') !== 'true',
  )
}

/**
 * 模态对话框：遮罩固定盖住视口，面板居中，portal 到 document.body。
 *
 * 这是 workspace-shell 契约第 6 节允许的唯一 `position: fixed` 例外：
 * 模态的意图就是打断宿主的一切操作，遮罩必须盖住整个视口。
 * 其它浮层（右键菜单、点击弹层）仍旧走 `ContextMenu`，挂在模块容器内。
 */
export function Dialog({ open, title, onClose, width = 420, children }: DialogProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  // onClose 常是调用方的内联箭头函数，用 ref 持最新值，监听只在开合时挂一次。
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const close = () => onCloseRef.current()
  // 打开前的焦点元素：关闭后还回去，键盘用户不会丢位置。每次打开都重记一次。
  const openerRef = useRef<HTMLElement | null>(null)
  const wasOpen = useRef(false)

  useEffect(() => {
    if (open === wasOpen.current) return
    wasOpen.current = open
    if (open) {
      openerRef.current = document.activeElement as HTMLElement | null
      const panel = panelRef.current
      if (!panel) return
      // 焦点进面板内第一个可聚焦元素；一个都没有时落在面板本身（tabIndex=-1）。
      const first = focusablesWithin(panel)[0]
      ;(first ?? panel).focus()
      return
    }
    openerRef.current?.focus?.()
    openerRef.current = null
  }, [open])

  // Esc 关闭。模态期间焦点被限制在面板内，但监听挂 window 更稳：
  // 焦点万一落在面板外（调用方自己移过焦），Esc 仍然是「关掉这个对话框」。
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open])

  // Tab 循环限制在面板内：焦点在最后一项时 Tab 回到第一项，第一项 Shift+Tab 到最后一项。
  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    if (!panel) return
    const items = focusablesWithin(panel)
    const active = document.activeElement as HTMLElement | null
    if (items.length === 0) {
      event.preventDefault()
      panel.focus()
      return
    }
    const first = items[0]!
    const last = items[items.length - 1]!
    // 焦点在面板本身时算「在第一项之前」，按 Tab 应当进第一项。
    const insideActive = active !== panel && panel.contains(active) ? active : null
    if (event.shiftKey) {
      if (insideActive !== first && insideActive !== null) return
      event.preventDefault()
      last.focus()
      return
    }
    if (insideActive !== last && insideActive !== null) return
    event.preventDefault()
    first.focus()
  }

  if (!open) return null

  return createPortal(
    <div
      className="sb-dialog-backdrop"
      onClick={(event) => {
        // 只认遮罩本身的点击：面板内的点击 target 不是遮罩，
        // 从面板里拖选文字松手落在遮罩上也不会误关。
        if (event.target === event.currentTarget) close()
      }}
    >
      <div
        ref={panelRef}
        className="sb-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        style={{ width }}
        onKeyDown={onPanelKeyDown}
      >
        <div className="sb-dialog-head">
          <h2 className="sb-dialog-title">{title}</h2>
          <button type="button" className="sb-dialog-close" aria-label="关闭" onClick={close}>
            ×
          </button>
        </div>
        <div className="sb-dialog-body">{children}</div>
      </div>
    </div>,
    document.body,
  )
}
