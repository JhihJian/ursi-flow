import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { build } from '@ursi/location'
import { formatPhaseSummary, formatTokenCount } from '@ursi/session-contract'
import { usePiHost } from '../../host'
import { usePi } from '../../pi-store'
import { usePiNav } from '../../pi-nav'
import { useSessionsController } from '../sessions/sessions-context'
import type { SessionRow } from '../sessions/api'
import { createApiClient, type ChatOptions } from '../config/api/client'
import {
  TerminalView,
  type TerminalSize,
  type TerminalViewHandle,
} from '@ursi/terminal'
import '@ursi/terminal/style.css'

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
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const hasFsSelection = Boolean(host.subscribeSelectedLocation || host.getSelectedLocation)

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

  const terminalHandlesRef = useRef<Map<string, TerminalViewHandle>>(new Map())

  const handleTerminalReady = useCallback(
    (sessionId: string, handle: TerminalViewHandle | null) => {
      if (handle) terminalHandlesRef.current.set(sessionId, handle)
      else terminalHandlesRef.current.delete(sessionId)
    },
    [],
  )

  const connectTab = useCallback(
    (tab: PiTerminalTab, size: TerminalSize) => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const prefix = apiBaseUrl.replace(/\/+$/, '')
      const params = new URLSearchParams({
        cols: String(size.cols),
        rows: String(size.rows),
      })
      if (tab.isNew) params.set('new', '1')
      if (tab.homePath) params.set('home', tab.homePath)
      if (tab.cwd) params.set('cwd', tab.cwd)
      if (tab.model) params.set('model', tab.model)
      if (tab.thinkingLevel) params.set('thinkingLevel', tab.thinkingLevel)
      if (tab.initialPrompt) params.set('prompt', tab.initialPrompt)
      return new WebSocket(
        `${proto}//${window.location.host}${prefix}/api/sessions/${encodeURIComponent(tab.sessionId)}/terminal?${params.toString()}`,
      )
    },
    [apiBaseUrl],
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
        if (!hasFsSelection && !cwd && opts.defaultCwd) setCwd(opts.defaultCwd)
        setSelectedModel((prev) => prev || opts.defaultModel || '')
        setSelectedThinking((prev) => prev || opts.defaultThinkingLevel || '')
      })
      .catch(() => {
        // ignore
      })
    return () => {
      cancelled = true
    }
  }, [homePath, apiBaseUrl, cwd, setCwd, hasFsSelection])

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
          cwd: activeSession?.cwd || cwd || (!hasFsSelection ? options?.defaultCwd : '') || '',
          status: 'connecting',
        },
      ]
    })
  }, [activeSessionId, activeSession, homePath, cwd, options?.defaultCwd, hasFsSelection])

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

  const effectiveCwd =
    activeSession?.cwd || activeTab?.cwd || cwd || (!hasFsSelection ? options?.defaultCwd : '') || ''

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
      const handle = terminalHandlesRef.current.get(activeSessionId)
      handle?.sendInput(cmdText)
      handle?.focus()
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
            <div
              className="pi-tui-cwd-pill"
              title={hasFsSelection ? '工作目录来自右侧文件栏当前选中目录' : '当前工作目录'}
            >
              <span className="pi-tui-cwd-label">CWD</span>
              <span className="pi-tui-cwd-path">
                {effectiveCwd || (hasFsSelection ? '请在文件栏选择本机目录' : '未选择目录')}
              </span>
            </div>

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
          <TerminalView
            key={tab.sessionId}
            className="pi-tui-pane"
            active={tab.sessionId === activeSessionId && !isExternalReadOnly}
            light={terminalLight}
            connect={(size) => connectTab(tab, size)}
            onReady={(handle) => handleTerminalReady(tab.sessionId, handle)}
            onState={(state) => updateTabStatus(tab.sessionId, state)}
          />
        ))}
      </div>
    </div>
  )
}
