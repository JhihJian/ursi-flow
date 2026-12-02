import { usePi } from './pi-store'
import { usePiNav } from './pi-nav'
import { useSessionsController } from './views/sessions/sessions-context'
import type { SessionRow } from './views/sessions/api'

function phaseLabel(row: SessionRow): string {
  const phase = row.telemetry.phase
  if (phase.category === 'output') {
    if (phase.substate === 'thinking') return '思考中'
    if (phase.substate === 'tool_calling') return `调用 ${phase.toolName ?? 'tool'}`
    return '输出中'
  }
  if (phase.substate === 'wait_tool') return `执行 ${phase.toolName ?? 'tool'}`
  if (phase.substate === 'wait_llm') return '等待模型'
  if (row.state === 'failed') return '出错'
  return '空闲'
}

/** 状态栏：home 与当前页面的摘要。 */
export function PiStatus() {
  const { home, homePath, loading } = usePi()
  const { page } = usePiNav()
  const { listing } = useSessionsController()

  const name = home?.name ?? (homePath ? homePath.split('/').slice(-2).join('/') : '未选 home')

  if (loading) return <span>Pi · 加载中</span>
  if (!homePath) return <span>Pi · 未选择 pi home</span>

  if (page.kind === 'chat' && page.id === null) {
    const total = listing ? String(listing.sessions.length) : '—'
    return (
      <span>
        {name} · 新对话 · 会话 {total}
      </span>
    )
  }
  if (page.kind === 'config') return <span>{name} · 配置</span>

  const row = listing?.sessions.find((item) => item.id === page.id)
  if (!row) return <span>{name} · 会话</span>
  return (
    <span>
      {name} · {phaseLabel(row)}
      {row.model ? ` · ${row.model}` : ''}
    </span>
  )
}
