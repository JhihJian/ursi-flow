import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import type { Task, TaskStatus } from '@/api/types'
import { formatDayDividerLabel, localDateKey, STATUS_LABELS } from '@/lib/format'
import { STATUS_ORDER, nextStatuses } from '@/lib/task-status'
import { buildTaskTree, type TreeLane, type TreeNode } from '@/lib/task-tree'
import { cx, errorMessage } from '@/lib/ui'
import { useTodoStore } from '@/store/todo-store'
import { ContextMenu, type MenuItem, type MenuState } from '@ursi/sidebar'
import { toContainerPoint, useMenuContainer } from './menu-container'
import { StatusIcon } from './StatusIcon'

interface IconPoint {
  cx: number
  cy: number
  r: number
}

interface SpineLine {
  key: string
  d: string
  kind: 'default' | 'pre'
}

type TreeDrag =
  | {
      mode: 'parent'
      sourceId: string
      sourceTitle: string
      startX: number
      startY: number
      pointerX: number
      pointerY: number
      active: boolean
      targetId: string | null
    }
  | {
      mode: 'pre'
      sourceId: string
      startX: number
      startY: number
      originX: number
      originY: number
      pointerX: number
      pointerY: number
      active: boolean
      targetId: string | null
    }

const DRAG_THRESHOLD = 6
const CLICK_SUPPRESS_MS = 300
const TREE_COLLAPSED_KEY = 'todo-web.tree-collapsed-ids'

function readCollapsedIds(): Set<string> {
  try {
    const raw = localStorage.getItem(TREE_COLLAPSED_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((id): id is string => typeof id === 'string'))
    }
  } catch {
    // 忽略本地存储读取异常，回退为默认全部展开。
  }
  return new Set()
}

function writeCollapsedIds(ids: Set<string>) {
  try {
    localStorage.setItem(TREE_COLLAPSED_KEY, JSON.stringify([...ids]))
  } catch {
    // 忽略本地存储写入异常。
  }
}

function hitTestTaskId(clientX: number, clientY: number, sourceId: string): string | null {
  const el = document.elementFromPoint(clientX, clientY)
  const row = el?.closest<HTMLElement>('[data-tree-task-id]')
  const id = row?.dataset.treeTaskId ?? null
  return id && id !== sourceId ? id : null
}

const QUICK_STATUS_LABELS: Record<TaskStatus, string> = {
  pending: '待办',
  in_progress: '进行中',
  done: '完成',
}

