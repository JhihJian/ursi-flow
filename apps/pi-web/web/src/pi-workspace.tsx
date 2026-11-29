import { Suspense, lazy, useEffect, useState, type ReactNode } from 'react'
import { usePiNav } from './pi-nav'

const ChatPageLazy = lazy(() =>
  import('./views/thread/ChatPage').then((module) => ({ default: module.ChatPage })),
)
const ConfigPageLazy = lazy(() =>
  import('./config-page').then((module) => ({ default: module.ConfigPage })),
)

function WorkspaceFallback({ text }: { text: string }) {
  return (
    <div className="pichat pichat-workspace">
      <div className="pichat-center">
        <p className="pichat-hint">{text}</p>
      </div>
    </div>
  )
}

/**
 * 工作区：对话页与配置页按 PiNav 渲染。
 *
 * 对话页只有一个实例：空对话页与某条会话是同一个组件，按 sessionId 区分，不按会话建键，
 * 输入框里正在打的字不丢；换会话时流式片段由 ChatProvider 清掉，不靠重挂。
 * 配置页首次进入才挂载，挂载后保留。
 */
export function PiWorkspace(): ReactNode {
  const { page } = usePiNav()
  const [configSeen, setConfigSeen] = useState(false)
  useEffect(() => {
    if (page.kind === 'config') setConfigSeen(true)
  }, [page])

  return (
    <div className="pi-workspace">
      <div className="pi-workspace-page" hidden={page.kind !== 'chat'}>
        {page.kind === 'chat' ? (
          <Suspense fallback={<WorkspaceFallback text="加载对话…" />}>
            <ChatPageLazy sessionId={page.id} />
          </Suspense>
        ) : null}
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
