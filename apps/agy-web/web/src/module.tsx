import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { copyText } from '@ursi/clipboard'
import { build, parse } from '@ursi/location'
import type { EntityProvider, ItemAction, ObjectAction } from '@ursi/entity'
import { ContextMenu, SidebarGroup, SidebarRow, type MenuState } from '@ursi/sidebar'
import type { ModuleSidebarProps, WorkspaceAction, WorkspaceModule } from '@ursi/workspace-shell'
import { SidebarFrame, useWorkspace } from '@ursi/workspace-shell'
import { version } from '../package.json'
import {
  AgyProvider,
  createAgyController,
  resolveAgyCwdFromUri,
  useAgyStore,
} from './store'
import {
  agyTerminalBackground,
  openAgyTerminalBridge,
  type AgyTerminalBridge,
  type AgyTerminalRenderer,
} from './terminal-bridge'
import {
  formatPhaseSummary,
  formatTokenCount,
  formatUsageDetail,
  formatUsageSummary,
  type AgyEffortLevel,
  type AgyModeId,
  type AgyModeOption,
  type AgyModelOption,
  type AgyPromptOptions,
  type AgySession,
  type AgySessionTaskResult,
  type AgyTerminalTab,
  type AgyUsage,
} from './types'

export type {
  AgyPromptOptions,
  AgySession,
  AgySessionPhase,
  AgySessionTaskResult,
  AgyUsage,
} from './types'
export { formatPhaseSummary, formatTokenCount } from './types'

/** 本模块发布的全局选中类型。 */
export const AGY_SESSION_KIND = 'agy.session'

export interface AgyModuleHost {
  /** 在右侧常驻 fs-web 文件管理器中打开项目目录或 brain/<id> 产物目录 */
  openInFiles?: (target: {
    uri: string
    source?: string
    label?: string
    filePath?: string
  }) => Promise<void>
  /** 读取 fs-web 当前选中的目录位置 URI */
  getSelectedLocation?: () => string | null
  /** 订阅 fs-web 选中目录位置 URI 的变化 */
  subscribeSelectedLocation?: (listener: (uri: string | null) => void) => () => void
}

export interface AgyCommands {
  /** 打开或跳转到指定的 Antigravity 会话 TUI 标签 */
  openSession: (target: { sessionId: string; cwd?: string }) => void
  /** 通过无头模式 (`agy --print`) 发起一次 Agent 任务 */
  prompt: (options: AgyPromptOptions) => Promise<{
    sessionId: string
    answer: string | null
    structured: unknown | null
    task: AgySessionTaskResult
  }>
  /** 契约化获取结果型动作：发起无头问答并留存 item 快照 */
  entityPrompt: ItemAction<
    AgyPromptOptions,
    { sessionId: string; answer: string }
  >
  /** 契约化派发工作型动作：创建新的 Agy 会话 object */
  spawn: ObjectAction<
    { cwd?: string; title?: string; model?: string; initialPrompt?: string },
    { sessionId: string }
  >
}

export interface AgyModuleOptions {
  apiBaseUrl?: string
  storageKey?: string
  host?: AgyModuleHost
}

/** 模块级会话映射，供右侧控制面板的 actions 按 selection.id 读取。 */
const sessionsById = new Map<string, AgySession>()

/** 统一通过宿主注入的 fs-web 打开本机路径或位置 URI。 */
function openDirInFiles(
  host: AgyModuleHost,
  pathOrUri: string,
  source: string,
  label: string,
): Promise<void> | undefined {
  if (!host.openInFiles || !pathOrUri) return undefined
  const uri = pathOrUri.includes('://') ? pathOrUri : build('file', pathOrUri).uri
  return host.openInFiles({ uri, source, label })
}

/** 格式化当前会话上下文水位与累计 Token 明细，用于顶栏上下文胶囊悬停提示。 */
export function formatContextDetail(tokens: AgySession['telemetry']['tokens']): string {
  const ctx = tokens.contextTokens !== null ? `${formatTokenCount(tokens.contextTokens)} tok` : '未知'
  return [
    `当前上下文：${ctx}`,
    `累计：输入 ${formatTokenCount(tokens.input)} · 缓存 ${formatTokenCount(tokens.cacheRead)} · 输出 ${formatTokenCount(tokens.output)}`,
  ].join('\n')
}

/** 解析会话所属设备：远程 `ssh://<device>/...` 返回设备名，本机返回 `本机`。 */
export function resolveSessionDevice(session: Pick<AgySession, 'locationUri' | 'cwd'>): string {
  const raw = session.locationUri || session.cwd || ''
  if (raw) {
    try {
      const loc = parse(raw)
      if (loc.scheme === 'ssh' && loc.device) return loc.device
    } catch {
      // 非标准 URI 时回退为本机
    }
  }
  return '本机'
}

