import { SidebarFrame, type ModuleSidebarProps } from '@ursi/workspace-shell'
import { useMemo, useState } from 'react'
import { usePi } from './pi-context'
import { usePiNav } from './pi-nav'
import type { SessionRow } from './views/sessions/api'
import { useSessionsController } from './views/sessions/sessions-context'
import { HomeList } from './views/config/components/Nav'
import { SessionsPanel } from './views/sessions/components/SessionsPanel'

/**
 * Pi 模块的唯一侧栏：默认只展示活跃会话，pi home 管理常态隐藏、按需从底部开关展开。
 * 展开态省去外壳的 ws-section-head，折叠态仍留一条可点击窄条（SidebarFrame 负责）。
 */
export function PiSidebar({ collapsed, collapse, expand }: ModuleSidebarProps): React.ReactNode {
  const { home, homePath, loading, error } = usePi()
  const { page, cwd, setCwd, toDraft, toChat, toConfig } = usePiNav()
  const { listing, evictSession } = useSessionsController()

  const activeId = page.kind === 'chat' ? page.id : null
  const open = (row: SessionRow) => {
    if (row.cwd) setCwd(row.cwd)
    toChat(row.id)
  }
  const assembledIds = useMemo(
    () => new Set((listing?.sessions ?? []).filter((row) => row.runtimes.some((item) => item.origin === 'local')).map((row) => row.id)),
    [listing],
  )

  const items = home ? [{ label: 'home', value: home.name }] : []
  const [menuContainer, setMenuContainer] = useState<HTMLDivElement | null>(null)
  const [homesOpen, setHomesOpen] = useState(false)
  const showHomes = homesOpen || (!loading && (!homePath || Boolean(error)))

  return (
    <SidebarFrame
      title="Pi"
      collapsed={collapsed}
      collapse={collapse}
      expand={expand}
      items={items}
      hideHeader
    >
      <div className="pi-sidebar pisess" ref={setMenuContainer}>
        {loading ? <p className="sidebar-note">加载 pi home…</p> : null}
        {error ? <p className="sidebar-note error">{error}</p> : null}
        <div className="pi-sidebar-sessions">
          <SessionsPanel
            activeId={activeId}
            cwd={cwd}
            onPickDir={setCwd}
            onOpen={open}
            onEvict={(id) => void evictSession(id)}
            assembledIds={assembledIds}
            menuContainer={menuContainer}
          />
        </div>
        {showHomes ? (
          <div className="pi-sidebar-homes">
            <div className="pi-manager-root">
              <HomeList menuContainer={menuContainer} />
            </div>
          </div>
        ) : null}
        <div className="pi-sidebar-foot">
          <button type="button" className="pichat-button is-sm" onClick={toDraft}>
            + 新对话
          </button>
          <button
            type="button"
            className={showHomes ? 'pi-home-toggle is-active' : 'pi-home-toggle'}
            title="切换或管理 Pi home"
            aria-label="切换或管理 Pi home"
            aria-expanded={showHomes}
            onClick={() => setHomesOpen((prev) => !prev)}
          >
            {home?.name ?? 'Pi home'}
          </button>
          <button type="button" className="rail-toggle" title="配置" aria-label="配置" onClick={toConfig}>
            ⚙
          </button>
        </div>
      </div>
    </SidebarFrame>
  )
}
