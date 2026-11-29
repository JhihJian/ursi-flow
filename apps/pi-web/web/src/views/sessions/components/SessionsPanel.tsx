import { useMemo, useState } from 'react'
import { region } from '@demand/react'
import { NO_ROWS, type Listing, type SessionRow } from '../api'
import { primaryRuntime } from '../live'
import {
  groupSessions,
  splitPinnedGroups,
  type SessionGroup,
} from '../lib/format'
import { useGroupFold } from '../hooks/useGroupFold'
import { useSidebarMenu } from '../hooks/useSidebarMenu'
import { useSessionsController } from '../sessions-context'
import { ContextMenu } from '@ursi/sidebar'
import { RefreshIcon, SearchIcon } from './Icons'
import { SessionGroupList } from './SessionGroupList'

export interface SessionsPanelProps {
  activeId: string | null
  cwd: string | null
  onPickDir: (cwd: string) => void
  onOpen: (row: SessionRow) => void
  onEvict: (sessionId: string) => void
  assembledIds: ReadonlySet<string>
  menuContainer: HTMLElement | null
}

/**
 * 侧栏的活跃会话面板：单纯基于跨进程心跳与本进程运行态展示会话，
 * 不扫描历史 sessions/ 目录（历史回看由 review-web 承担）。
 */
export function SessionsPanel({
  activeId,
  cwd,
  onPickDir,
  onOpen,
  onEvict,
  assembledIds,
  menuContainer,
}: SessionsPanelProps) {
  const {
    root,
    listing,
    loading,
    error,
    query,
    setQuery,
    pinnedProjects,
    togglePin,
    deleteSession,
    reload,
    notice,
    clearNotice,
    notify,
    runtimeByPath,
    heartbeatDetected,
  } = useSessionsController()
  const [searchOpen, setSearchOpen] = useState(false)

  const allRows = listing?.sessions ?? NO_ROWS
  const groups = useMemo(() => groupSessions(allRows, query), [allRows, query])
  const { pinned, rest } = useMemo(
    () => splitPinnedGroups(groups, pinnedProjects),
    [groups, pinnedProjects],
  )
  const pinnedKeySet = useMemo(() => new Set(pinnedProjects), [pinnedProjects])

  const fold = useGroupFold(groups, activeId, root, { searching: query.trim().length > 0 })
  const pickGroup = (group: SessionGroup) => onPickDir(group.key)
  const menu = useSidebarMenu({
    deleteSession,
    togglePin,
    evictSession: onEvict,
    localSessionIds: assembledIds,
    notify,
    menuContainer,
  })

  const liveForRow = (row: SessionRow) => primaryRuntime(runtimeByPath.get(row.path))

  const runningCount = useMemo(
    () =>
      new Set(
        allRows.filter((row) => row.runtimes.some((item) => item.status === 'running')).map((row) => row.id),
      ).size,
    [allRows],
  )

  const toggleSearch = () => {
    const next = !searchOpen
    setSearchOpen(next)
    if (!next && query) setQuery('')
  }

  const emptyText = emptyMessage({ error, loading, query, listing, groups })

  const listProps = {
    pinnedKeys: pinnedKeySet,
    activeId,
    activeGroupKey: cwd,
    liveForRow,
    fold,
    onSelect: onOpen,
    onPickGroup: pickGroup,
    onGroupMenu: menu.projectMenu,
    onSessionMenu: menu.sessionMenu,
  }

  return (
    <div className="pisess pisess-sidebar-host" {...region('session-list')}>
      <div className="pisess-body">
        {notice ? (
          <button type="button" className="sidebar-notice" onClick={clearNotice} title="点击关闭">
            {notice.message}
          </button>
        ) : null}

        <div className="root-row">
          <span className="root-label" title="基于心跳与本地运行时的活跃会话">
            活跃会话
          </span>
          <button
            type="button"
            className="rail-toggle"
            title="刷新活跃会话"
            aria-label="刷新活跃会话"
            onClick={reload}
            disabled={loading || !root}
          >
            <RefreshIcon />
          </button>
          <button
            type="button"
            className={searchOpen ? 'rail-toggle active' : 'rail-toggle'}
            title={searchOpen ? '收起搜索' : '搜索会话'}
            aria-label={searchOpen ? '收起搜索' : '搜索会话'}
            aria-expanded={searchOpen}
            onClick={toggleSearch}
          >
            <SearchIcon />
          </button>
        </div>

        {searchOpen ? (
          <div className="sidebar-search">
            <input
              type="search"
              value={query}
              placeholder="搜索活跃会话"
              aria-label="搜索会话"
              autoFocus
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return
                event.stopPropagation()
                setQuery('')
                setSearchOpen(false)
              }}
            />
          </div>
        ) : null}

        <div className="session-list">
          {emptyText ? <p className={`sidebar-note${error ? ' error' : ''}`}>{emptyText}</p> : null}

          {heartbeatDetected ? null : (
            <p
              className="sidebar-note is-hint"
              title="设置 → 插件 → 内置扩展，一键安装后可发现终端等其他进程中运行的会话"
            >
              未检测到会话心跳插件（仅显示当前界面会话）
            </p>
          )}

          {pinned.length > 0 ? (
            <section className="pinned-section">
              <h3 className="section-label">特别关注</h3>
              <SessionGroupList groups={pinned} {...listProps} />
            </section>
          ) : null}

          {pinned.length > 0 && rest.length > 0 ? (
            <h3 className="section-label">全部项目</h3>
          ) : null}

          <SessionGroupList groups={rest} {...listProps} />
        </div>

        <p className="sidebar-foot">
          {listing ? `${listing.sessions.length} 个活跃会话 · ${groups.length} 个项目` : '—'}
          {runningCount > 0 ? ` · ${runningCount} 个运行中` : ''}
        </p>
      </div>
      <ContextMenu state={menu.menu} onClose={menu.close} container={menuContainer} />
    </div>
  )
}

interface EmptyInput {
  error: string | null
  loading: boolean
  query: string
  listing: Listing | null
  groups: readonly SessionGroup[]
}

function emptyMessage({ error, loading, query, listing, groups }: EmptyInput): string | null {
  if (error) return error
  if (loading && groups.length === 0) return '读取中…'
  if (groups.length > 0) return null
  if (!listing) return null
  if (query) return '没有命中的活跃会话'
  return '当前没有运行中的会话'
}
