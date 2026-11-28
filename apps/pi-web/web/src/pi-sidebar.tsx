import { SidebarFrame, type ModuleSidebarProps } from '@ursi/workspace-shell'
import { useMemo, useState } from 'react'
import { usePi } from './pi-context'
import { usePiNav } from './pi-nav'
import type { SessionRow } from './views/sessions/api'
import { useSessionsController } from './views/sessions/sessions-context'
import { HomeList } from './views/config/components/Nav'
import { SessionsPanel } from './views/sessions/components/SessionsPanel'

/**
 * Pi 模块的唯一侧栏，从上到下：home 管理区、目录与会话列表、底部按钮排。
 *
 * 折叠时整段收成窄条（SidebarFrame 负责），内部的组展开状态是瞬时状态，丢了不要紧。
 */
export function PiSidebar({ collapsed, collapse, expand }: ModuleSidebarProps): React.ReactNode {
  const { home, loading, error } = usePi()
  const { page, cwd, setCwd, toDraft, toTrajectory, toChat, toConfig } = usePiNav()
  const { listing, evictSession } = useSessionsController()

  // 侧栏高亮按两种页面的 id 比对：轨迹页与对话页指着同一条会话时都算当前。
  const activeId = page.kind === 'config' ? null : page.id
  // 点行恒定进轨迹页：看历史是最高频的事，不该为看一眼就装配运行时。
  const open = (row: SessionRow) => {
    setCwd(row.cwd)
    toTrajectory(row.id)
  }
  // 右键「续接」：进对话页，运行时由 ChatProvider 装配。
  const resume = (row: SessionRow) => {
    setCwd(row.cwd)
    toChat(row.id)
  }
  // 「已装配」由实体派生：本进程装配了哪些会话，集合流说了算，不再问 ChatProvider。
  const assembledIds = useMemo(
    () => new Set((listing?.sessions ?? []).filter((row) => row.runtimes.some((item) => item.origin === 'local')).map((row) => row.id)),
    [listing],
  )

  const items = home ? [{ label: 'home', value: home.name }] : []
  // 右键菜单 portal 进侧栏根元素（不滚动），两段清单共用；坐标相对它换算。
  const [menuContainer, setMenuContainer] = useState<HTMLDivElement | null>(null)

  return (
    <SidebarFrame
      title="Pi"
      collapsed={collapsed}
      collapse={collapse}
      expand={expand}
      items={items}
    >
      <div className="pi-sidebar pisess" ref={setMenuContainer}>
        {loading ? <p className="sidebar-note">加载 pi home…</p> : null}
        {error ? <p className="sidebar-note error">{error}</p> : null}
        <div className="pi-sidebar-homes">
          <div className="pi-manager-root">
            <HomeList menuContainer={menuContainer} />
          </div>
        </div>
        <div className="pi-sidebar-sessions">
          <SessionsPanel
            activeId={activeId}
            cwd={cwd}
            onPickDir={setCwd}
            onOpen={open}
            onResume={resume}
            onEvict={(id) => void evictSession(id)}
            assembledIds={assembledIds}
            menuContainer={menuContainer}
          />
        </div>
        <div className="pi-sidebar-foot">
          <button type="button" className="pichat-button is-sm" onClick={toDraft}>
            + 新对话
          </button>
          <button type="button" className="rail-toggle" title="配置" aria-label="配置" onClick={toConfig}>
            ⚙
          </button>
        </div>
      </div>
    </SidebarFrame>
  )
}
