import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { build } from '@ursi/location'
import { copyText } from '@ursi/clipboard'
import { useOptionalShell } from '@ursi/workspace-shell'
import { ContextMenu, type MenuState } from '@ursi/sidebar'
import {
  openTerminalBridge,
  terminalBackground,
  TerminalSearch,
  type SearchAddon,
  type TerminalBridge,
  type TerminalBridgeState,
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
 * 一个终端标签对应的 xterm 面板。所有打开的标签常驻挂载（非激活的 visibility 隐藏，
 * 保持同一盒尺寸，输出照常写入、远端 PTY 不被误 resize），激活时置顶并聚焦。
 * 搜索入口统一由容器快捷键（Ctrl/Cmd+F）下发：searchKey 自增即视为一次请求，仅激活标签响应。
 */
export function TerminalPane({
  tab,
  active,
  searchKey,
  onSearchHandled,
}: {
  /** 对应的终端标签。 */
  tab: TerminalTab
  /** 是否为当前激活标签。 */
  active: boolean
  /** 父组件维护的单调递增计数，自增即一次搜索请求。 */
  searchKey: number
  onSearchHandled: () => void
}) {
  const container = useTmuxContainer()
  const { store, api } = useTmuxController()
  const host = useTmuxHost()
  const shell = useOptionalShell()
  const hostRefValue = useRef(host)
  hostRefValue.current = host
  const shellRef = useRef(shell)
  shellRef.current = shell
  const hostRef = useRef<HTMLDivElement>(null)
  const bridgeRef = useRef<TerminalBridge | null>(null)
  const lastSearchKey = useRef(0)
  const terminalLight = useTmuxStore((state) => state.terminalLight)
  const openSessionForm = useTmuxStore((state) => state.openSessionForm)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [searchAddon, setSearchAddon] = useState<SearchAddon | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [ended, setEnded] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current)
    },
    [],
  )

  const handleCopyResult = useCallback((error: string) => {
    setCopied(error ? 'failed' : 'ok')
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopied(null), 1600)
  }, [])

  // 右键菜单 Copy：与选中即复制、Ctrl/Cmd+C 共用同一套复制与反馈逻辑。
  const copySelection = useCallback(() => {
    const bridge = bridgeRef.current
    const text = bridge?.getSelection() ?? ''
    if (!text) return
    void copyText(text)
      .then(() => handleCopyResult(''))
      .catch((error: unknown) => {
        handleCopyResult(error instanceof Error ? error.message : String(error))
      })
  }, [handleCopyResult])

  const focusTerminal = useCallback(() => {
    if (active) bridgeRef.current?.focus()
  }, [active])

  // 新的搜索请求（key 变大）才打开面板；只有激活标签响应，搜索完成时父组件回调推进水位。
  useEffect(() => {
    if (!active) return
    if (searchKey > lastSearchKey.current) {
      lastSearchKey.current = searchKey
      setSearchOpen(true)
    }
  }, [searchKey, active])
  useEffect(() => {
    if (!searchOpen) onSearchHandled()
  }, [searchOpen, onSearchHandled])

  // 建桥生命周期只跟标签身份绑定：同一标签的亮暗切换、激活切换都不重建、不重连。
  // cwd 是身份的一部分（打开后不变，openTerminal 对已打开标签只激活），所以也在依赖里。
  useEffect(() => {
    const hostEl = hostRef.current
    if (!hostEl) return
    setEnded(null)
    setFailed(null)
    setSearchOpen(false)
    setSearchAddon(null)

    let bridge: TerminalBridge
    try {
      bridge = openTerminalBridge({
        host: hostEl,
        light: store.getState().terminalLight,
        // 终端地址由本模块自己拼：设备名与 tmux 会话名是 tmux-web 的领域，不进公共库。
        connect: (size) =>
          new WebSocket(api.terminalWsUrl(tab.device, tab.tmuxSession ?? undefined, size.cols, size.rows, tab.cwd)),
        onState: (state) => {
          store.getState().setTerminalState(tab.key, STATE_TO_STORE[state])
        },
        onEvent: (event) => {
          if (event.type !== 'error' && event.type !== 'closed') return
          store.getState().setTerminalState(tab.key, terminalStateTo(event.type))
          if (event.type === 'error') setFailed(event.message)
          else setEnded(event.message)
        },
        onCopyResult: handleCopyResult,
        onCwd: (cwd) => {
          store.getState().setTabOscCwd(tab.key, cwd)
        },
        onOpenPath: hostRefValue.current.openInFiles
          ? (link) => {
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
            }
          : undefined,
      })
    } catch (error) {
      // 建桥失败（WS URL 非法、WebGL 初始化异常等）不拖垮整棵 React 树。
      setFailed(error instanceof Error ? error.message : String(error))
      store.getState().setTerminalState(tab.key, 'error')
      return
    }
    bridgeRef.current = bridge
    setSearchAddon(bridge.searchAddon)
    return () => {
      bridgeRef.current = null
      setSearchAddon(null)
      bridge.dispose()
      // 卸载（关闭标签或折叠模块）即断开，采样轮询随之停掉；重展开时重新建桥。
      store.getState().setTerminalState(tab.key, 'closed')
    }
  }, [tab.key, tab.device, tab.tmuxSession, tab.cwd, api, store])

  // 激活时先重排并完整重绘，再把键盘焦点交还给终端。
  // 非激活标签仍会持续接收 PTY 输出，WebGL/DOM 在 hidden 状态下可能只更新 buffer，
  // 切回来必须显式刷新，否则连接正常但画面可能停在空白帧。
  useEffect(() => {
    if (!active) return
    const frame = requestAnimationFrame(() => {
      bridgeRef.current?.refresh()
      bridgeRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [active, searchAddon])

  useEffect(() => {
    bridgeRef.current?.setTheme(terminalLight)
  }, [terminalLight, searchAddon])

  const surfaceBackground = useMemo(() => terminalBackground(terminalLight), [terminalLight])

  const openMenu = (event: MouseEvent) => {
    event.preventDefault()
    if (!container) return
    const hasSelection = !!bridgeRef.current?.hasSelection()
    const rect = container.getBoundingClientRect()
    const items: MenuState['items'] = [
      { label: 'Copy', onSelect: copySelection, disabled: !hasSelection },
      { label: 'New session', onSelect: () => openSessionForm() },
      { label: 'Search in terminal', onSelect: () => setSearchOpen(true) },
      {
        label: terminalLight ? 'Dark terminal' : 'Light terminal',
        onSelect: () => store.getState().toggleTerminalLight(),
      },
    ]
    setMenu({ x: event.clientX - rect.left, y: event.clientY - rect.top, items })
  }

  return (
    <div
      className={
        terminalLight
          ? 'tmux-terminal-pane tmux-terminal-surface light'
          : 'tmux-terminal-pane tmux-terminal-surface'
      }
      style={{ background: surfaceBackground, visibility: active ? 'visible' : 'hidden' }}
      onContextMenu={openMenu}
    >
      {/* window 条只跟激活标签走：非激活面板隐藏时也用不着展示。 */}
      {active ? <WindowBar tab={tab} /> : null}
      <div className="tmux-terminal-host" ref={hostRef} />
      <TerminalSearch
        open={searchOpen}
        light={terminalLight}
        searchAddon={searchAddon}
        onClose={() => setSearchOpen(false)}
        onRestoreFocus={focusTerminal}
      />
      {copied ? (
        <div
          className={
            copied === 'ok'
              ? 'tmux-banner tmux-banner-copied'
              : 'tmux-banner tmux-banner-error'
          }
        >
          {copied === 'ok' ? '已复制选中内容' : '复制失败，浏览器未允许写入剪贴板'}
        </div>
      ) : null}
      {failed ? <div className="tmux-banner tmux-banner-error">{failed}</div> : null}
      {ended ? <div className="tmux-banner tmux-banner-ended">{ended}</div> : null}
      <ContextMenu state={menu} onClose={() => setMenu(null)} container={container} />
    </div>
  )
}
