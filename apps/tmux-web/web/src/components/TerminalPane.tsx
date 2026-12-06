import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import { build } from '@ursi/location'
import { useOptionalShell } from '@ursi/workspace-shell'
import { ContextMenu, type MenuState } from '@ursi/sidebar'
import {
  TerminalView,
  type ParsedPathLink,
  type TerminalBridgeEvent,
  type TerminalBridgeState,
  type TerminalSize,
  type TerminalViewHandle,
} from '@ursi/terminal'
import '@ursi/terminal/style.css'
import { WindowBar } from './WindowBar'
import {
  useTmuxContainer,
  useTmuxController,
  useTmuxHost,
  useTmuxStore,
  terminalStateTo,
} from '../tmux-context'
import { resolveTabCwd, type TerminalTab } from '../store/tmux-store'

/** 宿主状态与 store 的终端生命周期同名，只有连接中的文案不同。 */
const STATE_TO_STORE: Record<TerminalBridgeState, 'connecting' | 'live' | 'ended' | 'error'> = {
  connecting: 'connecting',
  live: 'live',
  ended: 'ended',
  error: 'error',
}

/**
 * 一个终端标签对应的 xterm 面板。所有打开的标签常驻挂载（非激活的由 TerminalView visibility 隐藏，
 * 保持同一盒尺寸，输出照常写入、远端 PTY 不被误 resize），激活时置顶并聚焦。
 */
export function TerminalPane({
  tab,
  active,
}: {
  /** 对应的终端标签。 */
  tab: TerminalTab
  /** 是否为当前激活标签。 */
  active: boolean
}) {
  const container = useTmuxContainer()
  const { store, api } = useTmuxController()
  const host = useTmuxHost()
  const shell = useOptionalShell()
  const hostRefValue = useRef(host)
  hostRefValue.current = host
  const shellRef = useRef(shell)
  shellRef.current = shell
  const terminalRef = useRef<TerminalViewHandle>(null)
  const terminalLight = useTmuxStore((state) => state.terminalLight)
  const openSessionForm = useTmuxStore((state) => state.openSessionForm)
  const [menu, setMenu] = useState<MenuState | null>(null)

  useEffect(
    () => () => {
      // 卸载（关闭标签或折叠模块）即断开；重展开时重新建桥。
      store.getState().setTerminalState(tab.key, 'closed')
    },
    [tab.key, store],
  )

  const sessionKey = `${tab.key}:${tab.device}:${tab.tmuxSession ?? ''}:${tab.cwd ?? ''}`

  const connect = useCallback(
    (size: TerminalSize) =>
      // 终端地址由本模块自己拼：设备名与 tmux 会话名是 tmux-web 的领域，不进公共库。
      new WebSocket(api.terminalWsUrl(tab.device, tab.tmuxSession ?? undefined, size.cols, size.rows, tab.cwd)),
    [api, tab.device, tab.tmuxSession, tab.cwd],
  )

  const handleState = useCallback(
    (state: TerminalBridgeState) => {
      store.getState().setTerminalState(tab.key, STATE_TO_STORE[state])
    },
    [store, tab.key],
  )

  const handleEvent = useCallback(
    (event: TerminalBridgeEvent) => {
      if (event.type !== 'error' && event.type !== 'closed') return
      store.getState().setTerminalState(tab.key, terminalStateTo(event.type))
    },
    [store, tab.key],
  )

  const handleCwd = useCallback(
    (cwd: string) => {
      store.getState().setTabOscCwd(tab.key, cwd)
    },
    [store, tab.key],
  )

  const handleOpenPath = useCallback(
    (link: ParsedPathLink) => {
      const opener = hostRefValue.current.openInFiles
      if (!opener) return
      const state = store.getState()
      const currentTab = state.terminals.find((item) => item.key === tab.key) ?? tab
      const cwd = resolveTabCwd(
        currentTab,
        state.windowsByTab[tab.key]?.windows,
        state.oscCwdByTab[tab.key],
      )
      const uri = build('ssh', tab.device, cwd ?? '/').uri
      void opener({
        uri,
        source: 'tmux',
        label: `${tab.device}:${tab.tmuxSession ?? 'main'}`,
        filePath: link.path,
      })
      const currentShell = shellRef.current
      if (currentShell?.enabled('fs-web')) {
        currentShell.reveal('fs-web')
      }
    },
    [store, tab],
  )

  const openMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    if (!container) return
    const hasSelection = !!terminalRef.current?.hasSelection()
    const rect = container.getBoundingClientRect()
    const items: MenuState['items'] = [
      { label: 'Copy', onSelect: () => terminalRef.current?.copySelection(), disabled: !hasSelection },
      { label: 'New session', onSelect: () => openSessionForm() },
      { label: 'Search in terminal', onSelect: () => terminalRef.current?.openSearch() },
      {
        label: terminalLight ? 'Dark terminal' : 'Light terminal',
        onSelect: () => store.getState().toggleTerminalLight(),
      },
    ]
    setMenu({ x: event.clientX - rect.left, y: event.clientY - rect.top, items })
  }

  return (
    <TerminalView
      key={sessionKey}
      ref={terminalRef}
      className="tmux-terminal-pane tmux-terminal-surface"
      active={active}
      light={terminalLight}
      connect={connect}
      header={active ? <WindowBar tab={tab} /> : null}
      onState={handleState}
      onEvent={handleEvent}
      onCwd={handleCwd}
      onOpenPath={host.openInFiles ? handleOpenPath : undefined}
      onContextMenu={openMenu}
    >
      <ContextMenu state={menu} onClose={() => setMenu(null)} container={container} />
    </TerminalView>
  )
}
