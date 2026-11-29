import type { MouseEvent as ReactMouseEvent } from 'react'
import { SidebarGroup, SidebarRow } from '@ursi/sidebar'
import type { SessionRow, SessionRuntime } from '../api'
import { GROUP_VISIBLE, SHOW_MORE_STEP, type useGroupFold } from '../hooks/useGroupFold'
import { formatAge, sessionMeta, sessionTitle, type SessionGroup } from '../lib/format'
import { WebOriginBadge } from '../../origin-badge'

interface SessionGroupListProps {
  groups: readonly SessionGroup[]
  pinnedKeys: ReadonlySet<string>
  activeId: string | null
  activeGroupKey: string | null
  liveForRow: (row: SessionRow) => SessionRuntime | null
  fold: ReturnType<typeof useGroupFold>
  onSelect: (row: SessionRow) => void
  onPickGroup: (group: SessionGroup) => void
  onGroupMenu: (event: ReactMouseEvent, group: SessionGroup, pinned: boolean) => void
  onSessionMenu: (event: ReactMouseEvent, row: SessionRow) => void
}

/**
 * 按项目分组的活跃会话列表（平铺展示，分叉回看已迁至 review-web）。
 */
export function SessionGroupList({
  groups,
  pinnedKeys,
  activeId,
  activeGroupKey,
  liveForRow,
  fold,
  onSelect,
  onPickGroup,
  onGroupMenu,
  onSessionMenu,
}: SessionGroupListProps) {
  return (
    <>
      {groups.map((group) => {
        const isFolded = fold.isFolded(group.key)
        const shown = Math.min(group.sessions.length, fold.visibleCount(group.key))
        const hidden = group.sessions.length - shown
        return (
          <SidebarGroup
            key={group.key}
            className="session-group"
            open={!isFolded}
            onToggle={() => fold.toggleGroup(group.key)}
            onClick={() => onPickGroup(group)}
            active={activeGroupKey === group.key}
            title={`${group.key}\n点它作为新对话的目录`}
            onContextMenu={(event) => onGroupMenu(event, group, pinnedKeys.has(group.key))}
            label={group.label}
            meta={group.sessions.length}
            trailing={pinnedKeys.has(group.key) ? <span className="session-group-pin">●</span> : null}
          >
            {group.sessions.slice(0, shown).map((row) => (
              <SessionRowItem
                key={row.id}
                row={row}
                active={row.id === activeId}
                live={liveForRow(row)}
                onSelect={() => onSelect(row)}
                onMenu={onSessionMenu}
              />
            ))}
            {hidden > 0 ? (
              <button type="button" className="session-more" onClick={() => fold.showMore(group.key)}>
                显示更多 {Math.min(hidden, SHOW_MORE_STEP)}
              </button>
            ) : null}
            {shown > GROUP_VISIBLE ? (
              <button type="button" className="session-more" onClick={() => fold.collapseMore(group.key)}>
                收起
              </button>
            ) : null}
          </SidebarGroup>
        )
      })}
    </>
  )
}

interface SessionRowItemProps {
  row: SessionRow
  active: boolean
  live: SessionRuntime | null
  onSelect: () => void
  onMenu: (event: ReactMouseEvent, row: SessionRow) => void
}

function SessionRowItem({ row, active, live, onSelect, onMenu }: SessionRowItemProps) {
  const running = live?.status === 'running'
  const meta = sessionMeta(row)
  return (
    <SidebarRow
      className={live ? 'session-item is-live' : 'session-item'}
      active={active}
      title={`${sessionTitle(row)}\n${row.cwd || row.path}`}
      onClick={onSelect}
      onContextMenu={(event) => onMenu(event, row)}
      label={
        <>
          {live ? (
            <span
              className={`session-live-dot is-${live.status}`}
              aria-label={running ? '运行中' : '空闲'}
            />
          ) : null}
          {sessionTitle(row)}
        </>
      }
      meta={
        <>
          <span>{live && row.model ? row.model : formatAge(row.modified)}</span>
          {meta ? <span>{meta}</span> : null}
        </>
      }
      trailing={row.originated === 'web' ? <WebOriginBadge /> : undefined}
    />
  )
}
