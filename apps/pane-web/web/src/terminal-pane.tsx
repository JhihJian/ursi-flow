import {
  TerminalView,
  type ParsedPathLink,
  type TerminalBridgeState,
  type TerminalSize,
  type TerminalViewHandle,
} from '@ursi/terminal'
import '@ursi/terminal/style.css'
import { useLayoutMode, useVisualViewport } from '@ursi/workspace-shell'
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { deviceLabelOf, deviceToneStyle, pathLabelOf, type PaneModuleHost } from './sidebar.tsx'
import { usePaneStore } from './store.tsx'

const STATE_LABEL: Record<TerminalBridgeState, string> = {
  connecting: '连接中',
  live: '已连接',
  ended: '已断开',
  error: '连接失败',
}

interface PaneTabItem {
  id: string
  configId: string
  cwd: string
  isNew?: boolean
  options?: Record<string, string>
  title: string
}

function encodeCtrlChar(char: string): string {
  const code = char.toUpperCase().charCodeAt(0)
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64)
  return char
}

function MobileTerminalDock({
  onSend,
  disabled,
}: {
  onSend: (data: string) => void
  disabled?: boolean
}) {
  const [draft, setDraft] = useState('')
  const [ctrlOn, setCtrlOn] = useState(false)
  const [altOn, setAltOn] = useState(false)
  const composingRef = useRef(false)

  const sendWithModifiers = useCallback(
    (raw: string) => {
      let payload = raw
      if (ctrlOn && payload.length === 1) {
        payload = encodeCtrlChar(payload)
      }
      if (altOn) {
        payload = `\x1b${payload}`
      }
      onSend(payload)
      if (ctrlOn) setCtrlOn(false)
      if (altOn) setAltOn(false)
    },
    [altOn, ctrlOn, onSend],
  )

  const submitDraft = useCallback(() => {
    if (!draft) {
      onSend('\r')
      return
    }
    const text = draft
    if (text.length === 1 && (ctrlOn || altOn)) {
      sendWithModifiers(text)
    } else {
      onSend(`${text}\r`)
    }
    setDraft('')
  }, [altOn, ctrlOn, draft, onSend, sendWithModifiers])

  return (
    <div className="pane-mobile-dock" aria-label="移动端终端输入栏">
      <div className="pane-mobile-keys" role="toolbar" aria-label="终端快捷键">
        <button
          type="button"
          className={ctrlOn ? 'pane-key-btn is-armed' : 'pane-key-btn'}
          disabled={disabled}
          onClick={() => setCtrlOn((v) => !v)}
        >
          Ctrl
        </button>
        <button
          type="button"
          className={altOn ? 'pane-key-btn is-armed' : 'pane-key-btn'}
          disabled={disabled}
          onClick={() => setAltOn((v) => !v)}
        >
          Alt
        </button>
        <button type="button" className="pane-key-btn" disabled={disabled} onClick={() => onSend('\x1b')}>
          Esc
        </button>
        <button type="button" className="pane-key-btn" disabled={disabled} onClick={() => onSend('\t')}>
          Tab
        </button>
        <button type="button" className="pane-key-btn" disabled={disabled} onClick={() => onSend('\x1b[Z')}>
          ⇧Tab
        </button>
        <button type="button" className="pane-key-btn" disabled={disabled} onClick={() => onSend('\x03')}>
          ^C
        </button>
        <button type="button" className="pane-key-btn" disabled={disabled} onClick={() => onSend('\x1b[D')}>
          ←
        </button>
        <button type="button" className="pane-key-btn" disabled={disabled} onClick={() => onSend('\x1b[B')}>
          ↓
        </button>
        <button type="button" className="pane-key-btn" disabled={disabled} onClick={() => onSend('\x1b[A')}>
          ↑
        </button>
        <button type="button" className="pane-key-btn" disabled={disabled} onClick={() => onSend('\x1b[C')}>
          →
        </button>
        <button type="button" className="pane-key-btn" disabled={disabled} onClick={() => onSend('\r')}>
          ↵
        </button>
      </div>
      <div className="pane-mobile-compose">
        <textarea
          rows={1}
          value={draft}
          disabled={disabled}
          placeholder="输入中文或命令，发送执行…"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !composingRef.current) {
              e.preventDefault()
              submitDraft()
            }
          }}
        />
        <button
          type="button"
          className="pane-compose-send"
          disabled={disabled}
          onClick={submitDraft}
        >
          发送
        </button>
      </div>
    </div>
  )
}

