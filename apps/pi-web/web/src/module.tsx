import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import type { WorkspaceModule } from '@ursi/workspace-shell'
import { PiProvider, usePi } from './pi-context'
import { PiNavProvider, usePiNav } from './pi-nav'
import { configureApiBase, createApiClient } from './views/config/api/client'
import { PiSidebar } from './pi-sidebar'
import { PiWorkspace } from './pi-workspace'
import { PiStatus } from './pi-status'
import { ManagerProvider } from './views/config/module'
import { PiHostContext, type PiHost } from './host'
import { SessionsProvider, useSessionsController } from './views/sessions/sessions-context'
import { ChatProvider } from './views/chat/chat-context'
import { getCachedTrajectory } from './views/thread/useTrajectory'
import { version } from '../package.json'

/**
 * Pi Web：一个模块、一个侧栏、三种页面（轨迹、对话、配置）。
 *
 * home 在 PiProvider，页面与目录在 PiNav；chat 与 sessions 的控制器读它们，不各存一份。
 * 实体、状态机与接口契约见 docs/design/pi-web/OVERVIEW.md。
 */

export interface PiModuleOptions {
  /** 接口前缀；合并后的服务同源，默认空前缀。 */
  apiBaseUrl?: string
  /** localStorage 键前缀。 */
  storageKey?: string
  /** 宿主能力：目录浏览与设备清单由组合根注入，模块自己不实现浏览。 */
  host?: PiHost
}

/**
 * home 一变：会话列表的根自动换成它的 sessions/（SessionsProvider 直接从 PiContext 拿，不需要桥），
 * 当前目录清空（别的 home 下的目录对这里没有意义），页面离开会话页。
 */
function FollowHome() {
  const { homePath, sessionsRoot } = usePi()
  const { setCwd } = usePiNav()
  const lastHome = useRef(homePath)

  useEffect(() => {
    if (!sessionsRoot || lastHome.current === homePath) return
    lastHome.current = homePath
    setCwd(null)
  }, [homePath, sessionsRoot, setCwd])

  return null
}

/** ChatProvider 要读 home 与当前会话，它们在 PiProvider 与 PiNav 里。 */
function ChatLayer({ children, apiBaseUrl }: { children: ReactNode; apiBaseUrl: string }) {
  const { homePath } = usePi()
  const { page, cwd, toChat } = usePiNav()
  // 惰性分叉要判断会话是否被别的进程占用：实体在 SessionsProvider 的集合流里，
  // 这里已经在其内层，查出来传给 chat；chat 模块不直接读 sessions 的控制器。
  const { listing } = useSessionsController()
  const rowOf = useMemo(
    () => (id: string) => (listing ? (listing.sessions.find((row) => row.id === id) ?? null) : null),
    [listing],
  )
  return (
    <ChatProvider
      options={{
        managerApiBaseUrl: apiBaseUrl,
        home: homePath,
        // 只有对话页才有当前会话：轨迹页只读，不装配运行时。
        sessionId: page.kind === 'chat' ? page.id : null,
        cwd,
        // createChat 的响应就带 sessionId，页面原地填上它，不换页。
        onChatCreated: (chat) => toChat(chat.sessionId),
        rowOf,
        hasLoadedTrajectory: (id) => getCachedTrajectory(id)?.done === true,
      }}
    >
      {children}
    </ChatProvider>
  )
}

/**
 * 会话列表的 Provider。删除会话后页面正指着它就回空对话页，
 * 所以这层要读 PiNav 与 PiContext：放在 PiNavProvider 之内。
 * 释放运行时是 runtime 域的动作，由这里把 chat 的接口接给 sessions 域。
 */
function SessionsLayer({
  apiBaseUrl,
  storageKey,
  children,
}: {
  apiBaseUrl: string
  storageKey: string
  children: ReactNode
}) {
  const { sessionsRoot } = usePi()
  const { page, toDraft, toTrajectory } = usePiNav()
  const chatApi = useMemo(() => createApiClient(apiBaseUrl), [apiBaseUrl])
  return (
    <SessionsProvider
      options={{
        apiBaseUrl,
        storageKey: `${storageKey}.sessions`,
        // 根目录锁死为当前 home 的 sessions/：home 一变这里就跟着变。
        initialRoot: sessionsRoot,
        onDeleted: (sessionId) => {
          if (page.kind !== 'config' && page.id === sessionId) toDraft()
        },
        // 对话页释放运行时后回到这条会话的轨迹页：页面还指着它，但已没有输入框可发。
        onEvict: async (sessionId) => {
          await chatApi.closeChat(sessionId)
          if (page.kind === 'chat' && page.id === sessionId) toTrajectory(sessionId)
        },
      }}
    >
      {children}
    </SessionsProvider>
  )
}

export function createPiModule(options: PiModuleOptions = {}): WorkspaceModule {
  const apiBaseUrl = options.apiBaseUrl ?? ''
  const storageKey = options.storageKey ?? 'ursi.pi'
  // host 在工厂里固定引用：组合根每次渲染传新对象也不会让读它的组件重渲染。
  const host: PiHost = options.host ?? {}

  const Provider = ({ children }: { children: ReactNode }) => (
    <PiProvider apiBaseUrl={apiBaseUrl} onApiBase={configureApiBase}>
      <PiNavProvider>
        <PiHostContext.Provider value={host}>
          <ManagerProvider storageKey={`${storageKey}.config`}>
            <SessionsLayer apiBaseUrl={apiBaseUrl} storageKey={storageKey}>
              <FollowHome />
              <ChatLayer apiBaseUrl={apiBaseUrl}>{children}</ChatLayer>
            </SessionsLayer>
          </ManagerProvider>
        </PiHostContext.Provider>
      </PiNavProvider>
    </PiProvider>
  )

  return {
    id: 'pi',
    title: 'Pi',
    version,
    Provider,
    Sidebar: PiSidebar,
    Workspace: PiWorkspace,
    context: {
      // 一个模块只能声明一种 kind，而这里多种实体并存；状态栏改用组件。
      Status: PiStatus,
    },
    keepMounted: true,
    minSidebarSize: 340,
    collapsedSidebarSize: 32,
  }
}
