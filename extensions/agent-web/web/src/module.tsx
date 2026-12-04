import { useCallback, useEffect } from 'react'
import type {
  ModuleSidebarProps,
  TerminalHostBindings,
  WorkspaceAction,
  WorkspaceModule,
} from '@ursi/workspace-shell'
import { SidebarFrame, useOptionalShell, useWorkspace } from '@ursi/workspace-shell'
import { version } from '../package.json'
import { AgentCardBoard } from './components/AgentCardBoard'
import { AgentProvider, useAgentStore } from './store'
import { formatTokenCount, phaseBadgeLabel, type AgentSessionCardModel } from './types'

export type {
  AgentCarrier,
  AgentSessionCardModel,
  AgentSessionPhase,
  AgentSessionTokens,
  AgentType,
} from './types'
export { formatDuration, formatIoTps, formatTokenCount, phaseBadgeLabel } from './types'
export { toPiSessionCard } from './pi-source'
export { toAgySessionCard } from './agy-source'

/** 本模块对外发布的全局选中类型。 */
export const AGENT_SESSION_KIND = 'agent.session'

/**
 * 宿主由组合根注入的跨模块能力。
 * 模块之间不互相 import，组合根把 pi-web / agy-web / fs-web / tmux-web 的具名 commands 接进来。
 */
export interface AgentDispatchRequest {
  target?: 'agy' | 'pi'
  instruct: string
  cwd?: string
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  mode?: 'auto' | 'accept-edits' | 'plan'
  agent?: string
  jsonSchema?: Record<string, unknown> | string
  timeoutMs?: number
  wait?: boolean
}

export interface AgentDispatchResponse {
  target: 'agy' | 'pi'
  sessionId: string
  answer: string | null
  structured?: unknown | null
}

export interface AgentCommands {
  /** 统一 Assignment & Executor 派发契约：向指定 Agent（agy / pi）派发无头执行任务 */
  dispatch: (req: AgentDispatchRequest) => Promise<AgentDispatchResponse>
  /** 打开指定 Agent 的交互会话 */
  openSession: (target: { agentType: 'agy' | 'pi'; sessionId: string; cwd?: string }) => void
}

export interface AgentModuleHost {
  /** 在 pi-web 中打开指定会话 */
  openPiSession?: (target: { sessionId: string; cwd?: string }) => void
  /** 在 agy-web 中打开指定 Antigravity TUI 会话 */
  openAgySession?: (target: { sessionId: string; cwd?: string }) => void
  /** 经 agy-web 执行无头 prompt 任务 */
  promptAgy?: (options: {
    instruct: string
    cwd?: string
    model?: string
    effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    mode?: 'auto' | 'accept-edits' | 'plan'
    agent?: string
    jsonSchema?: Record<string, unknown> | string
    timeoutMs?: number
    wait?: boolean
  }) => Promise<{
    sessionId: string
    answer: string | null
    structured?: unknown | null
  }>
  /** 经 pi-web 执行无头 prompt 任务 */
  promptPi?: (options: {
    instruct: string
    cwd?: string
    subagent?: string
    model?: string
    thinkingLevel?: string
  }) => Promise<{
    sessionId: string
    answer: string | null
  }>
  /** 在 fs-web 右侧文件管理器中定位目录 */
  openInFiles?: (target: { uri: string; source?: string; label?: string }) => Promise<void>
  /** 在 tmux-web 中打开该目录终端 */
  openTerminal?: TerminalHostBindings['openTerminal']
}

export interface AgentModuleOptions {
  /** pi-web 的接口前缀（工作台中默认 `/api/pi`） */
  piApiBaseUrl?: string
  /** agy-web 的接口前缀（工作台中默认 `/api/agy`） */
  agyApiBaseUrl?: string
  /** 预留注入其它 Agent 的会话卡片 */
  extraCards?: AgentSessionCardModel[]
  /** 跨模块联动能力 */
  host?: AgentModuleHost
}

/**
 * 侧边栏：按需求当前展开态暂时留空，仅在折叠窄条与外壳框上保留基础统计。
 */
function AgentSidebar({ collapsed, collapse, expand }: ModuleSidebarProps) {
  const { cards } = useAgentStore()
  const outputCount = cards.filter((c) => c.phase.category === 'output').length

  return (
    <div className="agent-module agent-sidebar">
      <SidebarFrame
        title="Agents"
        collapsed={collapsed}
        collapse={collapse}
        expand={expand}
        items={[
          { label: '活跃', value: String(cards.length) },
          { label: '输出', value: String(outputCount) },
        ]}
      >
        <div className="agent-sidebar-empty" aria-label="Agents 侧边栏（留空）" />
      </SidebarFrame>
    </div>
  )
}

