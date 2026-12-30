import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { region } from '@demand/react'
import { ChevronsLeft, ChevronsRight, Folder, Laptop, Plus } from 'lucide-react'
import { equals, isWithin, parse, sameDevice, type Location } from '@ursi/location'
import { ContextMenu, Dialog, SidebarRow, type MenuItem } from '@ursi/sidebar'
import type { WorkspaceInfo } from './api.ts'
import { useTreeStore } from './tree-store.ts'
import { DevicesDialog, deviceOfRoot } from './devices-dialog.tsx'
import { DirCompleter, type CompletionDevice } from '@ursi/directory-picker'
import { copyText } from '@ursi/clipboard'
import { useContextMenuState, type OpenMenu } from './menu-container.ts'

/** 行内输入：回车提交、Esc 取消、失焦提交（与树内重命名同语义）。 */
function InlineInput({
  initial,
  placeholder,
  multiline,
  onDone,
}: {
  initial: string
  placeholder: string
  multiline?: boolean
  onDone: (value: string) => void
}) {
  const [value, setValue] = useState(initial)
  const commit = () => onDone(value)
  if (multiline) {
    return (
      <textarea
        className="wsx-wslist-input wsx-wslist-input--area"
        value={value}
        placeholder={placeholder}
        rows={2}
        autoFocus
        onFocus={(event) => event.target.select()}
        onChange={(event) => setValue(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            commit()
          }
          if (event.key === 'Escape') onDone(initial)
        }}
      />
    )
  }
  return (
    <input
      className="wsx-wslist-input"
      value={value}
      placeholder={placeholder}
      autoFocus
      onFocus={(event) => event.target.select()}
      onChange={(event) => setValue(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') commit()
        if (event.key === 'Escape') onDone(initial)
      }}
    />
  )
}

/** 悬停 tooltip：名称 · 路径 · 说明，折叠态书脊共用。 */
function itemSummary(workspace: WorkspaceInfo): string {
  return [workspace.label, workspace.root, workspace.description].filter(Boolean).join(' · ')
}

/** 行内轻提示：复制成功/失败后短暂显示，卸载或重复触发时清理旧定时器。 */
function useFlash(): [string, (message: string) => void] {
  const [flash, setFlash] = useState('')
  const timerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
  }, [])
  const show = (message: string): void => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    setFlash(message)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setFlash('')
    }, 1200)
  }
  return [flash, show]
}

/**
 * 设备清单：fs-web 自己的事实，对话框打开时读一次。
 * 选目录器的设备联想只需要名字，命令细节归设备对话框。
 */
/** 设备清单与其 ssh 命令：命令给添加目录的检索框一并匹配。 */
function useDevices(): { devices: CompletionDevice[]; deviceCommandOf: (device: string) => string | undefined } {
  const api = useTreeStore((state) => state.api)
  const [devices, setDevices] = useState<CompletionDevice[]>([])
  const [commands, setCommands] = useState<Record<string, string>>({})
  useEffect(() => {
    let cancelled = false
    api
      .devices()
      .then((list) => {
        if (cancelled) return
        setCommands(Object.fromEntries(list.map((item) => [item.name, item.command])))
        setDevices(list.map((item) => ({ device: item.name, label: item.name })))
      })
      .catch(() => {
        // 读不到设备清单不影响添加本机目录，静默降级成「只有本机」。
        if (!cancelled) setDevices([])
      })
    return () => {
      cancelled = true
    }
  }, [api])
  const deviceCommandOf = useCallback((device: string) => commands[device], [commands])
  return useMemo(() => ({ devices, deviceCommandOf }), [devices, deviceCommandOf])
}

