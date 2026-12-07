import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import type { Task } from '@/api/types'
import { TodoHostProvider } from '@/module'
import { useTodoStore } from '@/store/todo-store'
import { TaskTree } from './TaskTree'

vi.mock('@/api/client', () => ({
  listProjects: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(),
  deleteProject: vi.fn(),
  listTasks: vi.fn(),
  createTask: vi.fn(),
  updateTask: vi.fn(),
  deleteTask: vi.fn(),
  listDailyCounts: vi.fn(),
  getStats: vi.fn(),
}))

function makeTask(partial: Partial<Task> & { id: string; title: string }): Task {
  return {
    creator: 'human',
    status: 'pending',
    priority: 'medium',
    project_id: 'p1',
    parent_id: null,
    pre_id: null,
    tags: [],
    artifacts: [],
    created_at: '2026-12-07T09:00:00Z',
    updated_at: '2026-12-07T09:00:00Z',
    started_at: null,
    finished_at: null,
    ...partial,
  }
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe('TaskTree collapse/expand', () => {
  it('toggles subtask visibility without opening task detail and persists collapsed state', () => {
    const openTask = vi.fn()
    useTodoStore.setState({
      projects: [
        {
          id: 'p1',
          name: 'Alpha',
          created_at: '2026-12-01T09:00:00Z',
          description: null,
          path: null,
          task_count: { pending: 3, in_progress: 0, done: 0 },
          total_time_minutes: 0,
        },
      ],
      graphTasks: [
        makeTask({ id: 't-parent', title: '父任务' }),
        makeTask({ id: 't-child-1', title: '子任务一', parent_id: 't-parent' }),
        makeTask({ id: 't-grandchild', title: '孙任务', parent_id: 't-child-1' }),
      ],
      treeDayFilter: ['2026-12-07'],
      graphLoading: false,
      selectedProjectId: 'p1',
      openTask,
    })

    const view = render(
      <TodoHostProvider host={{}}>
        <TaskTree showCompleted={false} />
      </TodoHostProvider>,
    )

    expect(view.getByText('子任务一')).toBeTruthy()
    expect(view.getByText('孙任务')).toBeTruthy()

    // 先折叠子任务一（孙任务隐藏，子任务一仍在）
    const childCollapseBtn = view.getAllByRole('button', { name: '收起子任务' })[0]!
    fireEvent.click(childCollapseBtn)
    expect(view.queryByText('孙任务')).toBeNull()
    expect(view.getByText('子任务一')).toBeTruthy()
    expect(openTask).not.toHaveBeenCalled()

    // 再折叠父任务（子任务一也隐藏，按钮显示数量 1）
    const parentCollapseBtn = view.getByRole('button', { name: '收起子任务' })
    fireEvent.click(parentCollapseBtn)
    expect(view.queryByText('子任务一')).toBeNull()
    expect(view.getByRole('button', { name: '展开 1 个子任务' }).getAttribute('aria-expanded')).toBe('false')
    expect(JSON.parse(localStorage.getItem('todo-web.tree-collapsed-ids') ?? '[]')).toEqual([
      't-child-1',
      't-parent',
    ])

    // 重新挂载后保持折叠状态
    cleanup()
    const remounted = render(
      <TodoHostProvider host={{}}>
        <TaskTree showCompleted={false} />
      </TodoHostProvider>,
    )
    expect(remounted.queryByText('子任务一')).toBeNull()

    // 点击展开父任务，子任务一恢复显示（孙任务仍保持各自折叠状态）
    fireEvent.click(remounted.getByRole('button', { name: '展开 1 个子任务' }))
    expect(remounted.getByText('子任务一')).toBeTruthy()
    expect(remounted.queryByText('孙任务')).toBeNull()
  })
})
