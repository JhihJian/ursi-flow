import { describe, expect, it } from 'vitest'
import type { ProjectStats, Task } from '@/api/types'
import { buildTaskTree } from './task-tree'

function makeProject(id: string, name: string, created_at: string): ProjectStats {
  return {
    id,
    name,
    created_at,
    description: null,
    path: null,
    updated_at: null,
    task_count: { pending: 0, in_progress: 0, done: 0 },
    total_time_minutes: 0,
  }
}

function makeTask(
  id: string,
  title: string,
  overrides: Partial<Task> = {},
): Task {
  return {
    id,
    title,
    creator: 'human',
    created_at: '2026-01-01T00:00:00Z',
    priority: 'medium',
    tags: [],
    status: 'pending',
    artifacts: [],
    project_id: 'p1',
    parent_id: null,
    pre_id: null,
    ...overrides,
  }
}

describe('buildTaskTree', () => {
  it('orders project swimlanes horizontally by creation time, omits empty projects, and appends unassigned when present', () => {
    const projects = [
      makeProject('p2', 'Second', '2026-01-02T00:00:00Z'),
      makeProject('p1', 'First', '2026-01-01T00:00:00Z'),
    ]
    const tasks = [
      makeTask('t1', 'In p1', { project_id: 'p1' }),
      makeTask('t2', 'Orphan', { project_id: null }),
    ]

    const lanes = buildTaskTree(projects, tasks)
    expect(lanes.map((lane) => lane.id)).toEqual(['p1', '__unassigned__'])
    expect(lanes[0]?.nodes.map((node) => node.task.id)).toEqual(['t1'])
    expect(lanes[1]?.nodes.map((node) => node.task.id)).toEqual(['t2'])
  })

  it('hides projects with no visible tasks after status or date filtering', () => {
    const projects = [
      makeProject('p1', 'Open', '2026-01-01T00:00:00Z'),
      makeProject('p2', 'Only Done', '2026-01-02T00:00:00Z'),
      makeProject('p3', 'Other Day', '2026-01-03T00:00:00Z'),
    ]
    const tasks = [
      makeTask('t1', 'Open today', {
        project_id: 'p1',
        created_at: '2026-01-03T10:00:00Z',
      }),
      makeTask('t2', 'Done today', {
        project_id: 'p2',
        status: 'done',
        created_at: '2026-01-03T10:00:00Z',
      }),
      makeTask('t3', 'Done earlier', {
        project_id: 'p3',
        status: 'done',
        created_at: '2026-01-01T10:00:00Z',
      }),
    ]

    const lanes = buildTaskTree(projects, tasks, {
      showCompleted: false,
      dates: ['2026-01-03'],
    })
    expect(lanes.map((lane) => lane.id)).toEqual(['p1'])
  })

  it('orders tasks by creation time by default', () => {
    const projects = [makeProject('p1', 'Main', '2026-01-01T00:00:00Z')]
    const tasks = [
      makeTask('t3', 'Third', { created_at: '2026-01-03T00:00:00Z' }),
      makeTask('t1', 'First', { created_at: '2026-01-01T00:00:00Z' }),
      makeTask('t2', 'Second', { created_at: '2026-01-02T00:00:00Z' }),
    ]

    const [lane] = buildTaskTree(projects, tasks)
    expect(lane?.nodes.map((node) => node.task.id)).toEqual(['t1', 't2', 't3'])
    expect(lane?.nodes.every((node) => node.predecessorId === null)).toBe(true)
  })

  it('places predecessor above dependent task even if created later', () => {
    const projects = [makeProject('p1', 'Main', '2026-01-01T00:00:00Z')]
    const tasks = [
      makeTask('t1', 'Later step', { created_at: '2026-01-01T00:00:00Z', pre_id: 't2' }),
      makeTask('t2', 'Prerequisite', { created_at: '2026-01-02T00:00:00Z' }),
      makeTask('t3', 'Independent', { created_at: '2026-01-03T00:00:00Z' }),
    ]

    const [lane] = buildTaskTree(projects, tasks)
    expect(lane?.nodes.map((node) => node.task.id)).toEqual(['t2', 't1', 't3'])
    expect(lane?.nodes[1]?.predecessorId).toBe('t2')
  })

  it('nests subtasks under their parent and orders subtasks by pre_id then creation time', () => {
    const projects = [makeProject('p1', 'Main', '2026-01-01T00:00:00Z')]
    const tasks = [
      makeTask('parent', 'Goal', { created_at: '2026-01-01T00:00:00Z' }),
      makeTask('s1', 'Sub 1', {
        created_at: '2026-01-02T00:00:00Z',
        parent_id: 'parent',
        pre_id: 's2',
      }),
      makeTask('s2', 'Sub 2', {
        created_at: '2026-01-03T00:00:00Z',
        parent_id: 'parent',
      }),
    ]

    const [lane] = buildTaskTree(projects, tasks)
    expect(lane?.nodes.map((node) => node.task.id)).toEqual(['parent'])
    const children = lane?.nodes[0]?.children ?? []
    expect(children.map((node) => node.task.id)).toEqual(['s2', 's1'])
    expect(children[1]?.predecessorId).toBe('s2')
  })

  it('breaks parent and predecessor cycles safely without losing tasks', () => {
    const projects = [makeProject('p1', 'Main', '2026-01-01T00:00:00Z')]
    const tasks = [
      makeTask('a', 'A', { created_at: '2026-01-01T00:00:00Z', parent_id: 'b', pre_id: 'b' }),
      makeTask('b', 'B', { created_at: '2026-01-02T00:00:00Z', parent_id: 'a', pre_id: 'a' }),
    ]

    const [lane] = buildTaskTree(projects, tasks)
    expect(lane?.nodes.length).toBeGreaterThan(0)
    const allIds = new Set<string>()
    const collect = (nodes: typeof lane.nodes) => {
      for (const n of nodes) {
        allIds.add(n.task.id)
        collect(n.children)
      }
    }
    collect(lane!.nodes)
    expect(allIds).toEqual(new Set(['a', 'b']))
  })

  it('hides standalone completed tasks when showCompleted is false while keeping connected prerequisites', () => {
    const projects = [makeProject('p1', 'Main', '2026-01-01T00:00:00Z')]
    const tasks = [
      makeTask('done-alone', 'Done alone', { status: 'done' }),
      makeTask('done-pre', 'Done pre', { status: 'done' }),
      makeTask('open', 'Open', { status: 'in_progress', pre_id: 'done-pre' }),
    ]

    const [lane] = buildTaskTree(projects, tasks, { showCompleted: false })
    expect(lane?.nodes.map((node) => node.task.id)).toEqual(['done-pre', 'open'])
  })

  it('filters only done tasks by local creation date while always keeping pending and in_progress tasks', () => {
    const projects = [makeProject('p1', 'Main', '2026-01-01T00:00:00Z')]
    const tasks = [
      makeTask('old-done-parent', 'Old done parent', {
        status: 'done',
        created_at: '2026-01-01T10:00:00Z',
      }),
      makeTask('today-done-child', 'Today done child', {
        status: 'done',
        created_at: '2026-01-03T10:00:00Z',
        parent_id: 'old-done-parent',
      }),
      makeTask('old-done-unrelated', 'Old done unrelated', {
        status: 'done',
        created_at: '2026-01-01T10:00:00Z',
      }),
      makeTask('old-pending', 'Old pending', {
        status: 'pending',
        created_at: '2026-01-01T10:00:00Z',
      }),
      makeTask('old-progress', 'Old progress', {
        status: 'in_progress',
        created_at: '2026-01-01T10:00:00Z',
      }),
    ]

    const [lane] = buildTaskTree(projects, tasks, { dates: ['2026-01-03'] })
    expect(lane?.nodes.map((node) => node.task.id)).toEqual([
      'old-done-parent',
      'old-pending',
      'old-progress',
    ])
    expect(lane?.nodes[0]?.children.map((node) => node.task.id)).toEqual(['today-done-child'])
  })

  it('always includes selectedProjectId lane even when it has no visible tasks', () => {
    const projects = [
      makeProject('p1', 'Empty Selected', '2026-01-01T00:00:00Z'),
      makeProject('p2', 'Has Task', '2026-01-02T00:00:00Z'),
      makeProject('p3', 'Empty Unselected', '2026-01-03T00:00:00Z'),
    ]
    const tasks = [makeTask('t1', 'Task 1', { project_id: 'p2' })]

    const lanes = buildTaskTree(projects, tasks, { selectedProjectId: 'p1' })
    expect(lanes.map((lane) => lane.id)).toEqual(['p1', 'p2'])
    expect(lanes[0]?.nodes).toEqual([])
  })
})