function SinglePaneTerminal({
  tab,
  active,
  light,
  compact,
  resizeMode,
  onHandle,
  onState,
  openInFiles,
}: {
  tab: PaneTabItem
  active: boolean
  light: boolean
  compact: boolean
  resizeMode: 'auto' | 'mirror' | 'claim'
  onHandle: (id: string, handle: TerminalViewHandle | null) => void
  onState: (id: string, state: TerminalBridgeState, message?: string) => void
  openInFiles?: PaneModuleHost['openInFiles']
}) {
  const { api } = usePaneStore()
  const initialRef = useRef({ tab, resizeMode })

  const connect = useCallback(
    (size: TerminalSize) => {
      const init = initialRef.current.tab
      const mode = initialRef.current.resizeMode
      return new WebSocket(
        api.terminalWsUrl(init.id, {
          configId: init.configId,
          cwd: init.cwd,
          cols: size.cols,
          rows: size.rows,
          isNew: init.isNew,
          resizeMode: mode,
          options: init.options,
        }),
      )
    },
    [api, tab.id],
  )

  const handleState = useCallback(
    (state: TerminalBridgeState, message?: string) => onState(tab.id, state, message),
    [onState, tab.id],
  )

  const handleReady = useCallback(
    (handle: TerminalViewHandle | null) => onHandle(tab.id, handle),
    [onHandle, tab.id],
  )

  const handleContextMenu = useCallback((event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
  }, [])

  const handleOpenPath = useMemo(() => {
    if (!openInFiles) return undefined
    return (link: ParsedPathLink) => {
      void openInFiles({
        uri: initialRef.current.tab.cwd,
        filePath: link.path,
        source: 'pane-web',
      })
    }
  }, [openInFiles])

  return (
    <div
      className="pane-terminal-slot"
      style={{
        visibility: active ? 'inherit' : 'hidden',
        pointerEvents: active ? undefined : 'none',
        zIndex: active ? 1 : 0,
      }}
    >
      <TerminalView
        active={active}
        light={light}
        fontSize={compact ? 12 : 13}
        resizeEnabled={resizeMode !== 'mirror'}
        autoCopySelection={!compact}
        preferWebgl={compact ? false : undefined}
        connect={connect}
        onReady={handleReady}
        onState={handleState}
        onOpenPath={handleOpenPath}
        onContextMenu={handleContextMenu}
      />
    </div>
  )
}

