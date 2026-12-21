import { TerminalView, type ParsedPathLink, type TerminalBridgeState, type TerminalSize } from '@ursi/terminal'
import '@ursi/terminal/style.css'
import { useCallback, useMemo, useRef, useState, type MouseEvent } from 'react'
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

function SinglePaneTerminal({
  tab,
  active,
  light,
  onState,
  openInFiles,
}: {
  tab: PaneTabItem
  active: boolean
  light: boolean
  onState: (id: string, state: TerminalBridgeState, message?: string) => void
  openInFiles?: PaneModuleHost['openInFiles']
}) {
  const { api } = usePaneStore()
  const initialRef = useRef(tab)

  const connect = useCallback(
    (size: TerminalSize) => {
      const init = initialRef.current
      return new WebSocket(
        api.terminalWsUrl(init.id, {
          configId: init.configId,
          cwd: init.cwd,
          cols: size.cols,
          rows: size.rows,
          isNew: init.isNew,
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

  const handleContextMenu = useCallback((event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
  }, [])

  const handleOpenPath = useMemo(() => {
    if (!openInFiles) return undefined
    return (link: ParsedPathLink) => {
      void openInFiles({
        uri: initialRef.current.cwd,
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
        connect={connect}
        onState={handleState}
        onOpenPath={handleOpenPath}
        onContextMenu={handleContextMenu}
      />
    </div>
  )
}

export function PaneWorkspace({ host }: { host?: PaneModuleHost } = {}) {
  const { panes, activeId, pendingLaunches, closePane } = usePaneStore()
  const [connState, setConnState] = useState<Record<string, { state: TerminalBridgeState; message?: string }>>({})
  const [reconnectSeq, setReconnectSeq] = useState<Record<string, number>>({})
  const [light, setLight] = useState(true)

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

  const activeTab = tabs.find((t) => t.id === activeId) ?? null
  if (!activeTab) {
    return (
      <div className="pane-workspace-empty">
        <div>从左侧选择或新建一个受管终端。</div>
      </div>
    )
  }

  const activeConn = connState[activeTab.id]
  const canReconnect = activeConn?.state === 'ended' || activeConn?.state === 'error'
  const reconnectActive = () => {
    setConnState((prev) => ({ ...prev, [activeTab.id]: { state: 'connecting' } }))
    setReconnectSeq((prev) => ({ ...prev, [activeTab.id]: (prev[activeTab.id] ?? 0) + 1 }))
  }

  return (
    <div className="pane-workspace">
      <div className="pane-workspace-header">
        <span className="pane-device-badge" style={deviceToneStyle(activeTab.cwd)}>
          {deviceLabelOf(activeTab.cwd)}
        </span>
        <span className="pane-workspace-title" title={activeTab.cwd}>
          {activeTab.title}
        </span>
        <span className="pane-group-path" title={activeTab.cwd}>
          {pathLabelOf(activeTab.cwd)}
        </span>
        <span className="pane-workspace-status">
          {STATE_LABEL[activeConn?.state ?? 'connecting']}
          {activeConn?.message ? `：${activeConn.message}` : ''}
        </span>
        {canReconnect && (
          <button type="button" className="pane-btn" onClick={reconnectActive}>
            重连
          </button>
        )}
        <button type="button" className="pane-btn" onClick={() => setLight((prev) => !prev)}>
          {light ? '亮色' : '暗色'}
        </button>
        <button type="button" className="pane-btn" onClick={() => void closePane(activeTab.id)}>
          关闭会话
        </button>
      </div>
      <div className="pane-terminal-stage">
        {tabs.map((tab) => (
          <SinglePaneTerminal
            key={`${tab.id}:${reconnectSeq[tab.id] ?? 0}`}
            tab={tab}
            active={tab.id === activeTab.id}
            light={light}
            onState={handleState}
            openInFiles={host?.openInFiles}
          />
        ))}
      </div>
    </div>
  )
}