function StatusPopover({
  task,
  x,
  y,
  onPick,
  onClose,
}: {
  task: Task
  x: number
  y: number
  onPick: (status: TaskStatus) => void
  onClose: () => void
}) {
  const allowed = new Set(nextStatuses(task.status))

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return (
    <div
      className="graph-status-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div
        className="tree-status-pill"
        role="menu"
        aria-label="快速切换任务状态"
        style={{ left: x, top: y }}
      >
        {STATUS_ORDER.map((status) => {
          const current = status === task.status
          const disabled = !current && !allowed.has(status)
          return (
            <button
              key={status}
              type="button"
              role="menuitem"
              className={cx('tree-status-pill-item', current && 'is-current')}
              disabled={disabled}
              title={
                current
                  ? `当前状态：${QUICK_STATUS_LABELS[status]}`
                  : disabled
                    ? `不能从${QUICK_STATUS_LABELS[task.status]}直接切换到${QUICK_STATUS_LABELS[status]}`
                    : `切换为${QUICK_STATUS_LABELS[status]}`
              }
              onClick={() => {
                if (current) onClose()
                else onPick(status)
              }}
            >
              <StatusIcon status={status} size={13} />
              <span>{QUICK_STATUS_LABELS[status]}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function TreeNodeList({
  nodes,
  depth,
  selectedId,
  drag,
  collapsedIds,
  onToggleCollapse,
  onOpenTask,
  onOpenStatusMenu,
  onContextMenu,
  onStartParentDrag,
  onStartPreDrag,
}: {
  nodes: TreeNode[]
  depth: number
  selectedId: string | null
  drag: TreeDrag | null
  collapsedIds: Set<string>
  onToggleCollapse: (taskId: string) => void
  onOpenTask: (task: Task) => void
  onOpenStatusMenu: (task: Task, event: ReactMouseEvent<HTMLButtonElement>) => void
  onContextMenu: (task: Task, event: ReactMouseEvent<HTMLDivElement>) => void
  onStartParentDrag: (task: Task, event: ReactPointerEvent<HTMLDivElement>) => void
  onStartPreDrag: (task: Task, event: ReactPointerEvent<HTMLButtonElement>) => void
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const iconRefs = useRef(new Map<string, HTMLButtonElement>())
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [points, setPoints] = useState<Record<string, IconPoint>>({})
  const markerId = useId()

  const registerIcon = useCallback((id: string) => {
    return (el: HTMLButtonElement | null) => {
      if (el) iconRefs.current.set(id, el)
      else iconRefs.current.delete(id)
    }
  }, [])

  const measure = useCallback(() => {
    const container = listRef.current
    if (!container) return
    const rect = container.getBoundingClientRect()
    const nextPoints: Record<string, IconPoint> = {}
    for (const node of nodes) {
      const el = iconRefs.current.get(node.task.id)
      if (!el) continue
      const r = el.getBoundingClientRect()
      nextPoints[node.task.id] = {
        cx: r.left - rect.left + r.width / 2,
        cy: r.top - rect.top + r.height / 2,
        r: Math.max(r.width, r.height) / 2,
      }
    }
    setSize({ width: container.clientWidth, height: container.clientHeight })
    setPoints(nextPoints)
  }, [nodes, collapsedIds])

  useLayoutEffect(() => {
    measure()
    const container = listRef.current
    if (!container || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measure())
    observer.observe(container)
    return () => observer.disconnect()
  }, [measure])

  const lines = useMemo<SpineLine[]>(() => {
    const result: SpineLine[] = []
    const indexById = new Map(nodes.map((node, index) => [node.task.id, index]))

    // 默认按创建顺序用灰色虚线连接相邻兄弟；若恰好也是相邻前置关系，则让位给黑色实线。
    for (let i = 1; i < nodes.length; i++) {
      const prev = nodes[i - 1]!
      const curr = nodes[i]!
      if (curr.predecessorId === prev.task.id) continue
      const p1 = points[prev.task.id]
      const p2 = points[curr.task.id]
      if (!p1 || !p2) continue
      const y1 = p1.cy + p1.r + 2
      const y2 = p2.cy - p2.r - 2
      if (y2 <= y1) continue
      result.push({
        key: `seq-${prev.task.id}-${curr.task.id}`,
        d: `M ${p1.cx} ${y1} L ${p2.cx} ${y2}`,
        kind: 'default',
      })
    }

    // 前置关系（pre_id）用黑色实线连接，前置节点在上。
    for (let i = 0; i < nodes.length; i++) {
      const curr = nodes[i]!
      if (!curr.predecessorId) continue
      const preIndex = indexById.get(curr.predecessorId)
      if (preIndex === undefined) continue
      const p1 = points[curr.predecessorId]
      const p2 = points[curr.task.id]
      if (!p1 || !p2) continue

      if (preIndex === i - 1) {
        const y1 = p1.cy + p1.r + 2
        const y2 = p2.cy - p2.r - 2
        if (y2 > y1) {
          result.push({
            key: `pre-${curr.predecessorId}-${curr.task.id}`,
            d: `M ${p1.cx} ${y1} L ${p2.cx} ${y2}`,
            kind: 'pre',
          })
        }
      } else {
        // 非相邻的前置依赖从主轴左侧绕行，避免穿过中间节点图标。
        const x1 = p1.cx - p1.r - 1
        const x2 = p2.cx - p2.r - 2
        const detourX = Math.max(2, Math.min(p1.cx, p2.cx) - 12)
        result.push({
          key: `pre-${curr.predecessorId}-${curr.task.id}`,
          d: `M ${x1} ${p1.cy} C ${detourX} ${p1.cy}, ${detourX} ${p2.cy}, ${x2} ${p2.cy}`,
          kind: 'pre',
        })
      }
    }

    return result
  }, [nodes, points])

  const iconSize = depth === 0 ? 15 : 11

  return (
    <div
      ref={listRef}
      className={cx('tree-node-list', depth > 0 && 'is-subtasks')}
    >
      {size.width > 0 && size.height > 0 && lines.length > 0 ? (
        <svg
          className="tree-spine-svg"
          width={size.width}
          height={size.height}
          aria-hidden="true"
        >
          <defs>
            <marker
              id={markerId}
              viewBox="0 0 8 8"
              refX="6"
              refY="4"
              markerWidth="5"
              markerHeight="5"
              orient="auto"
            >
              <path d="M 1 1.5 L 6.5 4 L 1 6.5 z" className="tree-pre-arrow" />
            </marker>
          </defs>
          {lines.map((line) => (
            <path
              key={line.key}
              d={line.d}
              className={line.kind === 'pre' ? 'tree-line-pre' : 'tree-line-default'}
              markerEnd={line.kind === 'pre' ? `url(#${markerId})` : undefined}
            />
          ))}
        </svg>
      ) : null}

      {nodes.map((node, index) => {
        const { task, children, externalPredecessor } = node
        const selected = selectedId === task.id
        const hasChildren = children.length > 0
        const isCollapsed = hasChildren && collapsedIds.has(task.id)
        const isDraggingSource = Boolean(drag?.active && drag.sourceId === task.id)
        const isDropParent = Boolean(
          drag?.active && drag.mode === 'parent' && drag.targetId === task.id,
        )
        const isDropPre = Boolean(
          drag?.active && drag.mode === 'pre' && drag.targetId === task.id,
        )
        const dateKey = depth === 0 ? localDateKey(task.created_at) : null
        const prevDateKey =
          depth === 0 && index > 0 ? localDateKey(nodes[index - 1]!.task.created_at) : null
        const showDateDivider = depth === 0 && dateKey !== null && dateKey !== prevDateKey

        const rowElement = (
          <div
            data-tree-task-id={task.id}
            className={cx(
              'tree-node-row',
              `status-${task.status}`,
              depth > 0 && 'is-subtask',
              hasChildren && 'is-parent',
              isCollapsed && 'is-collapsed',
              selected && 'is-selected',
              isDraggingSource && 'is-dragging',
              isDropParent && 'is-drop-parent-target',
              isDropPre && 'is-drop-pre-target',
            )}
            onPointerDown={(event) => onStartParentDrag(task, event)}
            onClick={() => onOpenTask(task)}
            onContextMenu={(event) => onContextMenu(task, event)}
          >
            <button
              ref={registerIcon(task.id)}
              type="button"
              className={cx('tree-node-icon', depth > 0 && 'is-subtask')}
              title={`${STATUS_LABELS[task.status]} · 点击切换状态 · 拖拽连到后置任务`}
              aria-label={`状态: ${STATUS_LABELS[task.status]}`}
              onPointerDown={(event) => onStartPreDrag(task, event)}
              onClick={(event) => {
                event.stopPropagation()
                onOpenStatusMenu(task, event)
              }}
            >
              <StatusIcon status={task.status} size={iconSize} />
            </button>
            <span className="tree-node-content">
              <span className="tree-node-title" title={task.title}>
                {task.title}
              </span>
              {externalPredecessor ? (
                <span
                  className="tree-node-ext-pre"
                  title={`前置任务：${externalPredecessor.title}`}
                >
                  ← {externalPredecessor.title}
                </span>
              ) : null}
            </span>
            {hasChildren ? (
              <button
                type="button"
                className={cx('tree-node-collapse', isCollapsed && 'is-collapsed')}
                aria-expanded={!isCollapsed}
                aria-label={isCollapsed ? `展开 ${children.length} 个子任务` : '收起子任务'}
                title={isCollapsed ? `展开 ${children.length} 个子任务` : '收起子任务'}
                onClick={(event) => {
                  event.stopPropagation()
                  onToggleCollapse(task.id)
                }}
              >
                <span aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
                {isCollapsed ? <span>{children.length}</span> : null}
              </button>
            ) : null}
          </div>
        )

        if (!hasChildren || isCollapsed) {
          return (
            <div key={task.id} className="tree-node-branch">
              {showDateDivider && dateKey ? (
                <div className="tree-date-divider" aria-label={`日期 ${dateKey}`}>
                  <span className="tree-date-divider-line" />
                  <span className="tree-date-divider-label">{formatDayDividerLabel(dateKey)}</span>
                </div>
              ) : null}
              {rowElement}
            </div>
          )
        }

        return (
          <div key={task.id} className="tree-node-branch">
            {showDateDivider && dateKey ? (
              <div className="tree-date-divider" aria-label={`日期 ${dateKey}`}>
                <span className="tree-date-divider-line" />
                <span className="tree-date-divider-label">{formatDayDividerLabel(dateKey)}</span>
              </div>
            ) : null}
            <div className="tree-family-region">
              <div className="tree-subtask-list">
                <TreeNodeList
                  nodes={children}
                  depth={depth + 1}
                  selectedId={selectedId}
                  drag={drag}
                  collapsedIds={collapsedIds}
                  onToggleCollapse={onToggleCollapse}
                  onOpenTask={onOpenTask}
                  onOpenStatusMenu={onOpenStatusMenu}
                  onContextMenu={onContextMenu}
                  onStartParentDrag={onStartParentDrag}
                  onStartPreDrag={onStartPreDrag}
                />
              </div>
              {rowElement}
            </div>
          </div>
        )
      })}
    </div>
  )
}

export function TaskTree({ showCompleted }: { showCompleted: boolean }) {
  const projects = useTodoStore((state) => state.projects)
  const tasks = useTodoStore((state) => state.graphTasks)
  const loading = useTodoStore((state) => state.graphLoading)
  const selectedProjectId = useTodoStore((state) => state.selectedProjectId)
  const treeDayFilter = useTodoStore((state) => state.treeDayFilter)
  const selectProject = useTodoStore((state) => state.selectProject)
  const openTask = useTodoStore((state) => state.openTask)
  const openNewTaskInProject = useTodoStore((state) => state.openNewTaskInProject)
  const openNewTaskUnder = useTodoStore((state) => state.openNewTaskUnder)
  const setTaskParent = useTodoStore((state) => state.setTaskParent)
  const setTaskProject = useTodoStore((state) => state.setTaskProject)
  const setTaskPredecessor = useTodoStore((state) => state.setTaskPredecessor)
  const setTaskStatus = useTodoStore((state) => state.setTaskStatus)
  const removeTask = useTodoStore((state) => state.removeTask)
  const selectedId = useTodoStore((state) =>
    state.detail?.mode === 'view' ? state.detail.task.id : null,
  )

  const [menu, setMenu] = useState<MenuState | null>(null)
  const [statusMenu, setStatusMenu] = useState<{ task: Task; x: number; y: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [drag, setDrag] = useState<TreeDrag | null>(null)
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => readCollapsedIds())
  const dragRef = useRef<TreeDrag | null>(null)
  const suppressClickUntilRef = useRef(0)
  const dragMarkerId = useId()
  const menuContainer = useMenuContainer()

  const toggleCollapse = useCallback((taskId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev)
      if (next.has(taskId)) next.delete(taskId)
      else next.add(taskId)
      writeCollapsedIds(next)
      return next
    })
  }, [])

  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks])
  const lanes = useMemo<TreeLane[]>(
    () =>
      buildTaskTree(projects, tasks, {
        showCompleted,
        dates: treeDayFilter,
        selectedProjectId,
      }),
    [projects, tasks, showCompleted, treeDayFilter, selectedProjectId],
  )

  const openAt = (clientX: number, clientY: number, items: MenuItem[], heading?: string) => {
    const point = toContainerPoint(menuContainer, clientX, clientY)
    if (!point) return
    setMenu({ ...point, items, heading })
  }

  useEffect(() => {
    const handleMove = (event: PointerEvent) => {
      const current = dragRef.current
      if (!current) return
      const moved =
        Math.hypot(event.clientX - current.startX, event.clientY - current.startY) >= DRAG_THRESHOLD
      const active = current.active || moved
      if (!active) return
      const targetId = hitTestTaskId(event.clientX, event.clientY, current.sourceId)
      const next: TreeDrag = {
        ...current,
        active: true,
        pointerX: event.clientX,
        pointerY: event.clientY,
        targetId,
      }
      dragRef.current = next
      setDrag(next)
    }

    const handleUp = () => {
      const current = dragRef.current
      if (!current) return
      dragRef.current = null
      setDrag(null)
      if (!current.active) return

      suppressClickUntilRef.current = Date.now() + CLICK_SUPPRESS_MS
      const { targetId, sourceId, mode } = current
      if (!targetId || targetId === sourceId) return

      setError(null)
      if (mode === 'pre') {
        void setTaskPredecessor(targetId, sourceId).catch((err) => setError(errorMessage(err)))
      } else {
        const source = tasksById.get(sourceId)
        const target = tasksById.get(targetId)
        if (!source || !target) return
        const op =
          (source.project_id ?? null) !== (target.project_id ?? null)
            ? setTaskProject(sourceId, target.project_id ?? null, targetId)
            : setTaskParent(sourceId, targetId)
        setCollapsedIds((prev) => {
          if (!prev.has(targetId)) return prev
          const next = new Set(prev)
          next.delete(targetId)
          writeCollapsedIds(next)
          return next
        })
        void op.catch((err) => setError(errorMessage(err)))
      }
    }

    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleUp)
    window.addEventListener('pointercancel', handleUp)
    return () => {
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
      window.removeEventListener('pointercancel', handleUp)
    }
  }, [setTaskParent, setTaskPredecessor, setTaskProject, tasksById])

  const handleStartParentDrag = (task: Task, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    if ((event.target as HTMLElement).closest('button')) return
    const next: TreeDrag = {
      mode: 'parent',
      sourceId: task.id,
      sourceTitle: task.title,
      startX: event.clientX,
      startY: event.clientY,
      pointerX: event.clientX,
      pointerY: event.clientY,
      active: false,
      targetId: null,
    }
    dragRef.current = next
  }

  const handleStartPreDrag = (task: Task, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    const next: TreeDrag = {
      mode: 'pre',
      sourceId: task.id,
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left + rect.width / 2,
      originY: rect.top + rect.height / 2,
      pointerX: event.clientX,
      pointerY: event.clientY,
      active: false,
      targetId: null,
    }
    dragRef.current = next
  }

  const handleOpenTask = (task: Task) => {
    if (Date.now() < suppressClickUntilRef.current) return
    openTask(task)
  }

  const handleOpenStatusMenu = (task: Task, event: ReactMouseEvent<HTMLButtonElement>) => {
    if (Date.now() < suppressClickUntilRef.current) return
    const rect = event.currentTarget.getBoundingClientRect()
    setStatusMenu({ task, x: rect.left, y: rect.bottom + 4 })
  }

  const handlePickStatus = async (task: Task, next: TaskStatus) => {
    setStatusMenu(null)
    setError(null)
    try {
      await setTaskStatus(task.id, next)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  const handleTaskContextMenu = (task: Task, event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const items: MenuItem[] = [
      { label: 'new subtask', onSelect: () => openNewTaskUnder(task.id) },
    ]
    if (task.parent_id) {
      items.push({
        label: 'remove parent',
        onSelect: () => {
          setError(null)
          void setTaskParent(task.id, null).catch((err) => setError(errorMessage(err)))
        },
      })
    }
    if (task.pre_id) {
      items.push({
        label: 'remove predecessor',
        onSelect: () => {
          setError(null)
          void setTaskPredecessor(task.id, null).catch((err) => setError(errorMessage(err)))
        },
      })
    }
    items.push({
      label: 'delete task',
      danger: true,
      onSelect: () => {
        const confirmItems: MenuItem[] = [
          {
            label: 'delete task',
            danger: true,
            onSelect: () => {
              setError(null)
              void removeTask(task.id).catch((err) => setError(errorMessage(err)))
            },
          },
          { label: 'cancel', onSelect: () => {} },
        ]
        const rect = document
          .querySelector(`[data-tree-task-id="${task.id}"]`)
          ?.getBoundingClientRect()
        openAt(
          rect?.left ?? event.clientX,
          (rect?.bottom ?? event.clientY) + 4,
          confirmItems,
          `Delete "${task.title}"?`,
        )
      },
    })
    openAt(event.clientX, event.clientY, items)
  }

  if (loading && tasks.length === 0) {
    return <div className="empty-state">Loading...</div>
  }

  if (lanes.length === 0) {
    return (
      <div className="empty-state">
        {projects.length === 0 ? 'No projects' : 'No tasks'}
      </div>
    )
  }

  return (
    <div className="task-tree-root">
      {error ? (
        <div className="tree-error-banner" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="关闭错误提示">
            ×
          </button>
        </div>
      ) : null}

      <div className="task-tree-viewport">
        {lanes.map((lane) => {
          const isActiveProject = lane.projectId !== null && lane.projectId === selectedProjectId
          return (
            <div
              key={lane.id}
              className={cx('tree-lane', isActiveProject && 'is-active-project')}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
                openAt(event.clientX, event.clientY, [
                  {
                    label: 'new task',
                    onSelect: () => openNewTaskInProject(lane.projectId),
                  },
                ])
              }}
            >
              <div
                className="tree-lane-header"
                title={lane.description || lane.name}
                onClick={() => {
                  if (lane.projectId) void selectProject(lane.projectId)
                }}
              >
                <span className="tree-lane-title">{lane.name}</span>
                <span className="tree-lane-count">{lane.activeCount}</span>
                <button
                  type="button"
                  className="tree-lane-add"
                  title="在此项目下新建任务"
                  aria-label={`在 ${lane.name} 下新建任务`}
                  onClick={(event) => {
                    event.stopPropagation()
                    openNewTaskInProject(lane.projectId)
                  }}
                >
                  +
                </button>
              </div>

              <div className="tree-lane-body">
                {lane.nodes.length === 0 ? (
                  <div className="tree-lane-empty">暂无任务</div>
                ) : (
                  <TreeNodeList
                    nodes={lane.nodes}
                    depth={0}
                    selectedId={selectedId}
                    drag={drag}
                    collapsedIds={collapsedIds}
                    onToggleCollapse={toggleCollapse}
                    onOpenTask={handleOpenTask}
                    onOpenStatusMenu={handleOpenStatusMenu}
                    onContextMenu={handleTaskContextMenu}
                    onStartParentDrag={handleStartParentDrag}
                    onStartPreDrag={handleStartPreDrag}
                  />
                )}
              </div>
            </div>
          )
        })}
      </div>

      {drag?.active && drag.mode === 'pre' ? (
        <svg className="tree-drag-overlay" aria-hidden="true">
          <defs>
            <marker
              id={dragMarkerId}
              viewBox="0 0 8 8"
              refX="6"
              refY="4"
              markerWidth="6"
              markerHeight="6"
              orient="auto"
            >
              <path d="M 1 1.5 L 6.5 4 L 1 6.5 z" className="tree-pre-arrow" />
            </marker>
          </defs>
          <line
            x1={drag.originX}
            y1={drag.originY}
            x2={drag.pointerX}
            y2={drag.pointerY}
            className="tree-line-pre"
            markerEnd={`url(#${dragMarkerId})`}
          />
        </svg>
      ) : null}

      {drag?.active && drag.mode === 'parent' ? (
        <div
          className="tree-drag-ghost"
          style={{ left: drag.pointerX + 12, top: drag.pointerY + 12 }}
        >
          <span>{drag.sourceTitle}</span>
          <span className="tree-drag-ghost-hint">
            {drag.targetId ? '松开设为子任务' : '拖到目标任务上'}
          </span>
        </div>
      ) : null}

      {statusMenu ? (
        <StatusPopover
          task={statusMenu.task}
          x={statusMenu.x}
          y={statusMenu.y}
          onPick={(next) => void handlePickStatus(statusMenu.task, next)}
          onClose={() => setStatusMenu(null)}
        />
      ) : null}
      <ContextMenu state={menu} onClose={() => setMenu(null)} container={menuContainer} />
    </div>
  )
}