/** 侧边栏会话过滤：默认隐藏外部会话（originated !== 'web'），并支持按设备、标题、目录等搜索。 */
export function filterSidebarSessions(
  sessions: readonly AgySession[],
  query: string,
  showExternal: boolean,
): AgySession[] {
  const visible = showExternal ? sessions : sessions.filter((s) => s.originated === 'web')
  const q = query.trim().toLowerCase()
  if (!q) return [...visible]
  return visible.filter((s) => {
    const hay = [
      s.id,
      s.title ?? '',
      s.firstMessage ?? '',
      s.latestMessage ?? '',
      s.cwd,
      s.projectName,
      s.model?.modelId ?? '',
      resolveSessionDevice(s),
    ]
      .join(' ')
      .toLowerCase()
    return hay.includes(q)
  })
}

/** 按位置（设备 + 目录）分组侧边栏会话。 */
export function groupSidebarSessions(sessions: readonly AgySession[]) {
  const groups = new Map<
    string,
    { key: string; cwd: string; projectName: string; device: string; items: AgySession[] }
  >()
  for (const s of sessions) {
    const key = s.locationUri || s.cwd || '/'
    const cwd = s.cwd || '/'
    const existing = groups.get(key)
    if (existing) {
      existing.items.push(s)
    } else {
      groups.set(key, {
        key,
        cwd,
        projectName: s.projectName || cwd.split('/').filter(Boolean).pop() || cwd,
        device: resolveSessionDevice(s),
        items: [s],
      })
    }
  }
  return [...groups.values()]
}

// ---------------------------------------------------------------------------
// 侧边栏组件：按项目目录分组展示活跃与近期会话 + 底部「+ 新建 TUI 会话」
// ---------------------------------------------------------------------------