/** 添加目录对话框：一个路径输入 + 子目录候选，提交成功即关闭，失败就地显示。 */
function AddDirectoryDialog({ onClose }: { onClose: () => void }) {
  const api = useTreeStore((state) => state.api)
  const addWorkspace = useTreeStore((state) => state.addWorkspace)
  const { devices, deviceCommandOf } = useDevices()
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  const pick = (uri: string): void => {
    if (pending) return
    setPending(true)
    setError(null)
    void addWorkspace(uri).then((workspaceId) => {
      setPending(false)
      if (workspaceId !== null) {
        onClose()
        return
      }
      // store 已把失败原因写进 workspaceError，原样回填给选目录器。
      setError(useTreeStore.getState().workspaceError ?? '添加失败')
    })
  }

  return (
    <Dialog open title="添加目录" onClose={onClose} width={620}>
      {/* 分区标记只是属性，不加 DOM 之外的布局；Dialog 内只能有一个子元素，所以包一层。 */}
      <div {...region('add-directory')}>
        <DirCompleter
          listDir={api.listDir}
          createDir={api.createDir}
          devices={devices}
          deviceCommandOf={deviceCommandOf}
          onPick={pick}
          onCancel={onClose}
          submitLabel="添加此目录"
          error={error}
          pending={pending}
        />
      </div>
    </Dialog>
  )
}

interface WorkspaceItemProps {
  workspace: WorkspaceInfo
  active: boolean
  depth?: number
  openMenu: OpenMenu
  onRemove: (workspaceId: string, wasActive: boolean) => void
}

function WorkspaceItem({ workspace, active, depth = 0, openMenu, onRemove }: WorkspaceItemProps) {
  const selectWorkspace = useTreeStore((state) => state.selectWorkspace)
  const renameWorkspace = useTreeStore((state) => state.renameWorkspace)
  const removeWorkspace = useTreeStore((state) => state.removeWorkspace)
  const [editing, setEditing] = useState<'label' | 'description' | null>(null)
  const [flash, showFlash] = useFlash()

  const copyRoot = (event: React.MouseEvent): void => {
    // 仅选中态提供复制；未选中时不拦截事件，让冒泡走条目的 onClick 切换选中。
    if (!active) return
    event.stopPropagation()
    void copyText(workspace.root)
      .then(() => showFlash('已复制'))
      .catch(() => showFlash('复制失败'))
  }

  const menuItems: MenuItem[] = [
    { label: '重命名', onSelect: () => setEditing('label') },
    { label: '编辑说明', onSelect: () => setEditing('description') },
    {
      label: '移除',
      danger: true,
      onSelect: () => {
        // 菜单已关闭，再在条目位置弹内联确认（契约禁原生 confirm）。
        const rect = document
          .querySelector(`[data-wsx-ws-id="${workspace.id}"]`)
          ?.getBoundingClientRect()
        const confirmItems: MenuItem[] = [
          {
            label: '移除',
            danger: true,
            onSelect: () => {
              void removeWorkspace(workspace.id).then((wasActive) => onRemove(workspace.id, wasActive))
            },
          },
          { label: '取消', onSelect: () => {} },
        ]
        openMenu(rect?.left ?? 0, (rect?.bottom ?? 0) + 4, confirmItems, `移除「${workspace.label}」？仅从列表移除，不动文件。`)
      },
    },
  ]

  if (editing) {
    const isLabel = editing === 'label'
    return (
      <li
        className={'wsx-wslist-item wsx-wslist-item--editing' + (depth > 0 ? ' wsx-wslist-node--nested' : '')}
        style={depth > 0 ? { paddingLeft: `${depth * 12}px` } : undefined}
        data-wsx-ws-id={workspace.id}
      >
        <InlineInput
          initial={isLabel ? workspace.label : workspace.description ?? ''}
          placeholder={isLabel ? '显示名称' : '一句话说明（可留空清除）'}
          multiline={!isLabel}
          onDone={(value) => {
            setEditing(null)
            const text = value.trim()
            if (isLabel) {
              if (text && text !== workspace.label) void renameWorkspace(workspace.id, { label: text })
            } else if (text !== (workspace.description ?? '')) {
              void renameWorkspace(workspace.id, { description: text })
            }
          }}
        />
      </li>
    )
  }

  return (
    <li
      className={depth > 0 ? 'wsx-wslist-node--nested' : undefined}
      style={depth > 0 ? { paddingLeft: `${depth * 12}px` } : undefined}
      data-wsx-ws-id={workspace.id}
    >
      <SidebarRow
        className={'wsx-wslist-item' + (workspace.ready ? '' : ' wsx-wslist-item--broken')}
        active={active}
        title={itemSummary(workspace) + (workspace.error ? `（${workspace.error}）` : '')}
        onClick={() => selectWorkspace(workspace.id)}
        onContextMenu={(event) => {
          event.preventDefault()
          event.stopPropagation()
          openMenu(event.clientX, event.clientY, menuItems)
        }}
        leading={<Folder className="wsx-wslist-icon" size={12} aria-hidden="true" />}
        label={workspace.label}
        trailing={
          <span className="wsx-wslist-rowtail">
            {flash ? <span className="wsx-wslist-flash">{flash}</span> : null}
            {!workspace.ready ? <span className="wsx-wslist-broken" title={workspace.error}>!</span> : null}
          </span>
        }
      >
        <span
          className={'wsx-wslist-path' + (active ? ' wsx-wslist-path--copyable' : '')}
          title={active ? `${workspace.root}（点击复制）` : workspace.root}
          onClick={copyRoot}
        >
          {workspace.root}
        </span>
      </SidebarRow>
    </li>
  )
}

