import { usePi } from './pi-context'
import { usePiNav } from './pi-nav'
import { useSessionsController } from './views/sessions/sessions-context'
import { activityText } from './views/sessions/lib/activity'

/** 状态栏：home 与当前页面的摘要。当前会话的事实从实体取，不问 ChatProvider。 */
export function PiStatus() {
  const { home, homePath, loading } = usePi()
  const { page } = usePiNav()
  const { listing } = useSessionsController()

  const name = home?.name ?? (homePath ? homePath.split('/').slice(-2).join('/') : '未选 home')

  if (loading) return <span>Pi · 加载中</span>
  if (!homePath) return <span>Pi · 未选择 pi home</span>

  if (page.kind === 'chat') {
    if (page.id === null) {
      const total = listing ? String(listing.sessions.length) : '—'
      return (
        <span>
          {name} · 新对话 · 会话 {total}
        </span>
      )
    }
  }
  if (page.kind === 'config') return <span>{name} · 配置</span>

  const row = listing?.sessions.find((item) => item.id === page.id)
  if (!row) return <span>{name} · 会话</span>
  const progress = activityText(row)
  return (
    <span>
      {name} · {progress}
      {row.model ? ` · ${row.model}` : ''}
    </span>
  )
}