function AgentStatus() {
  const { cards } = useAgentStore()
  const outputCount = cards.filter((c) => c.phase.category === 'output').length
  const waitCount = cards.length - outputCount
  const totalTokens = cards.reduce((acc, item) => acc + item.tokens.total, 0)
  return (
    <span>
      活跃 {cards.length} · 输出 {outputCount} · 等待 {waitCount} · Token {formatTokenCount(totalTokens)}
    </span>
  )
}

/** 模块级最新卡片映射：供外壳右侧控制面板的 actions 按 selection.id 查找目标会话。 */
const activeCardsById = new Map<string, AgentSessionCardModel>()

function AgentWorkspace({ host }: { host: AgentModuleHost }) {
  const { cards } = useAgentStore()
  const { selection, select } = useWorkspace()
  const shell = useOptionalShell()
  const selectedId = selection?.kind === AGENT_SESSION_KIND ? selection.id : null

  useEffect(() => {
    activeCardsById.clear()
    for (const card of cards) {
      activeCardsById.set(card.cardId, card)
    }
  }, [cards])

  // 当选中的会话已结束并从列表消失时，自动清除属于本模块的全局选中
  useEffect(() => {
    if (!selectedId) return
    if (!cards.some((item) => item.cardId === selectedId)) {
      select(null)
    }
  }, [cards, selectedId, select])

  const handleSelect = useCallback(
    (card: AgentSessionCardModel | null) => {
      if (!card) {
        select(null)
        return
      }
      const badge = phaseBadgeLabel(card.phase)
      select({
        kind: AGENT_SESSION_KIND,
        id: card.cardId,
        label: `[${card.agentType.toUpperCase()}] ${card.title} (${badge.substateLabel})`,
      })
    },
    [select],
  )

  const handleOpenSession = useCallback(
    (card: AgentSessionCardModel) => {
      if (card.agentType === 'pi' && host.openPiSession) {
        host.openPiSession({ sessionId: card.sessionId, cwd: card.cwd || undefined })
        if (shell?.enabled('pi')) shell.reveal('pi')
      } else if (card.agentType === 'agy' && host.openAgySession) {
        host.openAgySession({ sessionId: card.sessionId, cwd: card.cwd || undefined })
        if (shell?.enabled('agy')) shell.reveal('agy')
      }
    },
    [host, shell],
  )

  const handleOpenDirectory = useCallback(
    (card: AgentSessionCardModel) => {
      if (!host.openInFiles || !card.cwd) return
      void host.openInFiles({
        uri: card.locationUri,
        source: 'Agents',
        label: card.projectName,
      })
    },
    [host],
  )

  return (
    <div className="agent-module agent-workspace">
      <AgentCardBoard
        selectedId={selectedId}
        onSelect={handleSelect}
        onOpenSession={
          host.openPiSession || host.openAgySession ? handleOpenSession : undefined
        }
        onOpenDirectory={host.openInFiles ? handleOpenDirectory : undefined}
      />
    </div>
  )
}

