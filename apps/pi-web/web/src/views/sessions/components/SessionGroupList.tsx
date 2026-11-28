import { Fragment, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import { SidebarGroup, SidebarRow } from '@ursi/sidebar'
import type { SessionRow, SessionRuntime } from '../api'
import { buildSessionForest, type SessionForestNode } from '../lib/format'
import { CHAIN_PREFIX, GROUP_VISIBLE, SHOW_MORE_STEP, type useGroupFold } from '../hooks/useGroupFold'
import { formatAge, sessionMeta, sessionTitle, type SessionGroup } from '../lib/format'

interface SessionGroupListProps {
  groups: readonly SessionGroup[]
  /** 特别关注的项目键，组名旁据此显示标记点。 */
  pinnedKeys: ReadonlySet<string>
  /** 会话页指向的会话 id。 */
  activeId: string | null
  /** 当前目录（新对话会落在它下面）：对应的组头高亮。 */
  activeGroupKey: string | null
  /** 这条会话的存活状态；心跳插件未开启时传 () => null。 */
  liveForRow: (row: SessionRow) => SessionRuntime | null
  fold: ReturnType<typeof useGroupFold>
  onSelect: (row: SessionRow) => void
  /** 点组头（翻转之外）附带的事：目录成为当前目录。 */
  onPickGroup: (group: SessionGroup) => void
  onGroupMenu: (event: ReactMouseEvent, group: SessionGroup, pinned: boolean) => void
  onSessionMenu: (event: ReactMouseEvent, row: SessionRow) => void
}

/**
 * 一段项目分组：组头是目录，点行翻转并把它设为当前目录，带右键菜单，
 * 组内是会话森林（分叉链缩进挂树，父不在的子升级为根）与「显示更多 / 收起」。
 * 纯受控组件，不持有状态。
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
            <SessionForest
              // 切片先于森林：父被切掉的子升级为根，「显示更多」后子行会归位到父下。
              rows={group.sessions.slice(0, shown)}
              activeId={activeId}
              liveForRow={liveForRow}
              fold={fold}
              onSelect={onSelect}
              onSessionMenu={onSessionMenu}
            />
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

interface SessionForestProps {
  rows: readonly SessionRow[]
  activeId: string | null
  liveForRow: (row: SessionRow) => SessionRuntime | null
  fold: ReturnType<typeof useGroupFold>
  onSelect: (row: SessionRow) => void
  onSessionMenu: (event: ReactMouseEvent, row: SessionRow) => void
}

/**
 * 组内切片的森林：根按时间倒序平铺，有子行的节点递归渲染缩进的子级行。
 * 行点击与右键行为与平铺时完全一致，缩进只是视觉。
 */
function SessionForest({ rows, activeId, liveForRow, fold, onSelect, onSessionMenu }: SessionForestProps) {
  const roots = buildSessionForest(rows)
  const renderNode = (node: SessionForestNode) => {
    const chainKey = `${CHAIN_PREFIX}${node.row.id}`
    // 强制展开：子树含会话页正指向的会话，或任一行活着（运行中的 subagent 要看得见）。
    const childIds = subtreeIds(node)
    const forceOpen = node.children.length > 0 && ((activeId !== null && childIds.has(activeId)) || subtreeHasLive(node))
    const open = !fold.isChainFolded(chainKey, forceOpen)
    return (
      <Fragment key={node.row.id}>
        <SessionRowItem
          row={node.row}
          depth={node.depth}
          active={node.row.id === activeId}
          live={liveForRow(node.row)}
          childCount={node.children.length}
          chainOpen={open}
          onToggleChain={node.children.length > 0 ? () => fold.toggleChain(chainKey) : undefined}
          onSelect={() => onSelect(node.row)}
          onMenu={onSessionMenu}
        />
        {open && node.children.length > 0 ? (
          <div className="session-children" style={{ '--chain-depth': node.depth } as CSSProperties}>
            {node.children.map(renderNode)}
          </div>
        ) : null}
      </Fragment>
    )
  }
  return <>{roots.map(renderNode)}</>
}

/** 一棵子树下全部会话的 id（含自己），供强制展开判断。 */
function subtreeIds(node: SessionForestNode): Set<string> {
  const ids = new Set<string>([node.row.id])
  for (const child of node.children) for (const id of subtreeIds(child)) ids.add(id)
  return ids
}

/** 子树里是否有活会话：任一行有运行态就算。 */
function subtreeHasLive(node: SessionForestNode): boolean {
  if (node.row.runtimes.length > 0) return true
  return node.children.some(subtreeHasLive)
}

interface SessionRowItemProps {
  row: SessionRow
  /** 链上的层级：根为 0，缩进由链容器管，这里只给首行补 padding。 */
  depth: number
  active: boolean
  live: SessionRuntime | null
  /** 可见子会话数；大于 0 时行首出折叠 chevron。 */
  childCount: number
  chainOpen: boolean
  onToggleChain?: () => void
  onSelect: () => void
  onMenu: (event: ReactMouseEvent, row: SessionRow) => void
}

/**
 * 一行会话：标题一行，下面是时间（运行中时换成模型名）与次要信息。
 * 存活状态只在心跳插件开启时才会传进来，未开启时不渲染状态点。
 * 行是 button，chevron 在 leading 里用 span（HTML 不允许 button 嵌套），
 * 点 chevron 翻转链折叠，点行仍是打开轨迹页。
 */
function SessionRowItem({ row, depth, active, live, childCount, chainOpen, onToggleChain, onSelect, onMenu }: SessionRowItemProps) {
  const running = live?.status === 'running'
  return (
    <SidebarRow
      className={live ? 'session-item is-live' : 'session-item'}
      active={active}
      title={`${sessionTitle(row)}\n${row.cwd || row.path}`}
      onClick={onSelect}
      onContextMenu={(event) => onMenu(event, row)}
      leading={
        childCount > 0 ? (
          <button
            type="button"
            className={chainOpen ? 'session-chain-toggle is-open' : 'session-chain-toggle'}
            aria-label={chainOpen ? '收起子会话' : '展开子会话'}
            aria-expanded={chainOpen}
            onClick={(event) => {
              event.stopPropagation()
              onToggleChain?.()
            }}
          >
            ▸
          </button>
        ) : depth > 0 ? (
          <span className="session-chain-spacer" />
        ) : null
      }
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
          <span>{sessionMeta(row)}</span>
        </>
      }
    />
  )
}
