/**
 * 「从界面发起」的徽标。侧栏会话行尾与会话页标题行共用这一份：两处长得一样，
 * 不会一边是图标一边是文字。
 *
 * 只画图标不写文字：侧栏是窄栏，徽标要能挤在标题右侧而不把标题压掉半行。
 * 图标之外的口径靠 `title` 与 `aria-label` 给出，鼠标停上去或读屏都说得清。
 */

/** 小窗：一个描边矩形、一道标题栏分线、一个圆点。绘制盒 12×12，与其它图标同一套画法。 */
function WindowIcon() {
  return (
    <svg
      viewBox="0 0 12 12"
      width="11"
      height="11"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="1.7" y="2.5" width="8.6" height="7" rx="1.3" />
      <path d="M1.7 4.6h8.6" />
      <circle cx="3.3" cy="3.55" r="0.4" fill="currentColor" stroke="none" />
    </svg>
  )
}

const LABEL = '从 pi-web 界面发起'

export function WebOriginBadge() {
  return (
    <span className="piorigin-badge" role="img" aria-label={LABEL} title={LABEL}>
      <WindowIcon />
    </span>
  )
}
