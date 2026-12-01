import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import type { EntityProvider, ItemAction, ObjectAction } from '@ursi/entity'
import type { WorkspaceModule } from '@ursi/workspace-shell'
import { PiProvider, usePi } from './pi-context'
import { PiNavProvider, usePiNav } from './pi-nav'
import { configureApiBase, createApiClient } from './views/config/api/client'
import { PiSidebar } from './pi-sidebar'
import { PiWorkspace } from './pi-workspace'
import { PiStatus } from './pi-status'
import { ManagerProvider } from './views/config/module'
import { PiHostContext, resolveLocalCwdFromUri, usePiHost, type PiHost } from './host'
import { SessionsProvider } from './views/sessions/sessions-context'
import { version } from '../package.json'

/**
 * Pi Web：一个模块、一个侧栏、两种页面（TUI 对话、配置）。
 *
 * home 在 PiProvider，页面与目录在 PiNav；sessions 与 TUI 工作区读它们，不各存一份。
 */

export interface PiModuleOptions {
  /** 接口前缀；合并后的服务同源，默认空前缀。 */
  apiBaseUrl?: string
  /** localStorage 键前缀。 */
  storageKey?: string
  /** 宿主能力：目录浏览、设备清单与文件栏打开由组合根注入，模块自己不实现浏览。 */
  host?: PiHost
}

export interface PiPromptOptions {
  instruct: string
  cwd?: string
  home?: string
  subagent?: string
  model?: string
  thinkingLevel?: string
}

export interface PiCommands {
  /** 在 Pi TUI 工作区打开指定会话（若传入 cwd 则同步工作目录）。 */
  openSession: (target: { sessionId: string; cwd?: string }) => void
  /** 通过 POST /api/session-tasks 发起一次无头 Pi Agent 任务 */
  prompt: (options: PiPromptOptions) => Promise<{
    sessionId: string
    answer: string | null
  }>
  /** 契约化获取结果型动作：发起无头问答并留存 item 快照 */
  entityPrompt: ItemAction<PiPromptOptions, { sessionId: string; answer: string }>
  /** 契约化派发工作型动作：创建新的 Pi 会话 object */
  spawn: ObjectAction<
    { cwd?: string; home?: string; title?: string; model?: string; initialPrompt?: string },
    { sessionId: string }
  >
}

/**
 * 订阅 fs-web 的当前选中目录，统一作为新对话/新会话的工作目录。
 */
function FollowFsLocation() {
  const host = usePiHost()
  const { setCwd } = usePiNav()
  const getSelected = host.getSelectedLocation
  const subscribe = host.subscribeSelectedLocation

  useEffect(() => {
    if (!subscribe && !getSelected) return
    const sync = (uri: string | null) => {
      setCwd(resolveLocalCwdFromUri(uri).cwd)
    }
    if (getSelected) sync(getSelected())
    if (!subscribe) return
    return subscribe(sync)
  }, [getSelected, subscribe, setCwd])

  return null
}

/**
 * home 一变：当前目录清空（别的 home 下的目录对这里没有意义），页面回到空对话页。
 */