export interface WorkspaceHierarchyEntry {
  workspace: WorkspaceInfo
  depth: number
}

/**
 * 在同一设备组内推导目录的直接父子层次关系：
 * 每个目录挂在「严格包含它且路径最长」的祖先目录下，保持同级原有顺序。
 */
export function flattenWorkspaceHierarchy(items: WorkspaceInfo[]): WorkspaceHierarchyEntry[] {
  const parsed = items.map((workspace) => {
    try {
      return { workspace, loc: parse(workspace.root) }
    } catch {
      return { workspace, loc: null as Location | null }
    }
  })

  const parentOfIndex = new Array<number>(parsed.length).fill(-1)
  for (let i = 0; i < parsed.length; i += 1) {
    const child = parsed[i]!.loc
    if (!child) continue
    let bestParent = -1
    let bestLength = -1
    for (let j = 0; j < parsed.length; j += 1) {
      if (i === j) continue
      const candidate = parsed[j]!.loc
      if (!candidate) continue
      if (!sameDevice(candidate, child) || !isWithin(candidate, child) || equals(candidate, child)) continue
      if (candidate.path.length > bestLength) {
        bestLength = candidate.path.length
        bestParent = j
      }
    }
    parentOfIndex[i] = bestParent
  }

  const childrenByParent = new Map<number, number[]>()
  const roots: number[] = []
  for (let i = 0; i < parsed.length; i += 1) {
    const parent = parentOfIndex[i]!
    if (parent === -1) {
      roots.push(i)
    } else {
      const list = childrenByParent.get(parent) ?? []
      list.push(i)
      childrenByParent.set(parent, list)
    }
  }

  const result: WorkspaceHierarchyEntry[] = []
  const visit = (index: number, depth: number): void => {
    result.push({ workspace: parsed[index]!.workspace, depth })
    const children = childrenByParent.get(index)
    if (!children) return
    for (const childIndex of children) {
      visit(childIndex, depth + 1)
    }
  }
  for (const rootIndex of roots) {
    visit(rootIndex, 0)
  }
  return result
}

interface WorkspaceGroup {
  /** 分组键：本机为 `''`，远程为设备名。 */
  key: string
  /** 组标题：本机「本机」，远程就是设备名。 */
  title: string
  items: WorkspaceHierarchyEntry[]
}

/** 按设备分组：本机在最前，其余按设备名码位序（设备名限定 ASCII，code unit 序即码位序）。 */
function groupWorkspaces(workspaces: WorkspaceInfo[]): WorkspaceGroup[] {
  const groups = new Map<string, { key: string; title: string; items: WorkspaceInfo[] }>()
  for (const workspace of workspaces) {
    const device = deviceOfRoot(workspace.root)
    const key = device ?? ''
    const group = groups.get(key) ?? { key, title: device ?? '本机', items: [] }
    group.items.push(workspace)
    groups.set(key, group)
  }
  return [...groups.values()]
    .sort((left, right) => {
      if (left.key === right.key) return 0
      if (left.key === '') return -1
      if (right.key === '') return 1
      return left.key < right.key ? -1 : 1
    })
    .map((group) => ({
      key: group.key,
      title: group.title,
      items: flattenWorkspaceHierarchy(group.items),
    }))
}

