import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DirCompleter, type DeviceOption } from '@ursi/directory-picker'
import { build, parse } from '@ursi/location'
import { usePiHost } from '../../host'
import { usePi } from '../../pi-context'
import { usePiNav } from '../../pi-nav'
import { useSessionsController } from '../sessions/sessions-context'
import type { SessionPhase, SessionRow } from '../sessions/api'
import { createApiClient, type ChatOptions } from '../config/api/client'
import {
  openPiTerminalBridge,
  piTerminalBackground,
  type PiTerminalBridge,
} from '../../terminal-bridge'

export interface PiTerminalTab {
  sessionId: string
  isNew: boolean
  homePath: string
  cwd: string
  model?: string
  thinkingLevel?: string
  initialPrompt?: string
  status: 'connecting' | 'live' | 'ended' | 'error'
}

function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`
  return String(Math.round(count))
}

function formatPhaseSummary(phase: SessionPhase): string {
  if (phase.category === 'output') {
    const tps = phase.metrics.outputTps !== null ? ` · ${phase.metrics.outputTps.toFixed(1)} t/s` : ''
    if (phase.substate === 'thinking') return `思考中${tps}`
    if (phase.substate === 'tool_calling') {
      return `调用 ${phase.toolName ?? 'tool'}${tps}`
    }
    return `输出中${tps}`
  }
  if (phase.substate === 'wait_tool') {
    return `执行 ${phase.toolName ?? 'tool'}`
  }
  if (phase.substate === 'wait_llm') return '等待模型'
  if (phase.interactionKind && phase.interactionKind !== 'idle') {
    return `等待确认 (${phase.interactionKind})`
  }
  return '空闲等待输入'
}

function PiTerminalPane({
  tab,
  active,
  apiBaseUrl,
  light,
  onBridgeReady,
  onStatusChange,
}: {
  tab: PiTerminalTab
  active: boolean
  apiBaseUrl: string
  light: boolean
  onBridgeReady: (sessionId: string, bridge: PiTerminalBridge | null) => void
  onStatusChange: (sessionId: string, status: PiTerminalTab['status']) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const bridgeRef = useRef<PiTerminalBridge | null>(null)
  const [banner, setBanner] = useState<string | null>(null)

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
      if (tab.homePath) params.set('home', tab.homePath)
      if (tab.cwd) params.set('cwd', tab.cwd)
      if (tab.model) params.set('model', tab.model)
      if (tab.thinkingLevel) params.set('thinkingLevel', tab.thinkingLevel)
      if (tab.initialPrompt) params.set('prompt', tab.initialPrompt)
      return `${proto}//${window.location.host}${prefix}/api/sessions/${encodeURIComponent(tab.sessionId)}/terminal?${params.toString()}`
    }

    let bridge: PiTerminalBridge
    try {
      bridge = openPiTerminalBridge({
        host: hostEl,
        wsUrl: buildWsUrl,
        light,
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
      className={`pi-tui-pane${light ? ' is-light' : ' is-dark'}`}
      style={{
        background: piTerminalBackground(light),
        visibility: active ? 'visible' : 'hidden',
      }}
    >
      <div className="pi-tui-host" ref={hostRef} />
      {banner ? <div className="pi-tui-banner">{banner}</div> : null}
    </div>
  )
}

export function PiTuiWorkspace({
  apiBaseUrl = '',
  storageKey = 'ursi.pi',
}: {
  apiBaseUrl?: string
  storageKey?: string
}) {
  const host = usePiHost()
  const { home, homePath } = usePi()
  const { page, cwd, setCwd, toChat, toDraft } = usePiNav()
  const { listing, evictSession } = useSessionsController()

  const activeSessionId = page.kind === 'chat' ? page.id : null
  const sessions = listing?.sessions ?? []
  const activeSession: SessionRow | null = useMemo(
    () => (activeSessionId ? sessions.find((s) => s.id === activeSessionId) ?? null : null),
    [sessions, activeSessionId],
  )

  const [tabs, setTabs] = useState<PiTerminalTab[]>([])
  const [options, setOptions] = useState<ChatOptions | null>(null)
  const [selectedModel, setSelectedModel] = useState<string>('')
  const [selectedThinking, setSelectedThinking] = useState<string>('')
  const [dirPickerOpen, setDirPickerOpen] = useState(false)
  const [devices, setDevices] = useState<DeviceOption[]>([])

  useEffect(() => {
    if (!dirPickerOpen || !host.devices) return
    let cancelled = false
    host
      .devices()
      .then((list) => {
        if (!cancelled) setDevices(list)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [dirPickerOpen, host.devices])
  const [dirError, setDirError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  const [terminalLight, setTerminalLight] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(`${storageKey}.terminal-light`)
      return saved === null ? true : saved === '1'
    } catch {
      return true
    }
  })

  const toggleTerminalLight = useCallback(() => {
    setTerminalLight((prev) => {
      const next = !prev
      try {
        localStorage.setItem(`${storageKey}.terminal-light`, next ? '1' : '0')
      } catch {
        // ignore
      }
      return next
    })
  }, [storageKey])

  const bridgesRef = useRef<Map<string, PiTerminalBridge>>(new Map())

  const handleBridgeReady = useCallback(
    (sessionId: string, bridge: PiTerminalBridge | null) => {
      if (bridge) bridgesRef.current.set(sessionId, bridge)
      else bridgesRef.current.delete(sessionId)
    },
    [],
  )

  // 拉取当前 home 的模型与默认目录
  useEffect(() => {
    if (!homePath) {
      setOptions(null)
      return
    }
    let cancelled = false
    const client = createApiClient(apiBaseUrl)
    void client
      .getChatOptions(homePath)
      .then((opts) => {
        if (cancelled) return
        setOptions(opts)
        if (!cwd && opts.defaultCwd) setCwd(opts.defaultCwd)
        setSelectedModel((prev) => prev || opts.defaultModel || '')
        setSelectedThinking((prev) => prev || opts.defaultThinkingLevel || '')
      })
      .catch(() => {
        // ignore
      })
    return () => {
      cancelled = true
    }
  }, [homePath, apiBaseUrl, cwd, setCwd])

  // 当从外部或侧栏选中一个 web 发起的会话时，确保打开对应 TUI 标签
  useEffect(() => {
    if (!activeSessionId || !homePath) return
    if (activeSession && activeSession.originated !== 'web') return
    setTabs((prev) => {
      if (prev.some((t) => t.sessionId === activeSessionId)) return prev
      return [
        ...prev,
        {
          sessionId: activeSessionId,
          isNew: false,
          homePath,
          cwd: activeSession?.cwd || cwd || options?.defaultCwd || '',
          status: 'connecting',
        },
      ]
    })
  }, [activeSessionId, activeSession, homePath, cwd, options?.defaultCwd])

  // 当服务端集合流中某个会话被移除时，自动关掉对应的 TUI 标签
  useEffect(() => {
    if (!listing) return
    const liveIds = new Set(listing.sessions.map((s) => s.id))
    setTabs((prev) => {
      const next = prev.filter((t) => liveIds.has(t.sessionId) || t.sessionId === activeSessionId)
      return next.length === prev.length ? prev : next
    })
  }, [listing, activeSessionId])

  const activeTab = useMemo(
    () => tabs.find((t) => t.sessionId === activeSessionId) ?? null,
    [tabs, activeSessionId],
  )

  const effectiveCwd = activeSession?.cwd || activeTab?.cwd || cwd || options?.defaultCwd || ''

  const updateTabStatus = useCallback(
    (sessionId: string, status: PiTerminalTab['status']) => {
      if (status === 'ended') {
        setTabs((prev) => prev.filter((t) => t.sessionId !== sessionId))
        if (activeSessionId === sessionId) toDraft()
        return
      }
      setTabs((prev) => prev.map((t) => (t.sessionId === sessionId ? { ...t, status } : t)))
    },
    [activeSessionId, toDraft],
  )

  const handleStartNewTui = useCallback(
    async (targetCwd?: string) => {
      if (!homePath || creating) return
      const runCwd = targetCwd || effectiveCwd
      if (!runCwd) {
        setCreateError('请先选择工作目录')
        return
      }
      setCreating(true)
      setCreateError(null)
      try {
        const client = createApiClient(apiBaseUrl)
        const chat = await client.createChat({
          home: homePath,
          cwd: runCwd,
          ...(selectedModel ? { model: selectedModel } : {}),
          ...(selectedThinking ? { thinkingLevel: selectedThinking } : {}),
        })
        setTabs((prev) => [
          ...prev.filter((t) => t.sessionId !== chat.sessionId),
          {
            sessionId: chat.sessionId,
            isNew: true,
            homePath,
            cwd: chat.cwd || runCwd,
            model: selectedModel || undefined,
            thinkingLevel: selectedThinking || undefined,
            status: 'connecting',
          },
        ])
        setCwd(chat.cwd || runCwd)
        toChat(chat.sessionId)
      } catch (err) {
        setCreateError(err instanceof Error ? err.message : String(err))
      } finally {
        setCreating(false)
      }
    },
    [homePath, creating, effectiveCwd, apiBaseUrl, selectedModel, selectedThinking, setCwd, toChat],
  )

  const handleCloseActiveSession = useCallback(async () => {
    if (!activeSessionId) return
    setTabs((prev) => prev.filter((t) => t.sessionId !== activeSessionId))
    await evictSession(activeSessionId)
    toDraft()
  }, [activeSessionId, evictSession, toDraft])

  const sendTuiCommand = useCallback(
    (cmdText: string) => {
      if (!activeSessionId) return
      const bridge = bridgesRef.current.get(activeSessionId)
      bridge?.sendInput(cmdText)
      bridge?.focus()
    },
    [activeSessionId],
  )

  const handleOpenProjectDir = useCallback(() => {
    if (!host.openInFiles || !effectiveCwd) return
    const uri = build('file', effectiveCwd).uri
    void host.openInFiles({
      uri,
      source: 'Pi',
      label: effectiveCwd.split('/').filter(Boolean).pop() || effectiveCwd,
    })
  }, [effectiveCwd, host])

  const isExternalReadOnly = Boolean(
    activeSession && activeSession.originated !== 'web' && !activeTab,
  )

  return (
    <div className="pi-tui-workspace">
      <header className="pi-tui-header">
        <div className="pi-tui-control-bar">
          <div className="pi-tui-control-left">
            <button
              type="button"
              className="pi-tui-cwd-pill"
              title="点击选择或切换本机项目目录"
              onClick={() => {
                setDirError(null)
                setDirPickerOpen((v) => !v)
              }}
            >
              <span className="pi-tui-cwd-label">CWD</span>
              <span className="pi-tui-cwd-path">{effectiveCwd || '未选择目录'}</span>
            </button>

            {host.openInFiles && effectiveCwd ? (
              <button
                type="button"
                className="pi-tui-ghost-btn"
                title="在右侧文件栏打开当前项目目录"
                onClick={handleOpenProjectDir}
              >
                打开目录
              </button>
            ) : null}

            <select
              className="pi-tui-select"
              aria-label="模型选择"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
            >
              <option value="">Model: {options?.defaultModel || '默认 (跟随配置)'}</option>
              {(options?.models ?? []).map((m) => (
                <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                  {m.provider}/{m.id}
                </option>
              ))}
            </select>

            <select
              className="pi-tui-select"
              aria-label="思考级别"
              value={selectedThinking}
              onChange={(e) => setSelectedThinking(e.target.value)}
            >
              <option value="">Thinking: {options?.defaultThinkingLevel || '默认'}</option>
              {['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((lvl) => (
                <option key={lvl} value={lvl}>
                  Thinking: {lvl}
                </option>
              ))}
            </select>
          </div>

          <div className="pi-tui-control-right">
            {activeSession ? (
              <div
                className="pi-tui-telemetry-pill"
                data-category={activeSession.telemetry.phase.category}
              >
                <span>{formatPhaseSummary(activeSession.telemetry.phase)}</span>
                <span className="pi-tui-sep">·</span>
                <span>{activeSession.telemetry.completedTurns} 轮</span>
                <span className="pi-tui-sep">·</span>
                <span>{formatTokenCount(activeSession.telemetry.tokens.total)} tok</span>
              </div>
            ) : null}

            {activeTab ? (
              <div className="pi-tui-shortcuts" role="group" aria-label="TUI 快捷指令">
                <button
                  type="button"
                  className="pi-tui-ghost-btn"
                  title="向 TUI 发送 /compact 压缩上下文"
                  onClick={() => sendTuiCommand('/compact\r')}
                >
                  /compact
                </button>
                <button
                  type="button"
                  className="pi-tui-ghost-btn"
                  title="向 TUI 发送 /model 切换模型"
                  onClick={() => sendTuiCommand('/model\r')}
                >
                  /model
                </button>
                <button
                  type="button"
                  className="pi-tui-ghost-btn"
                  title="向 TUI 发送 Esc 中断当前输出"
                  onClick={() => sendTuiCommand('\x1b')}
                >
                  Esc
                </button>
                <button
                  type="button"
                  className="pi-tui-ghost-btn"
                  title="关闭当前受管 TUI 会话"
                  onClick={() => void handleCloseActiveSession()}
                >
                  关闭会话
                </button>
              </div>
            ) : null}

            <button
              type="button"
              className="pi-tui-ghost-btn"
              title="切换终端亮/暗主题"
              onClick={toggleTerminalLight}
            >
              {terminalLight ? '暗色' : '亮色'}
            </button>
          </div>
        </div>

        {dirPickerOpen ? (
          <div className="pi-tui-popover-panel">
            {host.listDir ? (
              <DirCompleter
                initial={
                  effectiveCwd
                    ? effectiveCwd.startsWith('ssh://') || effectiveCwd.startsWith('file://')
                      ? effectiveCwd
                      : `file://${effectiveCwd}`
                    : 'file:///'
                }
                listDir={host.listDir}
                createDir={host.createDir}
                devices={devices}
                deviceCommandOf={
                  host.deviceCommandOf
                    ? (d) => {
                        const r = host.deviceCommandOf?.(d)
                        return typeof r === 'string' ? r : undefined
                      }
                    : undefined
                }
                submitLabel="设为当前工作目录"
                error={dirError}
                onPick={(uri: string) => {
                  try {
                    const loc = parse(uri)
                    setCwd(loc.scheme === 'ssh' ? loc.uri : loc.path)
                    setDirPickerOpen(false)
                    setDirError(null)
                  } catch (err) {
                    setDirError(err instanceof Error ? err.message : String(err))
                  }
                }}
                onCancel={() => setDirPickerOpen(false)}
              />
            ) : (
              <div className="pi-tui-inline-dir">
                <input
                  type="text"
                  className="pi-tui-text-input"
                  value={cwd ?? ''}
                  onChange={(e) => setCwd(e.target.value)}
                  placeholder="输入本机绝对路径，如 /data/dev/ursi-flow"
                />
                <button
                  type="button"
                  className="pi-tui-primary-btn"
                  onClick={() => setDirPickerOpen(false)}
                >
                  确定
                </button>
              </div>
            )}
          </div>
        ) : null}
      </header>

      <div className="pi-tui-stage">
        {isExternalReadOnly && activeSession ? (
          <div className="pi-tui-empty-stage">
            <div className="pi-tui-empty-card pi-tui-external-card">
              <div className="pi-tui-external-header">
                <span className="pi-tui-external-badge">外部终端会话 · 只读观察</span>
                <code className="pi-tui-external-id">{activeSession.id}</code>
              </div>
              <h3>
                {activeSession.name ||
                  activeSession.firstMessage ||
                  `会话 #${activeSession.id.slice(0, 8)}`}
              </h3>
              <p>
                该会话是在外部终端启动的活跃进程，受保护不可在网页端直接终止或抢占锁；当你在原终端退出{' '}
                <code>pi</code> 后，它会自动从左侧列表中移除。
              </p>

              <div className="pi-tui-external-grid">
                <div className="pi-tui-external-stat">
                  <span className="pi-tui-external-label">当前阶段</span>
                  <strong>{formatPhaseSummary(activeSession.telemetry.phase)}</strong>
                </div>
                <div className="pi-tui-external-stat">
                  <span className="pi-tui-external-label">模型</span>
                  <strong>{activeSession.model ?? 'default'}</strong>
                </div>
                <div className="pi-tui-external-stat">
                  <span className="pi-tui-external-label">对话轮数 / Token</span>
                  <strong>
                    {activeSession.telemetry.completedTurns} 轮 ·{' '}
                    {formatTokenCount(activeSession.telemetry.tokens.total)} tok
                  </strong>
                </div>
                <div className="pi-tui-external-stat">
                  <span className="pi-tui-external-label">宿主进程</span>
                  <strong>
                    PID {activeSession.runtimes[0]?.pid ?? '—'}
                    {activeSession.telemetry.tmuxPane
                      ? ` (tmux ${activeSession.telemetry.tmuxPane})`
                      : ''}
                  </strong>
                </div>
              </div>

              {activeSession.latestMessage ? (
                <div className="pi-tui-external-msg">
                  <span className="pi-tui-external-label">最新一轮指令</span>
                  <div className="pi-tui-external-msg-body">{activeSession.latestMessage}</div>
                </div>
              ) : null}

              <div className="pi-tui-external-actions">
                <button
                  type="button"
                  className="pi-tui-primary-btn"
                  disabled={creating}
                  onClick={() => void handleStartNewTui(activeSession.cwd)}
                >
                  在此目录 ({activeSession.projectName}) 新建 Web TUI 会话
                </button>
                {host.openInFiles && activeSession.cwd ? (
                  <button
                    type="button"
                    className="pi-tui-ghost-btn"
                    onClick={handleOpenProjectDir}
                  >
                    在文件栏打开项目目录
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {!activeSessionId && !isExternalReadOnly ? (
          <div className="pi-tui-empty-stage">
            <div className="pi-tui-empty-card">
              <h3>Pi CLI 工作台 · {home?.name ?? '未选择 home'}</h3>
              <p>
                直接复用原生 <code>pi</code> CLI TUI（完整支持斜杠命令、模型切换、扩展与工具交互），通过本机{' '}
                <code>tmux</code> 持久化会话，切换页面或刷新不中断运行。
              </p>
              {createError ? <p className="pi-tui-error">{createError}</p> : null}
              <div className="pi-tui-empty-actions">
                <button
                  type="button"
                  className="pi-tui-primary-btn"
                  disabled={!homePath || !effectiveCwd || creating}
                  onClick={() => void handleStartNewTui()}
                >
                  {creating
                    ? '启动中…'
                    : effectiveCwd
                      ? `在 ${effectiveCwd} 启动新 TUI 会话`
                      : '请先选择工作目录'}
                </button>
              </div>

              {sessions.length > 0 ? (
                <div className="pi-tui-recent-list">
                  <h4>当前活跃会话（点击打开受管 TUI 或查看外部终端实时状态）</h4>
                  {sessions.slice(0, 6).map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className="pi-tui-recent-item"
                      onClick={() => {
                        if (s.cwd) setCwd(s.cwd)
                        toChat(s.id)
                      }}
                    >
                      <span className="pi-tui-recent-title">
                        {s.name || s.firstMessage || `会话 #${s.id.slice(0, 8)}`}
                      </span>
                      <span className="pi-tui-recent-meta">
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
          <PiTerminalPane
            key={tab.sessionId}
            tab={tab}
            active={tab.sessionId === activeSessionId && !isExternalReadOnly}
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