function FollowHome() {
  const host = usePiHost()
  const { homePath, sessionsRoot } = usePi()
  const { page, setCwd, toDraft } = usePiNav()
  const lastHome = useRef(homePath)

  useEffect(() => {
    if (!sessionsRoot || lastHome.current === homePath) return
    lastHome.current = homePath
    if (!host.subscribeSelectedLocation && !host.getSelectedLocation) {
      setCwd(null)
    }
    if (page.kind === 'chat' && page.id !== null) toDraft()
  }, [homePath, sessionsRoot, setCwd, page, toDraft, host])

  return null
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
): WorkspaceModule & { commands: PiCommands; entityProvider: EntityProvider } {
  const apiBaseUrl = options.apiBaseUrl ?? ''
  const storageKey = options.storageKey ?? 'ursi.pi'
  const host: PiHost = options.host ?? {}
  const prefix = apiBaseUrl.replace(/\/+$/, '')

  async function entityFetch<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${prefix}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data?.error?.message ?? `Pi 请求失败 (${res.status})`)
    return data as T
  }

  let pendingOpen: { sessionId: string; cwd?: string } | null = null
  let navBridge: { toChat: (id: string) => void; setCwd: (cwd: string | null) => void } | null = null
  let activeHomePath = ''

  function CommandBridge() {
    const { homePath } = usePi()
    const { toChat, setCwd } = usePiNav()
    useEffect(() => {
      activeHomePath = homePath
    }, [homePath])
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
    prompt: async (promptOpts) => {
      const prefix = apiBaseUrl.replace(/\/+$/, '')
      let home = promptOpts.home || activeHomePath
      if (!home) {
        const homesRes = await fetch(`${prefix}/api/homes`)
        const homesJson = (await homesRes.json().catch(() => null)) as {
          homes?: Array<{ id: string; path: string }>
        } | null
        home = homesJson?.homes?.[0]?.path ?? '~/.pi/agent'
      }
      const resolvedCwd = promptOpts.cwd || resolveLocalCwdFromUri(host.getSelectedLocation?.()).cwd || undefined
      const res = await fetch(`${prefix}/api/session-tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          home,
          instruct: promptOpts.instruct,
          cwd: resolvedCwd,
          subagent: promptOpts.subagent,
          model: promptOpts.model,
          thinkingLevel: promptOpts.thinkingLevel,
        }),
      })
      const payload = (await res.json().catch(() => ({}))) as {
        task?: { sessionId?: string; answer?: string | null }
        error?: { message?: string }
      }
      if (!res.ok) {
        throw new Error(payload?.error?.message ?? `Pi 任务启动失败 (${res.status})`)
      }
      return {
        sessionId: payload.task?.sessionId ?? '',
        answer: payload.task?.answer ?? null,
      }
    },
    entityPrompt: (input) =>
      entityFetch('/api/entity/prompt', {
        method: 'POST',
        body: JSON.stringify({
          ...input,
          cwd: input.cwd || resolveLocalCwdFromUri(host.getSelectedLocation?.()).cwd || undefined,
          home: input.home || activeHomePath || undefined,
        }),
      }),
    spawn: (input) =>
      entityFetch('/api/entity/spawn', {
        method: 'POST',
        body: JSON.stringify({
          ...input,
          cwd: input.cwd || resolveLocalCwdFromUri(host.getSelectedLocation?.()).cwd || undefined,
          home: input.home || activeHomePath || undefined,
        }),
      }),
  }

  const entityProvider: EntityProvider = {
    meta: () => entityFetch('/api/entity/meta'),
    listObjects: (filter) => {
      const qs = new URLSearchParams()
      if (filter?.status) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status]
        for (const s of statuses) qs.append('status', s)
      }
      if (filter?.locationUri) qs.set('locationUri', filter.locationUri)
      if (filter?.query) qs.set('query', filter.query)
      if (filter?.limit !== undefined) qs.set('limit', String(filter.limit))
      const q = qs.toString()
      return entityFetch(`/api/entity/objects${q ? `?${q}` : ''}`)
    },
    resolve: (uris) =>
      entityFetch('/api/entity/resolve', { method: 'POST', body: JSON.stringify({ uris }) }),
  }

  const Provider = ({ children }: { children: ReactNode }) => (
    <PiProvider apiBaseUrl={apiBaseUrl} onApiBase={configureApiBase}>
      <PiNavProvider>
        <CommandBridge />
        <PiHostContext.Provider value={host}>
          <ManagerProvider storageKey={`${storageKey}.config`}>
            <SessionsLayer apiBaseUrl={apiBaseUrl} storageKey={storageKey}>
              <FollowHome />
              <FollowFsLocation />
              {children}
            </SessionsLayer>
          </ManagerProvider>
        </PiHostContext.Provider>
      </PiNavProvider>
    </PiProvider>
  )

  return {
    commands,
    entityProvider,
    id: 'pi',
    title: 'Pi',
    version,
    Provider,
    Sidebar: PiSidebar,
    Workspace: () => <PiWorkspace apiBaseUrl={apiBaseUrl} storageKey={storageKey} />,
    context: {
      Status: PiStatus,
    },
    keepMounted: true,
    minSidebarSize: 340,
    collapsedSidebarSize: 32,
  }
}