interface WorkspaceListProps {
  onRemove: (workspaceId: string, wasActive: boolean) => void
  /** 停靠在右侧常驻栏时列表在最右，展开/收起箭头跟着换向。 */
  dock?: 'left' | 'right'
  /** 折叠 rail 由宿主（standalone 或窄右侧栏）控制；缺省不渲染。 */
  collapsed?: boolean
  onExpand?: () => void
  onCollapse?: () => void
}

/** 一级侧栏：按设备分组的目录列表。头部添加目录与设备管理，行右键重命名/说明/移除。 */
export function WorkspaceList({ onRemove, dock = 'left', collapsed, onExpand, onCollapse }: WorkspaceListProps) {
  // 列表在面板右侧时，展开出现的新内容在左边，收起方向在右边，箭头随之反向。
  const ExpandIcon = dock === 'right' ? ChevronsLeft : ChevronsRight
  const CollapseIcon = dock === 'right' ? ChevronsRight : ChevronsLeft
  const workspaces = useTreeStore((state) => state.workspaces)
  const pinnedWorkspaces = useMemo(() => workspaces.filter((workspace) => !workspace.ephemeral), [workspaces])
  const activeWorkspaceId = useTreeStore((state) => state.activeWorkspaceId)
  const [dialog, setDialog] = useState<'add' | 'devices' | null>(null)
  const { menu, menuContainer, openMenu, closeMenu } = useContextMenuState()
  const active = pinnedWorkspaces.find((workspace) => workspace.id === activeWorkspaceId)
  const groups = groupWorkspaces(pinnedWorkspaces)

  if (collapsed) {
    // 折叠 rail：书脊式竖排选中目录名（todo-web 同款），点击展开。
    return (
      <div className="wsx-wslist-collapsed">
        <button type="button" className="wsx-rail-toggle" title="展开目录列表" aria-label="展开目录列表" onClick={onExpand}>
          <ExpandIcon size={12} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="wsx-wslist-spine"
          title={active ? itemSummary(active) : '未选择目录'}
          aria-label={active ? `${itemSummary(active)}。展开目录列表` : '展开目录列表'}
          onClick={onExpand}
        >
          {active?.label ?? '未选择'}
        </button>
      </div>
    )
  }

  return (
    <aside
      {...region('workspace-list')}
      className="wsx-wslist"
      onContextMenu={(event) => {
        // 条目自己处理右键；空白处打开添加目录对话框。
        event.preventDefault()
        setDialog('add')
      }}
    >
      <div className="wsx-wslist-head">
        <span className="wsx-wslist-title">目录</span>
        <span className="wsx-wslist-head-actions">
          <button
            type="button"
            className="wsx-wslist-add"
            title="添加目录"
            aria-label="添加目录"
            onClick={() => setDialog('add')}
          >
            <Plus size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="wsx-wslist-add"
            title="设备"
            aria-label="设备"
            onClick={() => setDialog('devices')}
          >
            <Laptop size={12} aria-hidden="true" />
          </button>
          {onCollapse ? (
            <button
              type="button"
              className="wsx-wslist-add"
              title="收起目录列表"
              aria-label="收起目录列表"
              onClick={onCollapse}
            >
              <CollapseIcon size={12} aria-hidden="true" />
            </button>
          ) : null}
        </span>
      </div>
      <ul className="wsx-wslist-items">
        {groups.map((group) => (
          <Fragment key={group.key}>
            <li className="wsx-wslist-title wsx-wslist-group-title">{group.title}</li>
            {group.items.map(({ workspace, depth }) => (
              <WorkspaceItem
                key={workspace.id}
                workspace={workspace}
                active={workspace.id === activeWorkspaceId}
                depth={depth}
                openMenu={openMenu}
                onRemove={onRemove}
              />
            ))}
          </Fragment>
        ))}
      </ul>
      {dialog === 'add' ? <AddDirectoryDialog onClose={() => setDialog(null)} /> : null}
      {dialog === 'devices' ? <DevicesDialog open onClose={() => setDialog(null)} /> : null}
      <ContextMenu state={menu} onClose={closeMenu} container={menuContainer} />
    </aside>
  )
}
