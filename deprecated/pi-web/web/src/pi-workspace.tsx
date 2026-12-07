import { Suspense, lazy, useEffect, useState, type ReactNode } from 'react'
import { usePiNav } from './pi-nav'

const PiTuiWorkspaceLazy = lazy(() =>
  import('./views/tui/PiTuiWorkspace').then((module) => ({ default: module.PiTuiWorkspace })),
)
const ConfigPageLazy = lazy(() =>
  import('./config-page').then((module) => ({ default: module.ConfigPage })),
)

function WorkspaceFallback({ text }: { text: string }) {
  return (
    <div className="pi-tui-empty-stage">
      <p className="pi-tui-recent-meta">{text}</p>
    </div>
  )
}

/**
 * 工作区：TUI 对话页与配置页按 PiNav 渲染。
 *
 * TUI 对话页常驻挂载（使用 hidden 切换），保证切去配置页再切回来时 PTY 与 xterm 状态不丢。
 * 配置页首次进入才挂载，挂载后保留。
 */
export function PiWorkspace({
  apiBaseUrl = '',
  storageKey = 'ursi.pi',
}: {
  apiBaseUrl?: string
  storageKey?: string
}): ReactNode {
  const { page } = usePiNav()
  const [configSeen, setConfigSeen] = useState(false)
  useEffect(() => {
    if (page.kind === 'config') setConfigSeen(true)
  }, [page])

  return (
    <div className="pi-workspace">
      <div className="pi-workspace-page" hidden={page.kind !== 'chat'}>
        <Suspense fallback={<WorkspaceFallback text="加载 Pi TUI…" />}>
          <PiTuiWorkspaceLazy apiBaseUrl={apiBaseUrl} storageKey={storageKey} />
        </Suspense>
      </div>
      {configSeen ? (
        <div className="pi-workspace-page" hidden={page.kind !== 'config'}>
          <Suspense fallback={<WorkspaceFallback text="加载配置…" />}>
            <ConfigPageLazy />
          </Suspense>
        </div>
      ) : null}
    </div>
  )
}
