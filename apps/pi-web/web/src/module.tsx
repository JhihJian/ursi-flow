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
import { version } from '../package.json'

/**
 * Pi Web：一个模块、一个侧栏、两种页面（对话、配置）。
 *
 * home 在 PiProvider，页面与目录在 PiNav；chat 与 sessions 的控制器读它们，不各存一份。
 */

export interface PiModuleOptions {
  /** 接口前缀；合并后的服务同源，默认空前缀。 */
  apiBaseUrl?: string
  /** localStorage 键前缀。 */
  storageKey?: string
  /** 宿主能力：目录浏览与设备清单由组合根注入，模块自己不实现浏览。 */
  host?: PiHost
}

export interface PiCommands {
  /** 在 Pi 对话页打开指定会话（若传入 cwd 则同步工作目录）。 */
  openSession: (target: { sessionId: string; cwd?: string }) => void
}

/**
 * home 一变：当前目录清空（别的 home 下的目录对这里没有意义），页面回到空对话页。
 */
function FollowHome() {
  const { homePath, sessionsRoot } = usePi()
  const { page, setCwd, toDraft } = usePiNav()
  const lastHome = useRef(homePath)

  useEffect(() => {
    if (!sessionsRoot || lastHome.current === homePath) return
    lastHome.current = homePath
    setCwd(null)
    if (page.kind === 'chat' && page.id !== null) toDraft()
  }, [homePath, sessionsRoot, setCwd, page, toDraft])

  return null
}

/** ChatProvider 要读 home 与当前会话，它们在 PiProvider 与 PiNav 里。 */
function ChatLayer({ children, apiBaseUrl }: { children: ReactNode; apiBaseUrl: string }) {
  const { homePath } = usePi()
  const { page, cwd, toChat } = usePiNav()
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
        sessionId: page.kind === 'chat' ? page.id : null,
        cwd,
        onChatCreated: (chat) => toChat(chat.sessionId),
        rowOf,
      }}
    >
      {children}
    </ChatProvider>
  )
}

/**
 * 活跃会话列表的 Provider。删除或释放当前会话后回到空对话页。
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
  const { page, toDraft } = usePiNav()
  const chatApi = useMemo(() => createApiClient(apiBaseUrl), [apiBaseUrl])
  return (
    <SessionsProvider
      options={{
        apiBaseUrl,
        storageKey: `${storageKey}.sessions`,
        initialRoot: sessionsRoot,
        onDeleted: (sessionId) => {
          if (page.kind === 'chat' && page.id === sessionId) toDraft()
        },
        onEvict: async (sessionId) => {
          await chatApi.closeChat(sessionId)
          if (page.kind === 'chat' && page.id === sessionId) toDraft()
        },
      }}
    >
      {children}
    </SessionsProvider>
  )
}

export function createPiModule(
  options: PiModuleOptions = {},
): WorkspaceModule & { commands: PiCommands } {
  const apiBaseUrl = options.apiBaseUrl ?? ''
  const storageKey = options.storageKey ?? 'ursi.pi'
  const host: PiHost = options.host ?? {}

  let pendingOpen: { sessionId: string; cwd?: string } | null = null
  let navBridge: { toChat: (id: string) => void; setCwd: (cwd: string | null) => void } | null = null

  function CommandBridge() {
    const { toChat, setCwd } = usePiNav()
    useEffect(() => {
      navBridge = { toChat, setCwd }
      if (pendingOpen) {
        const target = pendingOpen
        pendingOpen = null
        if (target.cwd) setCwd(target.cwd)
        toChat(target.sessionId)
      }
      return () => {
        navBridge = null
      }
    }, [toChat, setCwd])
    return null
  }

  const commands: PiCommands = {
    openSession: ({ sessionId, cwd }) => {
      if (navBridge) {
        if (cwd) navBridge.setCwd(cwd)
        navBridge.toChat(sessionId)
      } else {
        pendingOpen = { sessionId, cwd }
      }
    },
  }

  const Provider = ({ children }: { children: ReactNode }) => (
    <PiProvider apiBaseUrl={apiBaseUrl} onApiBase={configureApiBase}>
      <PiNavProvider>
        <CommandBridge />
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
    commands,
    id: 'pi',
    title: 'Pi',
    version,
    Provider,
    Sidebar: PiSidebar,
    Workspace: PiWorkspace,
    context: {
      Status: PiStatus,
    },
    keepMounted: true,
    minSidebarSize: 340,
    collapsedSidebarSize: 32,
  }
}
