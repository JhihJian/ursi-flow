import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { ContextMenu, SidebarGroup, SidebarRow, type MenuState } from '@ursi/sidebar'
import { TmuxInstallHint } from './TmuxInstallHint'
import { useTmuxContainer, useTmuxController, useTmuxStore } from '../tmux-context'
import type { SessionsState } from '../store/tmux-store'

/**
 * 一级侧栏树：设备为父节点，默认收起；选中/展开设备时再按需加载该设备的 tmux 会话子级，点会话即在标签栏打开。
 * 设备清单归 fs-web（连接的新增、编辑、删除、导入都在那边），这里只消费清单与操作远端 tmux。
 */
export function DeviceTree() {
  const container = useTmuxContainer()
  const { store } = useTmuxController()
  const [menu, setMenu] = useState<MenuState | null>(null)
  /** 已展开的设备集合：默认全部收起，避免启动时批量查询所有设备的 tmux 会话。 */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    const initial = store.getState().activeDevice
    return initial ? new Set([initial]) : new Set()
  })
  /** 移除 tmux 会话确认：记住待移除的设备与会话，走侧栏底部内联确认。 */
  const [pendingKill, setPendingKill] = useState<{ device: string; session: string } | null>(null)
  const [killConfirmName, setKillConfirmName] = useState('')
  const confirmInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    // ContextMenu 关闭时会在 effect 里把焦点还给触发行；父级 effect 在其后执行，把焦点交回确认框。
    if (pendingKill) confirmInputRef.current?.focus()
  }, [pendingKill])
  const devices = useTmuxStore((state) => state.devices)
  const activeDevice = useTmuxStore((state) => state.activeDevice)
  const notice = useTmuxStore((state) => state.notice)
  const sessionsByDevice = useTmuxStore((state) => state.sessionsByDevice)
  const terminals = useTmuxStore((state) => state.terminals)
  const selectDevice = useTmuxStore((state) => state.selectDevice)
  const openTerminal = useTmuxStore((state) => state.openTerminal)
  const openSessionForm = useTmuxStore((state) => state.openSessionForm)
  const refreshDevices = useTmuxStore((state) => state.refreshDevices)
  const refreshTmuxSessions = useTmuxStore((state) => state.refreshTmuxSessions)
  const killTmuxSession = useTmuxStore((state) => state.killTmuxSession)
  const prevActiveDeviceRef = useRef(activeDevice)

  useEffect(() => {
    const previous = prevActiveDeviceRef.current
    prevActiveDeviceRef.current = activeDevice
    if (activeDevice === null || activeDevice === previous) return
    setExpanded((current) => {
      if (current.has(activeDevice)) return current
      const next = new Set(current)
      next.add(activeDevice)
      return next
    })
    // 经右键 Open 等路径直接切换 activeDevice 时，若该设备尚未拉取过会话则补拉一次。
    if (!store.getState().sessionsByDevice[activeDevice]) {
      void refreshTmuxSessions(activeDevice)
    }
  }, [activeDevice, refreshTmuxSessions, store])

  const toMenuState = (event: MouseEvent, items: MenuState['items']): MenuState | null => {
    if (!container) return null
    const rect = container.getBoundingClientRect()
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      items,
    }
  }

  const openContextMenu = (event: MouseEvent, device: string | null) => {
    // 行菜单与树的空白处菜单挂在同一条冒泡链上：不拦住会让行菜单被空白处菜单覆盖。
    event.preventDefault()
    event.stopPropagation()
    const items: MenuState['items'] = []
    if (device !== null) {
      items.push(
        { label: 'Open', onSelect: () => openTerminal(device, null) },
        { label: 'New session', onSelect: () => void selectDevice(device).then(openSessionForm) },
      )
    }
    items.push({ label: 'Refresh devices', onSelect: () => void refreshDevices() })
    setMenu(toMenuState(event, items))
  }

  const openSessionContextMenu = (event: MouseEvent, device: string, session: string) => {
    // 与设备行菜单一样拦住冒泡，避免触发树的空白处菜单。
    event.preventDefault()
    event.stopPropagation()
    setMenu(
      toMenuState(event, [
        {
          label: 'Remove session',
          danger: true,
          onSelect: () => {
            store.getState().setNotice(null)
            setPendingKill({ device, session })
            setKillConfirmName('')
          },
        },
      ]),
    )
  }

  const toggleExpand = (device: string): void => {
    const expanding = !expanded.has(device)
    setExpanded((current) => {
      const next = new Set(current)
      if (expanding) next.add(device)
      else next.delete(device)
      return next
    })
    if (expanding) void selectDevice(device)
  }

  const isOpen = (device: string, tmuxSession: string | null): boolean =>
    terminals.some(
      (tab) =>
        tab.device === device && (tab.tmuxSession ?? 'ssh-main') === (tmuxSession ?? 'ssh-main'),
    )

  const cancelKill = () => {
    setPendingKill(null)
    setKillConfirmName('')
    store.getState().setNotice(null)
  }

  const submitKill = () => {
    if (!pendingKill) return
    if (killConfirmName !== pendingKill.session) {
      store.getState().setNotice('名称不匹配，未移除。')
      confirmInputRef.current?.focus()
      return
    }
    const { device, session } = pendingKill
    store.getState().setNotice(null)
    setPendingKill(null)
    setKillConfirmName('')
    killTmuxSession(device, session).catch((error: unknown) => {
      store.getState().setNotice(error instanceof Error ? error.message : String(error))
    })
  }

  const renderSessionChildren = (device: string, state: SessionsState | undefined) => {
    if (!state) return <div className="tmux-tree-note">未加载</div>
    if (state.loading) return <div className="tmux-tree-note">查询中…</div>
    if (state.error !== null) {
      return (
        <div className="tmux-tree-note tmux-error-note">
          {state.error}
          <TmuxInstallHint />
        </div>
      )
    }
    if (state.sessions === null) {
      return (
        <div className="tmux-tree-note">
          远端未安装 tmux，连接后将回退普通 shell，断开即结束。
          <TmuxInstallHint />
        </div>
      )
    }
    return (
      <>
        {state.sessions.map((session) => (
          <SessionChildRow
            key={session.name}
            label={session.name}
            meta={new Date(session.created * 1000).toLocaleString()}
            attached={session.attached}
            open={isOpen(device, session.name)}
            onClick={() => openTerminal(device, session.name)}
            onContextMenu={(event) => openSessionContextMenu(event, device, session.name)}
          />
        ))}
        {state.sessions.length === 0 ? <div className="tmux-tree-note">远端暂无 tmux 会话</div> : null}
      </>
    )
  }

  return (
    <div className="tmux-tree" onContextMenu={(event) => openContextMenu(event, null)}>
      <div className="tmux-item-list">
        {devices.map((device) => {
          const isExpanded = expanded.has(device.name)
          const selected = device.name === activeDevice
          return (
            <SidebarGroup
              key={device.name}
              className="tmux-tree-row parent"
              open={isExpanded}
              onToggle={() => toggleExpand(device.name)}
              onClick={() => {
                if (store.getState().activeDevice !== device.name) void selectDevice(device.name)
              }}
              active={selected}
              onContextMenu={(event) => openContextMenu(event, device.name)}
              title={device.command}
              label={device.name}
            >
              {renderSessionChildren(device.name, sessionsByDevice[device.name])}
            </SidebarGroup>
          )
        })}
        {devices.length === 0 ? (
          <div className="tmux-empty">设备清单为空，连接在「文件」模块里维护</div>
        ) : null}
      </div>
      {notice ? <div className="tmux-tree-note tmux-error-note">{notice}</div> : null}
      {pendingKill ? (
        <div className="tmux-confirm">
          <div className="tmux-confirm-text">
            移除 tmux 会话 <b>{pendingKill.session}</b>（其中进程一并结束）。输入会话名确认：
          </div>
          <input
            ref={confirmInputRef}
            className="tmux-input"
            autoFocus
            value={killConfirmName}
            onChange={(event) => {
              setKillConfirmName(event.target.value)
              if (notice) store.getState().setNotice(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) submitKill()
              if (event.key === 'Escape') cancelKill()
            }}
          />
          <div className="tmux-confirm-actions">
            <button type="button" className="tmux-btn tmux-btn-danger" onClick={submitKill}>
              移除
            </button>
            <button type="button" className="tmux-btn" onClick={cancelKill}>
              取消
            </button>
          </div>
        </div>
      ) : null}
      <ContextMenu state={menu} onClose={() => setMenu(null)} container={container} />
    </div>
  )
}

/** 会话子行：label 与标签栏内容一致；attached > 0 时在 meta 标 ●（远端有客户端）。 */
function SessionChildRow({
  label,
  meta,
  attached,
  open,
  onClick,
  onContextMenu,
}: {
  label: string
  meta: string
  attached?: number
  open: boolean
  onClick: () => void
  onContextMenu?: (event: MouseEvent) => void
}) {
  const attachedNote =
    attached !== undefined && attached > 0
      ? `${attached} client${attached === 1 ? '' : 's'} attached`
      : undefined
  return (
    <SidebarRow
      className="tmux-tree-row child"
      active={open}
      onClick={onClick}
      onContextMenu={onContextMenu}
      title={attachedNote}
      label={
        <>
          {label}
          {open ? ' ●' : ''}
        </>
      }
      meta={meta}
    />
  )
}