export function PaneWorkspace({ host }: { host?: PaneModuleHost } = {}) {
  const layoutMode = useLayoutMode()
  const compact = layoutMode === 'compact'
  const { keyboardOpen } = useVisualViewport(compact)
  const { panes, activeId, pendingLaunches, closePane } = usePaneStore()
  const [connState, setConnState] = useState<Record<string, { state: TerminalBridgeState; message?: string }>>({})
  const [reconnectSeq, setReconnectSeq] = useState<Record<string, number>>({})
  const [fitMobileMap, setFitMobileMap] = useState<Record<string, boolean>>({})
  const [light, setLight] = useState(true)
  const handlesRef = useRef<Record<string, TerminalViewHandle | null>>({})

  const tabs = useMemo<PaneTabItem[]>(() => {
    const map = new Map<string, PaneTabItem>()
    for (const p of panes) {
      map.set(p.id, {
        id: p.id,
        configId: p.configId,
        cwd: p.locationUri,
        title: `${p.title} (${p.cmd})`,
      })
    }
    for (const p of Object.values(pendingLaunches)) {
      if (!map.has(p.id)) {
        map.set(p.id, {
          id: p.id,
          configId: p.configId,
          cwd: p.cwd,
          isNew: p.isNew,
          options: p.options,
          title: `${p.configId} · ${p.cwd}`,
        })
      }
    }
    return [...map.values()]
  }, [panes, pendingLaunches])

  const handleState = useCallback((id: string, state: TerminalBridgeState, message?: string) => {
    setConnState((prev) => ({ ...prev, [id]: { state, message } }))
  }, [])

  const handleReady = useCallback((id: string, handle: TerminalViewHandle | null) => {
    handlesRef.current[id] = handle
  }, [])

  const activeTab = tabs.find((t) => t.id === activeId) ?? null
  const activeConn = activeTab ? connState[activeTab.id] : undefined
  const canReconnect = activeConn?.state === 'ended' || activeConn?.state === 'error'

  const reconnectById = useCallback((id: string) => {
    setConnState((prev) => ({ ...prev, [id]: { state: 'connecting' } }))
    setReconnectSeq((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }))
  }, [])

  // 移动端后台切回或网络恢复时，自动重连已断开的活跃终端。
  useEffect(() => {
    if (!compact || !activeTab) return
    const tryAutoReconnect = () => {
      if (document.visibilityState === 'hidden') return
      const cur = connState[activeTab.id]
      if (cur?.state === 'ended' || cur?.state === 'error') {
        reconnectById(activeTab.id)
      }
    }
    document.addEventListener('visibilitychange', tryAutoReconnect)
    window.addEventListener('online', tryAutoReconnect)
    return () => {
      document.removeEventListener('visibilitychange', tryAutoReconnect)
      window.removeEventListener('online', tryAutoReconnect)
    }
  }, [compact, activeTab, connState, reconnectById])

  if (!activeTab) {
    return (
      <div className="pane-workspace-empty">
        <div>从左侧选择或新建一个受管终端。</div>
      </div>
    )
  }

  const activeFitMobile = Boolean(fitMobileMap[activeTab.id])
  const toggleMobileResize = () => {
    const next = !activeFitMobile
    setFitMobileMap((prev) => ({ ...prev, [activeTab.id]: next }))
    reconnectById(activeTab.id)
  }

  const sendActiveInput = (data: string) => {
    handlesRef.current[activeTab.id]?.sendInput(data)
  }

  return (
    <div className={compact ? 'pane-workspace is-compact' : 'pane-workspace'}>
      {/* 移动端软键盘唤起时隐藏顶部状态条，把每一像素留给终端内容。 */}
      {!(compact && keyboardOpen) ? (
        <div className="pane-workspace-header">
          <span className="pane-device-badge" style={deviceToneStyle(activeTab.cwd)}>
            {deviceLabelOf(activeTab.cwd)}
          </span>
          <span className="pane-workspace-title" title={activeTab.cwd}>
            {activeTab.title}
          </span>
          {!compact ? (
            <span className="pane-group-path" title={activeTab.cwd}>
              {pathLabelOf(activeTab.cwd)}
            </span>
          ) : null}
          <span className="pane-workspace-status">
            {STATE_LABEL[activeConn?.state ?? 'connecting']}
            {!compact && activeConn?.message ? `：${activeConn.message}` : ''}
          </span>
          {compact ? (
            <button
              type="button"
              className={activeFitMobile ? 'pane-btn is-active' : 'pane-btn'}
              onClick={toggleMobileResize}
              title={activeFitMobile ? '恢复只读跟随桌面尺寸' : '将 tmux 会话尺寸适配到当前手机屏幕'}
            >
              {activeFitMobile ? '适应中' : '适应本屏'}
            </button>
          ) : null}
          {canReconnect && (
            <button type="button" className="pane-btn" onClick={() => reconnectById(activeTab.id)}>
              重连
            </button>
          )}
          <button type="button" className="pane-btn" onClick={() => setLight((prev) => !prev)}>
            {light ? '亮色' : '暗色'}
          </button>
          <button type="button" className="pane-btn" onClick={() => void closePane(activeTab.id)}>
            {compact ? '关闭' : '关闭会话'}
          </button>
        </div>
      ) : null}
      <div className="pane-terminal-stage">
        {tabs.map((tab) => {
          const fitMobile = Boolean(fitMobileMap[tab.id])
          const resizeMode: 'auto' | 'mirror' | 'claim' = compact
            ? (fitMobile ? 'claim' : 'mirror')
            : 'auto'
          return (
            <SinglePaneTerminal
              key={`${tab.id}:${reconnectSeq[tab.id] ?? 0}:${resizeMode}`}
              tab={tab}
              active={tab.id === activeTab.id}
              light={light}
              compact={compact}
              resizeMode={resizeMode}
              onHandle={handleReady}
              onState={handleState}
              openInFiles={host?.openInFiles}
            />
          )
        })}
      </div>
      {compact ? (
        <MobileTerminalDock
          onSend={sendActiveInput}
          disabled={activeConn?.state !== 'live'}
        />
      ) : null}
    </div>
  )
}
