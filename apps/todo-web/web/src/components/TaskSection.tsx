import { useMemo, useState } from 'react'
import type { Task } from '@/api/types'
import { region } from '@demand/react'
import { buildRecentDayCounts, prioritySymbol } from '@/lib/format'
import { cx } from '@/lib/ui'
import { useTodoStore } from '@/store/todo-store'
import { DayFilter } from './DayFilter'
import { TaskTree } from './TaskTree'

export function TaskSection() {
  const graphTasks = useTodoStore((state) => state.graphTasks)
  const treeDayFilter = useTodoStore((state) => state.treeDayFilter)
  const setTreeDayFilter = useTodoStore((state) => state.setTreeDayFilter)
  const toggleTreeDayFilter = useTodoStore((state) => state.toggleTreeDayFilter)
  const [showCompletedInTree, setShowCompletedInTree] = useState(true)

  const treeDayCounts = useMemo(() => buildRecentDayCounts(graphTasks, 7), [graphTasks])

  return (
    <section className="tasks-section is-tree" {...region('task-list')}>
      <div className="tasks-header">
        <DayFilter
          dayCounts={treeDayCounts}
          dayFilter={treeDayFilter}
          onSetDayFilter={setTreeDayFilter}
          onToggleDayFilter={toggleTreeDayFilter}
        />
        <div className="tasks-header-right">
          <button
            type="button"
            className="graph-reset"
            title="切换是否显示已完成任务"
            onClick={() => setShowCompletedInTree((prev) => !prev)}
          >
            {showCompletedInTree ? 'hide done' : 'show done'}
          </button>
        </div>
      </div>
      <TaskTree showCompleted={showCompletedInTree} />
    </section>
  )
}

export function TaskDragPreview({ task }: { task: Task }) {
  return (
    <div className="drag-preview">
      <span className={cx('drag-preview-priority', `priority-${task.priority}`)}>
        {prioritySymbol(task.priority)}
      </span>
      <span className="drag-preview-title">{task.title}</span>
    </div>
  )
}
