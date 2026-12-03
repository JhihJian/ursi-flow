import { createContext, useContext, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import { cx } from './cx'
import { SidebarRow } from './sidebar-row'

/** 当前所在分组的深度。SidebarGroup 读它决定自己的缩进，往下传时 +1。 */
const DepthContext = createContext(0)

export interface SidebarGroupProps {
  /** 是否展开子级。受控：状态由调用方持有，组件只渲染。 */
  open: boolean
  /** 点击父行或 chevron 时触发，调用方在这里翻转 open。只管翻转，选中之类的模块行为放 onClick。 */
  onToggle: () => void
  /** 点父行时触发（chevron 不触发）。模块在这里做自己的「选中」，翻转已经由 onToggle 负责。 */
  onClick?: () => void
  /** 父行内容，传给 SidebarRow 的 label。 */
  label: ReactNode
  /** 父行说明，传给 SidebarRow 的 meta。 */
  meta?: ReactNode
  /** 父行尾部，传给 SidebarRow 的 trailing（标记、计数之外的附加物）。 */
  trailing?: ReactNode
  active?: boolean
  title?: string
  onContextMenu?: (event: MouseEvent) => void
  /** 父行的额外类名。 */
  className?: string
  /** 覆盖自动推断的嵌套深度。根级分组不传，嵌套在另一个 SidebarGroup 里时自动 +1。 */
  depth?: number
  /** 是否显示折叠箭头，默认 true；false 时仅靠缩进表达父子关系。 */
  chevron?: boolean
  /** 折叠按钮的可访问名称，缺省为「展开」/「收起」。多个分组并列时传带对象名的文案，让读屏与 AI 能区分。 */
  toggleLabel?: string
  /** 子级。通常是 SidebarRow 或另一个 SidebarGroup。 */
  children?: ReactNode
}

/**
 * 可折叠的侧边栏分组：父行 + 子级列表。只管三件事：chevron、缩进、参考线。
 * 展开状态由调用方持有（受控），子级是什么由调用方决定。
 *
 * 父行是 div（SidebarRow as="div"），因为 chevron 是 button，HTML 不允许 button 嵌套。
 */
export function SidebarGroup({ open, onToggle, onClick, label, meta, trailing, active, title, onContextMenu, className, depth, chevron = true, toggleLabel, children }: SidebarGroupProps) {
  const inherited = useContext(DepthContext)
  const level = depth ?? inherited
  return (
    <DepthContext value={level + 1}>
      <div className={cx('sb-group', open && 'is-open', !chevron && 'no-chevron')} style={{ '--sb-depth': level } as CSSProperties}>
        <SidebarRow
          as={chevron ? 'div' : 'button'}
          className={className}
          active={active}
          title={title}
          onClick={() => {
            if (chevron) onToggle()
            onClick?.()
          }}
          onContextMenu={onContextMenu}
          leading={
            chevron ? (
              <button
                type="button"
                className={cx('sb-chevron', open && 'is-open')}
                aria-label={toggleLabel ?? (open ? '收起' : '展开')}
                aria-expanded={open}
                onClick={(event) => {
                  event.stopPropagation()
                  onToggle()
                }}
              >
                ▸
              </button>
            ) : undefined
          }
          label={label}
          meta={meta}
          trailing={trailing}
        />
        {open ? <div className="sb-group-children">{children}</div> : null}
      </div>
    </DepthContext>
  )
}
