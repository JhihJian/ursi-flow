import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import type { Task, TaskStatus } from '@/api/types'
import { STATUS_LABELS } from '@/lib/format'
import { STATUS_ORDER, nextStatuses, requiredInput } from '@/lib/task-status'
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
        className="graph-status-menu"
        role="menu"
        aria-label="切换任务状态"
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
              className={cx('graph-status-item', current && 'is-current')}
              disabled={disabled}
              onClick={() => {
                if (current) onClose()
                else onPick(status)
              }}
            >
              <StatusIcon status={status} />
              <span>{STATUS_LABELS[status]}</span>
              {current ? <span className="graph-status-check">✓</span> : null}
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
  onOpenTask,
  onOpenStatusMenu,
  onContextMenu,
}: {
  nodes: TreeNode[]
  depth: number
  selectedId: string | null
  onOpenTask: (task: Task) => void
  onOpenStatusMenu: (task: Task, event: ReactMouseEvent<HTMLButtonElement>) => void
  onContextMenu: (task: Task, event: ReactMouseEvent<HTMLDivElement>) => void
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
  }, [nodes])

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

      {nodes.map((node) => {
        const { task, children, externalPredecessor } = node
        const selected = selectedId === task.id
        const hasChildren = children.length > 0
        return (
          <div key={task.id} className="tree-node-branch">
            {hasChildren ? (
              <div className="tree-subtask-block">
                <div className="tree-subtask-region">
                  <TreeNodeList
                    nodes={children}
                    depth={depth + 1}
                    selectedId={selectedId}
                    onOpenTask={onOpenTask}
                    onOpenStatusMenu={onOpenStatusMenu}
                    onContextMenu={onContextMenu}
                  />
                </div>
                <div className="tree-subtask-connector" aria-hidden="true" />
              </div>
            ) : null}

            <div
              data-tree-task-id={task.id}
              className={cx(
                'tree-node-row',
                `status-${task.status}`,
                depth > 0 && 'is-subtask',
                selected && 'is-selected',
              )}
              onClick={() => onOpenTask(task)}
              onContextMenu={(event) => onContextMenu(task, event)}
            >
              <button
                ref={registerIcon(task.id)}
                type="button"
                className={cx('tree-node-icon', depth > 0 && 'is-subtask')}
                title={`${STATUS_LABELS[task.status]} · 点击切换状态`}
                aria-label={`状态: ${STATUS_LABELS[task.status]}`}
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
  const selectProject = useTodoStore((state) => state.selectProject)
  const openTask = useTodoStore((state) => state.openTask)
  const openNewTaskInProject = useTodoStore((state) => state.openNewTaskInProject)
  const openNewTaskUnder = useTodoStore((state) => state.openNewTaskUnder)
  const setTaskParent = useTodoStore((state) => state.setTaskParent)
  const setTaskPredecessor = useTodoStore((state) => state.setTaskPredecessor)
  const setTaskStatus = useTodoStore((state) => state.setTaskStatus)
  const removeTask = useTodoStore((state) => state.removeTask)
  const requestText = useTodoStore((state) => state.requestText)
  const selectedId = useTodoStore((state) =>
    state.detail?.mode === 'view' ? state.detail.task.id : null,
  )

  const [menu, setMenu] = useState<MenuState | null>(null)
  const [statusMenu, setStatusMenu] = useState<{ task: Task; x: number; y: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const menuContainer = useMenuContainer()

  const lanes = useMemo<TreeLane[]>(
    () => buildTaskTree(projects, tasks, { showCompleted }),
    [projects, tasks, showCompleted],
  )

  const openAt = (clientX: number, clientY: number, items: MenuItem[], heading?: string) => {
    const point = toContainerPoint(menuContainer, clientX, clientY)
    if (!point) return
    setMenu({ ...point, items, heading })
  }

  const handleOpenStatusMenu = (task: Task, event: ReactMouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    setStatusMenu({ task, x: rect.left, y: rect.bottom + 4 })
  }

  const handlePickStatus = async (task: Task, next: TaskStatus) => {
    setStatusMenu(null)
    setError(null)
    const need = requiredInput(next)
    let input: { result?: string; blockedReason?: string } | undefined
    if (need === 'result') {
      const result = await requestText({
        title: `完成「${task.title}」`,
        label: '结果',
        confirmLabel: '完成',
        placeholder: '填写完成结果',
        multiline: true,
        requiredMessage: '完成任务必须填写结果',
      })
      if (result === null) return
      input = { result }
    } else if (need === 'blocked_reason') {
      const blockedReason = await requestText({
        title: `阻塞「${task.title}」`,
        label: '原因',
        confirmLabel: '确认阻塞',
        placeholder: '填写阻塞原因',
        multiline: true,
        requiredMessage: '阻塞任务必须填写原因',
      })
      if (blockedReason === null) return
      input = { blockedReason }
    }
    try {
      await setTaskStatus(task.id, next, input)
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
    return <div className="empty-state">No projects</div>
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
                    onOpenTask={openTask}
                    onOpenStatusMenu={handleOpenStatusMenu}
                    onContextMenu={handleTaskContextMenu}
                  />
                )}
              </div>
            </div>
          )
        })}
      </div>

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