export function createAgentModule(
  options: AgentModuleOptions = {},
): WorkspaceModule & { commands: AgentCommands } {
  const piApiBaseUrl = options.piApiBaseUrl ?? '/api/pi'
  const agyApiBaseUrl = options.agyApiBaseUrl ?? '/api/agy'
  const host: AgentModuleHost = options.host ?? {}

  const commands: AgentCommands = {
    dispatch: async (req) => {
      const target = req.target ?? 'agy'
      if (target === 'pi') {
        if (!host.promptPi) {
          throw new Error('当前环境未注入 Pi 执行器能力 (host.promptPi)')
        }
        const res = await host.promptPi({
          instruct: req.instruct,
          cwd: req.cwd,
          subagent: req.agent,
          model: req.model,
        })
        return {
          target: 'pi',
          sessionId: res.sessionId,
          answer: res.answer,
          structured: null,
        }
      }
      if (!host.promptAgy) {
        throw new Error('当前环境未注入 Antigravity 执行器能力 (host.promptAgy)')
      }
      const res = await host.promptAgy({
        instruct: req.instruct,
        cwd: req.cwd,
        model: req.model,
        effort: req.effort,
        mode: req.mode,
        agent: req.agent,
        jsonSchema: req.jsonSchema,
        timeoutMs: req.timeoutMs,
        wait: req.wait,
      })
      return {
        target: 'agy',
        sessionId: res.sessionId,
        answer: res.answer,
        structured: res.structured ?? null,
      }
    },
    openSession: ({ agentType, sessionId, cwd }) => {
      if (agentType === 'pi' && host.openPiSession) {
        host.openPiSession({ sessionId, cwd })
      } else if (agentType === 'agy' && host.openAgySession) {
        host.openAgySession({ sessionId, cwd })
      }
    },
  }

  const actions: WorkspaceAction[] = [
    {
      id: 'agent.open-session',
      label: '打开 Agent 会话',
      appliesTo: (sel) => sel?.kind === AGENT_SESSION_KIND,
      disabledReason: (sel, shell) => {
        const card = sel ? activeCardsById.get(sel.id) : null
        const agentType = card?.agentType ?? (sel?.id.startsWith('agy:') ? 'agy' : 'pi')
        if (agentType === 'agy') {
          if (!host.openAgySession) return '未注入 Agy 会话打开能力'
          if (!shell.enabled('agy')) return 'Agy 模块未在当前 profile 中启用'
          return null
        }
        if (agentType === 'pi') {
          if (!host.openPiSession) return '未注入 Pi 会话打开能力'
          if (!shell.enabled('pi')) return 'Pi 模块未在当前 profile 中启用'
          return null
        }
        return `暂不支持打开 ${agentType} 会话`
      },
      run: async (sel, shell) => {
        if (!sel) return
        const card = activeCardsById.get(sel.id)
        const agentType = card?.agentType ?? (sel.id.startsWith('agy:') ? 'agy' : 'pi')
        if (agentType === 'agy' && host.openAgySession) {
          const sessionId = card?.sessionId ?? sel.id.replace(/^agy:/, '')
          host.openAgySession({ sessionId, cwd: card?.cwd || undefined })
          shell.reveal('agy')
          return
        }
        if (agentType === 'pi' && host.openPiSession) {
          const sessionId = card?.sessionId ?? sel.id.replace(/^pi:/, '')
          host.openPiSession({ sessionId, cwd: card?.cwd || undefined })
          shell.reveal('pi')
        }
      },
    },
    {
      id: 'agent.open-files',
      label: '在文件栏定位项目目录',
      appliesTo: (sel) => sel?.kind === AGENT_SESSION_KIND,
      disabledReason: (sel) => {
        if (!host.openInFiles) return '未注入文件模块定位能力'
        const card = sel ? activeCardsById.get(sel.id) : null
        if (!card?.cwd) return '该会话没有记录项目目录'
        return null
      },
      run: async (sel) => {
        if (!sel || !host.openInFiles) return
        const card = activeCardsById.get(sel.id)
        if (!card?.cwd) return
        await host.openInFiles({
          uri: card.locationUri,
          source: 'Agents',
          label: card.projectName,
        })
      },
    },
    {
      id: 'agent.open-terminal',
      label: '在此目录打开终端',
      appliesTo: (sel) => sel?.kind === AGENT_SESSION_KIND,
      disabledReason: (sel, shell) => {
        if (!host.openTerminal) return '未注入终端能力'
        if (!shell.enabled('tmux-web')) return '终端模块未在当前 profile 中启用'
        const card = sel ? activeCardsById.get(sel.id) : null
        if (!card?.cwd) return '该会话没有记录项目目录'
        return null
      },
      run: async (sel, shell) => {
        if (!sel || !host.openTerminal) return
        const card = activeCardsById.get(sel.id)
        if (!card?.cwd) return
        await host.openTerminal({ device: 'local', cwd: card.cwd })
        shell.reveal('tmux-web')
      },
    },
  ]

  return {
    id: 'agent-web',
    title: 'Agents',
    version,
    Provider: ({ children }) => (
      <AgentProvider
        piApiBaseUrl={piApiBaseUrl}
        agyApiBaseUrl={agyApiBaseUrl}
        extraCards={options.extraCards}
      >
        {children}
      </AgentProvider>
    ),
    Sidebar: AgentSidebar,
    Workspace: () => <AgentWorkspace host={host} />,
    context: {
      kind: AGENT_SESSION_KIND,
      summary: (selection) => selection.label ?? selection.id,
      Status: AgentStatus,
    },
    actions,
    keepMounted: true,
    collapsedSidebarSize: 32,
    commands,
  }
}