export function AgySidebar({
  collapsed,
  collapse,
  expand,
  host,
}: ModuleSidebarProps & { host: AgyModuleHost }) {
  const {
    sessions,
    activeSessions,
    activeSessionId,
    openSessionTab,
    createNewSessionTab,
    closeSessionTab,
    setSelectedCwd,
    reloadSessions,
  } = useAgyStore()
  const { select } = useWorkspace()
  const containerRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [showExternal, setShowExternal] = useState(false)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>({})

  const externalCount = useMemo(
    () => sessions.filter((s) => s.originated !== 'web').length,
    [sessions],
  )

  const visibleActiveCount = useMemo(
    () => activeSessions.filter((s) => showExternal || s.originated === 'web').length,
    [activeSessions, showExternal],
  )

  const filtered = useMemo(
    () => filterSidebarSessions(sessions, query, showExternal),
    [sessions, query, showExternal],
  )

  const grouped = useMemo(() => groupSidebarSessions(filtered), [filtered])

  const handleSelectSession = useCallback(
    (s: AgySession) => {
      openSessionTab({
        sessionId: s.id,
        cwd: s.cwd,
        title: s.title ?? s.firstMessage ?? `Agy #${s.id.slice(0, 8)}`,
        isNew: false,
      })
      select({
        kind: AGY_SESSION_KIND,
        id: s.id,
        label: `${s.title ?? s.id.slice(0, 8)} (${formatPhaseSummary(s.telemetry.phase)})`,
      })
    },
    [openSessionTab, select],
  )

  const handleGroupContextMenu = useCallback(
    (e: React.MouseEvent, group: { cwd: string; projectName: string }) => {
      e.preventDefault()
      const container = containerRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      const items: MenuState['items'] = [
        {
          label: '在此目录新建 TUI 会话',
          onSelect: () => {
            setSelectedCwd(group.cwd)
            void createNewSessionTab({ cwd: group.cwd })
          },
        },
        {
          label: '设为当前工作目录',
          onSelect: () => {
            setSelectedCwd(group.cwd)
          },
        },
        {
          label: '复制目录路径',
          onSelect: () => {
            void copyText(group.cwd)
          },
        },
        {
          label: '在文件栏打开项目目录',
          disabled: !host.openInFiles || !group.cwd,
          onSelect: () => {
            void openDirInFiles(host, group.cwd, 'Agy', group.projectName)
          },
        },
      ]
      setMenu({
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
        items,
      })
    },
    [createNewSessionTab, host, setSelectedCwd],
  )

  const handleContextMenu = useCallback(
    (e: React.MouseEvent, s: AgySession) => {
      e.preventDefault()
      const container = containerRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      const isManagedWeb = s.originated === 'web'
      const items: MenuState['items'] = [
        {
          label: isManagedWeb ? '打开 TUI 会话' : '查看外部会话实时状态',
          onSelect: () => handleSelectSession(s),
        },
        {
          label: '在此目录新建 TUI 会话',
          onSelect: () => {
            if (s.cwd) setSelectedCwd(s.cwd)
            void createNewSessionTab({ cwd: s.cwd })
          },
        },
        {
          label: '复制会话 ID',
          onSelect: () => {
            void copyText(s.id)
          },
        },
        {
          label: '在文件栏打开项目目录',
          disabled: !host.openInFiles || !s.cwd,
          onSelect: () => {
            void openDirInFiles(host, s.locationUri || s.cwd, 'Agy', s.projectName)
          },
        },
        {
          label: '在文件栏查看 Brain 产物',
          disabled: !host.openInFiles || !s.disk?.brainDir,
          onSelect: () => {
            if (s.disk?.brainDir) {
              void openDirInFiles(host, s.disk.brainDir, 'Agy Brain', `brain/${s.id.slice(0, 8)}`)
            }
          },
        },
        ...(isManagedWeb
          ? [
              {
                label: '关闭会话并移除',
                onSelect: () => {
                  void closeSessionTab(s.id, true)
                },
              },
            ]
          : []),
      ]
      setMenu({
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
        items,
      })
    },
    [closeSessionTab, createNewSessionTab, handleSelectSession, host, setSelectedCwd],
  )

  return (
    <div className="agy-module agy-sidebar" ref={containerRef}>
      <SidebarFrame
        title="Antigravity"
        collapsed={collapsed}
        collapse={collapse}
        expand={expand}
        items={[
          { label: '活跃', value: String(visibleActiveCount) },
        ]}
      >
        <div className="agy-sidebar-inner">
          <div className="agy-sidebar-search-bar">
            <input
              type="search"
              className="agy-sidebar-search"
              placeholder="搜索活跃会话标题、项目或 ID…"
              aria-label="搜索 Antigravity 会话"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="button"
              className={`agy-icon-btn agy-ext-toggle ${showExternal ? 'is-active' : ''}`}
              aria-pressed={showExternal}
              title={showExternal ? '隐藏外部终端会话' : `显示外部终端会话（${externalCount}）`}
              onClick={() => setShowExternal((prev) => !prev)}
            >
              外部{externalCount > 0 ? ` ${externalCount}` : ''}
            </button>
            <button
              type="button"
              className="agy-icon-btn"
              title="刷新活跃会话清单"
              onClick={() => void reloadSessions()}
            >
              ↻
            </button>
          </div>

          <div className="agy-sidebar-list">
            {grouped.length === 0 ? (
              <div className="agy-sidebar-empty">
                {!showExternal && externalCount > 0 && !query.trim()
                  ? `暂无 Web 会话（已隐藏 ${externalCount} 个外部会话）`
                  : '暂无活跃会话，点击下方按钮启动新 TUI'}
              </div>
            ) : (
              grouped.map((group) => {
                const isOpen = !closedGroups[group.key]
                return (
                  <SidebarGroup
                    key={group.key}
                    label={group.projectName}
                    title={`${group.device} · ${group.cwd}`}
                    trailing={
                      <span className="agy-group-trailing">
                        <span className="agy-group-device">{group.device}</span>
                        <span>{group.items.length}</span>
                      </span>
                    }
                    open={isOpen}
                    onToggle={() => {
                      setClosedGroups((prev) => ({ ...prev, [group.key]: !prev[group.key] }))
                      setSelectedCwd(group.cwd)
                    }}
                    onContextMenu={(e) => handleGroupContextMenu(e, group)}
                  >
                    {group.items.map((s) => {
                      const isLive = s.runtimes.length > 0 || s.state === 'running'
                      const isOutput = s.telemetry.phase.category === 'output'
                      const isSelected = activeSessionId === s.id
                      const isManagedWeb = s.originated === 'web'
                      const device = resolveSessionDevice(s)
                      const detail = isLive
                        ? formatPhaseSummary(s.telemetry.phase)
                        : `${s.telemetry.completedTurns} 轮 · ${formatTokenCount(s.telemetry.tokens.total)}`
                      return (
                        <SidebarRow
                          key={s.id}
                          active={isSelected}
                          className={[
                            'agy-session-row',
                            isSelected ? 'is-selected' : '',
                            isLive ? 'is-live' : '',
                            isOutput ? 'is-output' : '',
                            !isManagedWeb ? 'is-external' : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          label={s.title || s.firstMessage || `会话 #${s.id.slice(0, 8)}`}
                          meta={`${device} · ${detail}`}
                          trailing={
                            isManagedWeb ? (
                              <button
                                type="button"
                                className="agy-row-close-btn"
                                title="关闭受管会话并停止对应 tmux 窗口"
                                aria-label="关闭会话"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void closeSessionTab(s.id, true)
                                }}
                              >
                                ×
                              </button>
                            ) : (
                              <span
                                className="agy-row-ext-badge"
                                title="外部终端运行中（只读观察，在原终端退出后自动移除）"
                              >
                                外部
                              </span>
                            )
                          }
                          onClick={() => handleSelectSession(s)}
                          onContextMenu={(e) => handleContextMenu(e, s)}
                        />
                      )
                    })}
                  </SidebarGroup>
                )
              })
            )}
          </div>

          <div className="agy-sidebar-footer">
            <button
              type="button"
              className="agy-primary-btn"
              onClick={() => void createNewSessionTab()}
            >
              + 新建 TUI 会话
            </button>
          </div>
        </div>
      </SidebarFrame>
      <ContextMenu state={menu} onClose={() => setMenu(null)} container={containerRef.current} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// 单个 TUI 终端面板（常驻挂载，visibility 切换保持 PTY 尺寸与状态）
// ---------------------------------------------------------------------------

function AgyTerminalPane({
  tab,
  active,
  apiBaseUrl,
  light,
  onBridgeReady,
  onStatusChange,
}: {
  tab: AgyTerminalTab
  active: boolean
  apiBaseUrl: string
  light: boolean
  onBridgeReady: (sessionId: string, bridge: AgyTerminalBridge | null) => void
  onStatusChange: (sessionId: string, status: AgyTerminalTab['status']) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const bridgeRef = useRef<AgyTerminalBridge | null>(null)
  const [banner, setBanner] = useState<string | null>(null)
  const [renderer, setRenderer] = useState<AgyTerminalRenderer | null>(null)

  useEffect(() => {
    const hostEl = hostRef.current
    if (!hostEl) return

    const buildWsUrl = (cols: number, rows: number) => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const prefix = apiBaseUrl.replace(/\/+$/, '')
      const params = new URLSearchParams({
        cols: String(cols),
        rows: String(rows),
      })
      if (tab.isNew) params.set('new', '1')
      if (tab.cwd) params.set('cwd', tab.cwd)
      if (tab.model) params.set('model', tab.model)
      if (tab.mode) params.set('mode', tab.mode)
      if (tab.effort) params.set('effort', tab.effort)
      if (tab.initialPrompt) params.set('prompt', tab.initialPrompt)
      return `${proto}//${window.location.host}${prefix}/api/sessions/${encodeURIComponent(tab.sessionId)}/terminal?${params.toString()}`
    }

    let bridge: AgyTerminalBridge
    try {
      bridge = openAgyTerminalBridge({
        host: hostEl,
        wsUrl: buildWsUrl,
        light,
        onRendererChange: setRenderer,
        onState: (state, msg) => {
          onStatusChange(tab.sessionId, state)
          if (state === 'ended' || state === 'error') {
            setBanner(msg ?? (state === 'error' ? '终端连接异常' : '会话已结束'))
          } else {
            setBanner(null)
          }
        },
      })
    } catch (err) {
      onStatusChange(tab.sessionId, 'error')
      setBanner(err instanceof Error ? err.message : String(err))
      return
    }

    bridgeRef.current = bridge
    onBridgeReady(tab.sessionId, bridge)

    return () => {
      bridgeRef.current = null
      setRenderer(null)
      onBridgeReady(tab.sessionId, null)
      bridge.dispose()
    }
    // 仅在 tab.sessionId 变化时建立一次 WS
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.sessionId, apiBaseUrl])

  useEffect(() => {
    bridgeRef.current?.setTheme(light)
  }, [light])

  useEffect(() => {
    if (active) bridgeRef.current?.focus()
  }, [active])

  return (
    <div
      className={`agy-terminal-pane${light ? ' is-light' : ' is-dark'}`}
      style={{
        background: agyTerminalBackground(light),
        visibility: active ? 'visible' : 'hidden',
      }}
    >
      <div className="agy-terminal-host" ref={hostRef} />
      {renderer ? (
        <span
          className="agy-terminal-renderer"
          data-renderer={renderer}
          title={`当前终端渲染器: ${renderer === 'webgl' ? 'WebGL2' : 'DOM'}`}
        >
          {renderer === 'webgl' ? 'WebGL' : 'DOM'}
        </span>
      ) : null}
      {banner ? <div className="agy-terminal-banner">{banner}</div> : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 主工作区：顶部会话标签栏 + Agent 控制与遥测栏 + xterm.js TUI / 快速新建引导页
// ---------------------------------------------------------------------------

/** 额度尚未读到时的占位，只为拼出悬停文案。 */
function emptyUsage(): AgyUsage {
  return {
    status: 'unavailable',
    buckets: [],
    weekly: null,
    session: null,
    updatedAt: 0,
    error: '正在读取额度…',
    kind: null,
    retryAtMs: null,
  }
}

/** 取周窗口与 5 小时窗口里最紧的一档，驱动胶囊配色。 */
function usageLevel(usage: AgyUsage | null): 'idle' | 'ok' | 'warn' | 'critical' | 'off' {
  if (!usage) return 'idle'
  if (usage.status !== 'ok') return 'off'
  const worst = Math.max(usage.weekly?.usedPercent ?? 0, usage.session?.usedPercent ?? 0)
  if (worst >= 90) return 'critical'
  if (worst >= 70) return 'warn'
  return 'ok'
}

export function AgyWorkspace({ host }: { host: AgyModuleHost }) {
  const {
    apiBaseUrl,
    sessions,
    tabs,
    activeSessionId,
    selectedCwd,
    error,
    clearError,
    cliConfig,
    selectedModel,
    setSelectedModel,
    selectedMode,
    setSelectedMode,
    selectedEffort,
    setSelectedEffort,
    terminalLight,
    toggleTerminalLight,
    usage,
    refreshUsage,
    openSessionTab,
    createNewSessionTab,
    updateTabStatus,
    runPromptTask,
  } = useAgyStore()

  const [usageRefreshing, setUsageRefreshing] = useState(false)

  const handleRefreshUsage = useCallback(async () => {
    if (usageRefreshing) return
    setUsageRefreshing(true)
    try {
      await refreshUsage(true)
    } finally {
      setUsageRefreshing(false)
    }
  }, [refreshUsage, usageRefreshing])

  const bridgesRef = useRef<Map<string, AgyTerminalBridge>>(new Map())
  const [taskModalOpen, setTaskModalOpen] = useState(false)
  const hasFsSelection = Boolean(host.subscribeSelectedLocation || host.getSelectedLocation)

  useEffect(() => {
    if (!taskModalOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTaskModalOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [taskModalOpen])
  const [taskPrompt, setTaskPrompt] = useState('')
  const [taskRunning, setTaskRunning] = useState(false)
  const [taskResult, setTaskResult] = useState<string | null>(null)

  useEffect(() => {
    sessionsById.clear()
    for (const s of sessions) {
      sessionsById.set(s.id, s)
    }
  }, [sessions])

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  )

  const activeTab = useMemo(
    () => tabs.find((t) => t.sessionId === activeSessionId) ?? null,
    [tabs, activeSessionId],
  )

  const handleBridgeReady = useCallback(
    (sessionId: string, bridge: AgyTerminalBridge | null) => {
      if (bridge) bridgesRef.current.set(sessionId, bridge)
      else bridgesRef.current.delete(sessionId)
    },
    [],
  )

  const sendTuiCommand = useCallback(
    (cmdText: string) => {
      if (!activeSessionId) return
      const bridge = bridgesRef.current.get(activeSessionId)
      bridge?.sendInput(cmdText)
      bridge?.focus()
    },
    [activeSessionId],
  )

  const handleOpenBrainDir = useCallback(() => {
    if (!activeSession?.disk?.brainDir) return
    void openDirInFiles(
      host,
      activeSession.disk.brainDir,
      'Agy Brain',
      `brain/${activeSession.id.slice(0, 8)}`,
    )
  }, [activeSession, host])

  const handleOpenProjectDir = useCallback(() => {
    const cwd = activeSession?.cwd || activeTab?.cwd || selectedCwd
    if (!cwd) return
    void openDirInFiles(host, cwd, 'Agy', cwd.split('/').filter(Boolean).pop() || cwd)
  }, [activeSession, activeTab, host, selectedCwd])

  const modeOptions: AgyModeOption[] = useMemo(
    () => cliConfig?.modes ?? [{ id: '', label: '默认 (跟随配置)' }],
    [cliConfig?.modes],
  )

  const modelOptions: AgyModelOption[] = useMemo(
    () => cliConfig?.models ?? [],
    [cliConfig?.models],
  )

  const selectedModelObj = useMemo(
    () => modelOptions.find((m) => m.id === selectedModel) ?? null,
    [modelOptions, selectedModel],
  )

  const effortVariants = useMemo(() => {
    if (!selectedModelObj?.effortSuffix) return []
    const prefix = selectedModelObj.id.slice(
      0,
      selectedModelObj.id.length - selectedModelObj.effortSuffix.length,
    )
    return modelOptions.filter(
      (m) => m.effortSuffix !== null && m.id.startsWith(prefix) && m.id === `${prefix}${m.effortSuffix}`,
    )
  }, [modelOptions, selectedModelObj])

  const effortUnsupported = Boolean(selectedModelObj && !selectedModelObj.effortSuffix)

  const handleRunHeadlessPrompt = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!taskPrompt.trim() || taskRunning) return
    setTaskRunning(true)
    setTaskResult(null)
    try {
      const res = await runPromptTask({
        instruct: taskPrompt.trim(),
        cwd: selectedCwd,
        model: selectedModel || undefined,
        mode: selectedMode || undefined,
        effort: selectedEffort || undefined,
        wait: true,
      })
      setTaskResult(res.answer || `任务已完成 (sessionId: ${res.sessionId})`)
    } catch (err) {
      setTaskResult(`错误: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setTaskRunning(false)
    }
  }

  return (
    <div className="agy-module agy-workspace">
      {/* 1. 顶栏：Agent 语义控制栏（工作目录 + 实时遥测胶囊 + 快捷 TUI 命令） */}
      <header className="agy-header">
        <div className="agy-control-bar">
          <div className="agy-control-left">
            <div
              className="agy-cwd-pill"
              title={hasFsSelection ? '工作目录来自右侧文件栏当前选中目录' : '当前工作目录'}
            >
              <span className="agy-cwd-label">CWD</span>
              <span className="agy-cwd-path">
                {activeSession?.cwd ||
                  activeTab?.cwd ||
                  selectedCwd ||
                  (hasFsSelection ? '请在文件栏选择本机目录' : '未选择工作目录')}
              </span>
            </div>

            {host.openInFiles ? (
              <button
                type="button"
                className="agy-ghost-btn"
                title="在右侧文件栏打开当前项目目录"
                onClick={handleOpenProjectDir}
              >
                打开目录
              </button>
            ) : null}

            <select
              className="agy-select"
              aria-label="模型选择"
              title="选择默认模型（新建会话或执行 prompt() 时生效）"
              value={selectedModel}
              onChange={(e) => {
                setSelectedModel(e.target.value)
                setSelectedEffort('')
              }}
            >
              {modelOptions.length > 0 ? (
                <>
                  {!selectedModel ? <option value="">Model: 默认 (跟随配置)</option> : null}
                  {modelOptions.map((m) => (
                    <option key={m.id} value={m.id}>
                      Model: {m.label}
                    </option>
                  ))}
                </>
              ) : (
                <option value={selectedModel}>
                  Model: {selectedModel || cliConfig?.settings.model || '默认 (跟随配置)'}
                </option>
              )}
            </select>

            <select
              className="agy-select"
              aria-label="执行模式"
              title="选择默认执行模式（新建会话或执行 prompt() 时生效）"
              value={selectedMode}
              onChange={(e) => setSelectedMode(e.target.value as AgyModeId)}
            >
              {modeOptions.map((m) => (
                <option key={m.id || 'default'} value={m.id}>
                  Mode: {m.label}
                </option>
              ))}
            </select>

            <select
              className="agy-select"
              aria-label="思考力度"
              disabled={effortUnsupported}
              title={
                effortUnsupported
                  ? '当前模型不支持单独设置 --effort'
                  : effortVariants.length > 0
                    ? '切换当前模型家族的思考力度'
                    : '设置 --effort 参数'
              }
              value={
                effortUnsupported
                  ? ''
                  : effortVariants.length > 0
                    ? (selectedModelObj?.effortSuffix ?? '')
                    : selectedEffort
              }
              onChange={(e) => {
                const nextEffort = e.target.value as '' | AgyEffortLevel
                if (effortVariants.length > 0) {
                  const target = effortVariants.find((v) => v.effortSuffix === nextEffort)
                  if (target) setSelectedModel(target.id)
                  setSelectedEffort('')
                } else {
                  setSelectedEffort(nextEffort)
                }
              }}
            >
              {effortUnsupported ? (
                <option value="">Effort: 不适用</option>
              ) : effortVariants.length > 0 ? (
                effortVariants.map((v) => (
                  <option key={v.id} value={v.effortSuffix ?? ''}>
                    Effort: {v.effortSuffix}
                  </option>
                ))
              ) : (
                <>
                  <option value="">Effort: 默认</option>
                  <option value="low">Effort: low</option>
                  <option value="medium">Effort: medium</option>
                  <option value="high">Effort: high</option>
                  <option value="xhigh">Effort: xhigh</option>
                  <option value="max">Effort: max</option>
                </>
              )}
            </select>
          </div>

          <div className="agy-control-right">
            <button
              type="button"
              className="agy-usage-pill"
              data-level={usageLevel(usage)}
              data-status={usage?.status ?? 'idle'}
              title={`${formatUsageDetail(usage ?? emptyUsage())}\n\n点击立即刷新`}
              onClick={() => void handleRefreshUsage()}
            >
              <span className="agy-usage-label">额度</span>
              {usage?.status === 'ok' ? (
                <span>{formatUsageSummary(usage)}</span>
              ) : (
                <span className="agy-usage-reason">{usage?.error ?? '读取中…'}</span>
              )}
            </button>

            {activeSession ? (
              <div className="agy-context-pill">
                <button
                  type="button"
                  className="agy-context-btn"
                  disabled={!activeTab}
                  title={
                    activeTab
                      ? `${formatContextDetail(activeSession.telemetry.tokens)}\n\n点击向 TUI 发送 /context`
                      : formatContextDetail(activeSession.telemetry.tokens)
                  }
                  onClick={() => sendTuiCommand('/context\r')}
                >
                  <span className="agy-usage-label">CTX</span>
                  <span>
                    {activeSession.telemetry.tokens.contextTokens !== null
                      ? formatTokenCount(activeSession.telemetry.tokens.contextTokens)
                      : '–'}
                  </span>
                </button>
                {activeTab ? (
                  <button
                    type="button"
                    className="agy-context-compact-btn"
                    title="向 TUI 发送 /compact 压缩上下文"
                    onClick={() => sendTuiCommand('/compact\r')}
                  >
                    /compact
                  </button>
                ) : null}
              </div>
            ) : null}

            {activeSession ? (
              <div className="agy-telemetry-pill" data-category={activeSession.telemetry.phase.category}>
                <span>{formatPhaseSummary(activeSession.telemetry.phase)}</span>
                <span className="agy-sep">·</span>
                <span>{activeSession.telemetry.completedTurns} 轮</span>
                <span className="agy-sep">·</span>
                <span>{formatTokenCount(activeSession.telemetry.tokens.total)} tok</span>
              </div>
            ) : null}

            {activeTab ? (
              <div className="agy-tui-shortcuts" role="group" aria-label="TUI 快捷指令">
                <button
                  type="button"
                  className="agy-ghost-btn"
                  title="向 TUI 发送 Esc 中断当前输出"
                  onClick={() => sendTuiCommand('\x1b')}
                >
                  Esc
                </button>
              </div>
            ) : null}

            {host.openInFiles && activeSession?.disk?.brainDir ? (
              <button
                type="button"
                className="agy-ghost-btn"
                title="在右侧文件栏查看该会话生成的 Brain Artifacts 产物"
                onClick={handleOpenBrainDir}
              >
                Artifacts
              </button>
            ) : null}

            <button
              type="button"
              className="agy-ghost-btn"
              title="发起一次无头 prompt() Agent 任务"
              onClick={() => {
                setTaskModalOpen((v) => !v)
              }}
            >
              prompt() 任务
            </button>

            <button
              type="button"
              className="agy-ghost-btn"
              title="切换终端亮/暗主题"
              onClick={toggleTerminalLight}
            >
              {terminalLight ? '暗色' : '亮色'}
            </button>
          </div>
        </div>

        {/* 3. 可展开的无头 prompt() 任务面板 */}
        {taskModalOpen ? (
          <form className="agy-popover-panel agy-task-panel" onSubmit={handleRunHeadlessPrompt}>
            <div className="agy-task-head">
              <strong>发起无头 Agent 任务 (`agy --print`)</strong>
              <button
                type="button"
                className="agy-icon-btn"
                onClick={() => setTaskModalOpen(false)}
              >
                ×
              </button>
            </div>
            <div className="agy-task-row">
              <input
                type="text"
                className="agy-text-input"
                placeholder={`输入一次性任务指令（将在当前 CWD 下以 --print --mode ${selectedMode || 'auto'} 执行，并同步到 agent-web 卡片）…`}
                value={taskPrompt}
                onChange={(e) => setTaskPrompt(e.target.value)}
              />
              <button type="submit" className="agy-primary-btn" disabled={taskRunning}>
                {taskRunning ? '执行中…' : '执行 prompt()'}
              </button>
            </div>
            {taskResult ? <pre className="agy-task-output">{taskResult}</pre> : null}
          </form>
        ) : null}

        {error ? (
          <div className="agy-error-banner" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="agy-icon-btn"
              aria-label="关闭错误提示"
              onClick={clearError}
            >
              ×
            </button>
          </div>
        ) : null}
      </header>

      {/* 4. 主体区：外部终端只读观察视图 / 常驻堆叠的 xterm.js TUI 面板 / 引导空态 */}
      <div className="agy-stage">
        {activeSession && activeSession.originated !== 'web' && !activeTab ? (
          <div className="agy-empty-stage">
            <div className="agy-empty-card agy-external-card">
              <div className="agy-external-header">
                <span className="agy-external-badge">外部终端会话 · 只读观察</span>
                <code className="agy-external-id">{activeSession.id}</code>
              </div>
              <h3>{activeSession.title || activeSession.firstMessage || `会话 #${activeSession.id.slice(0, 8)}`}</h3>
              <p>
                该会话是在外部终端启动的活跃进程，受保护不可在网页端直接终止或抢占锁；当你在原终端退出{' '}
                <code>agy</code> 后，它会自动从左侧列表中移除。
              </p>

              <div className="agy-external-grid">
                <div className="agy-external-stat">
                  <span className="agy-external-label">当前阶段</span>
                  <strong>{formatPhaseSummary(activeSession.telemetry.phase)}</strong>
                </div>
                <div className="agy-external-stat">
                  <span className="agy-external-label">模型</span>
                  <strong>{activeSession.model?.modelId ?? 'default'}</strong>
                </div>
                <div className="agy-external-stat">
                  <span className="agy-external-label">对话轮数 / Token</span>
                  <strong>
                    {activeSession.telemetry.completedTurns} 轮 ·{' '}
                    {formatTokenCount(activeSession.telemetry.tokens.total)} tok
                  </strong>
                </div>
                <div className="agy-external-stat">
                  <span className="agy-external-label">宿主进程</span>
                  <strong>
                    PID {activeSession.runtimes[0]?.pid ?? '—'}
                    {activeSession.telemetry.tmuxPane ? ` (tmux ${activeSession.telemetry.tmuxPane})` : ''}
                  </strong>
                </div>
              </div>

              {activeSession.latestMessage ? (
                <div className="agy-external-msg">
                  <span className="agy-external-label">最新一轮指令</span>
                  <div className="agy-external-msg-body">{activeSession.latestMessage}</div>
                </div>
              ) : null}

              <div className="agy-external-actions">
                <button
                  type="button"
                  className="agy-primary-btn"
                  onClick={() => void createNewSessionTab({ cwd: activeSession.cwd })}
                >
                  在此目录 ({activeSession.projectName}) 新建 Web TUI 会话
                </button>
                {host.openInFiles && activeSession.disk?.brainDir ? (
                  <button
                    type="button"
                    className="agy-ghost-btn"
                    onClick={handleOpenBrainDir}
                  >
                    在文件栏查看 Brain 产物
                  </button>
                ) : null}
                {host.openInFiles ? (
                  <button
                    type="button"
                    className="agy-ghost-btn"
                    onClick={handleOpenProjectDir}
                  >
                    在文件栏打开项目目录
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {tabs.length === 0 && !(activeSession && activeSession.originated !== 'web') ? (
          <div className="agy-empty-stage">
            <div className="agy-empty-card">
              <h3>Antigravity CLI 工作台</h3>
              <p>
                直接复用原生 <code>agy</code> CLI TUI（完整支持 <code>/plan</code>、
                <code>/goal</code>、<code>/compact</code>、子 Agent 与工具权限审批），通过本机{' '}
                <code>tmux</code> 持久化会话，切换页面或刷新不中断运行。
              </p>
              <div className="agy-empty-actions">
                <button
                  type="button"
                  className="agy-primary-btn"
                  onClick={() => void createNewSessionTab()}
                >
                  {selectedCwd ? `在 ${selectedCwd} 启动新 TUI 会话` : '启动新 TUI 会话'}
                </button>
              </div>
              {sessions.length > 0 ? (
                <div className="agy-recent-list">
                  <h4>当前活跃会话（点击打开受管 TUI 或查看外部终端实时状态）</h4>
                  {sessions.slice(0, 6).map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className="agy-recent-item"
                      onClick={() =>
                        openSessionTab({
                          sessionId: s.id,
                          cwd: s.cwd,
                          title: s.title ?? s.firstMessage ?? `Agy #${s.id.slice(0, 8)}`,
                        })
                      }
                    >
                      <span className="agy-recent-title">
                        {s.title || s.firstMessage || `会话 #${s.id.slice(0, 8)}`}
                      </span>
                      <span className="agy-recent-meta">
                        {s.originated === 'web' ? 'Web TUI' : '外部终端'} · {s.projectName} ·{' '}
                        {formatPhaseSummary(s.telemetry.phase)} ·{' '}
                        {formatTokenCount(s.telemetry.tokens.total)} tok
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {tabs.map((tab) => (
          <AgyTerminalPane
            key={tab.sessionId}
            tab={tab}
            active={
              tab.sessionId === activeSessionId &&
              !(activeSession && activeSession.originated !== 'web' && !activeTab)
            }
            apiBaseUrl={apiBaseUrl}
            light={terminalLight}
            onBridgeReady={handleBridgeReady}
            onStatusChange={updateTabStatus}
          />
        ))}
      </div>
    </div>
  )
}

function AgyStatus() {
  const { activeSessions, sessions, activeSessionId } = useAgyStore()
  const current = sessions.find((s) => s.id === activeSessionId)
  return (
    <span>
      Agy 活跃 {activeSessions.length} / 共 {sessions.length}
      {current ? ` · 当前: ${current.title ?? current.id.slice(0, 8)}` : ''}
    </span>
  )
}

export function createAgyModule(
  options: AgyModuleOptions = {},
): WorkspaceModule & { commands: AgyCommands; entityProvider: EntityProvider } {
  const apiBaseUrl = options.apiBaseUrl ?? '/api/agy'
  const storageKey = options.storageKey ?? 'ursi.agy'
  const host: AgyModuleHost = options.host ?? {}
  const controller = createAgyController(apiBaseUrl, storageKey)
  const base = apiBaseUrl.replace(/\/+$/, '')

  async function entityFetch<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data?.error?.message ?? `Agy 请求失败 (${res.status})`)
    return data as T
  }

  const actions: WorkspaceAction[] = [
    {
      id: 'agy.open-files',
      label: '在文件栏打开项目目录',
      appliesTo: (sel) => sel?.kind === AGY_SESSION_KIND,
      disabledReason: (sel) => {
        if (!host.openInFiles) return '未注入文件模块能力'
        const s = sel ? sessionsById.get(sel.id) : null
        if (!s?.cwd) return '该会话没有关联目录'
        return null
      },
      run: async (sel) => {
        const s = sel ? sessionsById.get(sel.id) : null
        if (!s?.cwd) return
        await openDirInFiles(host, s.locationUri || s.cwd, 'Agy', s.projectName)
      },
    },
    {
      id: 'agy.open-brain',
      label: '在文件栏查看 Brain 产物',
      appliesTo: (sel) => sel?.kind === AGY_SESSION_KIND,
      disabledReason: (sel) => {
        if (!host.openInFiles) return '未注入文件模块能力'
        const s = sel ? sessionsById.get(sel.id) : null
        if (!s?.disk?.brainDir) return '该会话尚无落盘的 Brain 产物目录'
        return null
      },
      run: async (sel, shell) => {
        const s = sel ? sessionsById.get(sel.id) : null
        if (!s?.disk?.brainDir) return
        await openDirInFiles(host, s.disk.brainDir, 'Agy Brain', `brain/${s.id.slice(0, 8)}`)
        if (shell.enabled('fs-web')) shell.reveal('fs-web')
      },
    },
  ]

  return {
    id: 'agy',
    title: 'Agy',
    version,
    Provider: ({ children }) => (
      <AgyProvider controller={controller} fsSelection={host}>
        {children}
      </AgyProvider>
    ),
    Sidebar: (props) => <AgySidebar {...props} host={host} />,
    Workspace: () => <AgyWorkspace host={host} />,
    context: {
      kind: AGY_SESSION_KIND,
      summary: (selection) => selection.label ?? selection.id,
      Status: AgyStatus,
    },
    actions,
    keepMounted: true,
    collapsedSidebarSize: 32,
    minSidebarSize: 240,
    commands: {
      openSession: (target) => controller.openSession(target),
      prompt: (req) =>
        controller.prompt({
          ...req,
          cwd: req.cwd || resolveAgyCwdFromUri(host.getSelectedLocation?.()) || undefined,
        }),
      entityPrompt: (input) =>
        entityFetch('/api/entity/prompt', {
          method: 'POST',
          body: JSON.stringify({
            ...input,
            cwd: input.cwd || resolveAgyCwdFromUri(host.getSelectedLocation?.()) || undefined,
          }),
        }),
      spawn: (input) =>
        entityFetch('/api/entity/spawn', {
          method: 'POST',
          body: JSON.stringify({
            ...input,
            cwd: input.cwd || resolveAgyCwdFromUri(host.getSelectedLocation?.()) || undefined,
          }),
        }),
    },
    entityProvider: {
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
    },
  }
}
