import { describe, expect, it } from 'vitest'
import type { ProjectStats, Task } from '@/api/types'
import {
  buildGlobalTaskGraph,
  buildTaskGraph,
  findOverlapParent,
  relationCreatesCycle,
  UNASSIGNED_PROJECT_ID,
} from './task-graph'

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    creator: 'human',
    created_at: '2026-03-01T09:00:00Z',
    priority: 'medium',
    tags: [],
    status: 'pending',
    artifacts: [],
    ...overrides,
  }
}

function byNodeId(tasks: Task[]) {
  return new Map(buildTaskGraph(tasks).nodes.map((node) => [node.id, node]))
}

describe('buildTaskGraph', () => {
  it('nests children inside their parent instead of drawing an edge', () => {
    const tasks = [task('a'), task('b', { parent_id: 'a' }), task('c', { parent_id: 'b' })]
    const layout = buildTaskGraph(tasks)
    const nodes = byNodeId(tasks)

    expect(layout.roots).toEqual(['a'])
    expect(layout.edges).toEqual([])
    expect(nodes.get('a')!.childIds).toEqual(['b'])
    expect(nodes.get('b')!.childIds).toEqual(['c'])
    // 子节点在父节点框内，逐层缩进。
    expect(nodes.get('b')!.x).toBeGreaterThan(nodes.get('a')!.x)
    expect(nodes.get('b')!.y).toBeGreaterThan(nodes.get('a')!.y)
    expect(nodes.get('c')!.y).toBeGreaterThan(nodes.get('b')!.y)
    expect(nodes.get('a')!.width).toBeGreaterThan(nodes.get('b')!.width)
    expect(nodes.get('a')!.height).toBeGreaterThan(nodes.get('b')!.height)
    expect(nodes.get('c')!.height).toBe(40)
  })

  it('orders siblings by update time, oldest first', () => {
    const tasks = [
      task('p'),
      task('newest', { parent_id: 'p', updated_at: '2026-03-03T10:00:00Z' }),
      task('oldest', { parent_id: 'p', updated_at: '2026-03-02T10:00:00Z' }),
      task('middle', { parent_id: 'p', updated_at: '2026-03-02T18:00:00Z' }),
    ]
    const layout = buildTaskGraph(tasks)
    const parent = layout.nodes.find((node) => node.id === 'p')!

    expect(parent.childIds).toEqual(['oldest', 'middle', 'newest'])
  })

  it('falls back to creation time and id when updates are missing', () => {
    const tasks = [task('p'), task('b', { parent_id: 'p' }), task('a', { parent_id: 'p' })]
    const layout = buildTaskGraph(tasks)
    const parent = layout.nodes.find((node) => node.id === 'p')!

    expect(parent.childIds).toEqual(['a', 'b'])
  })

  it('orders siblings by prerequisite and links them vertically', () => {
    const tasks = [
      task('p'),
      task('z', { parent_id: 'p', title: 'Z predecessor' }),
      task('a', { parent_id: 'p', title: 'A successor', pre_id: 'z' }),
    ]
    const layout = buildTaskGraph(tasks)
    const parent = layout.nodes.find((node) => node.id === 'p')!
    const predecessor = layout.nodes.find((node) => node.id === 'z')!
    const successor = layout.nodes.find((node) => node.id === 'a')!

    // 字典序会把 a 排在前面，前置关系要把它压到 z 后面。
    expect(parent.childIds).toEqual(['z', 'a'])
    expect(successor.y).toBeGreaterThan(predecessor.y)
    const edge = layout.edges.find((item) => item.from === 'z' && item.to === 'a')!
    expect(edge.back).toBe(false)
    expect(edge.path).toContain(String(predecessor.x + predecessor.width / 2))
  })

  it('draws a prerequisite edge between open tasks', () => {
    const layout = buildTaskGraph([task('a'), task('b', { pre_id: 'a' })])
    const nodes = byNodeId([task('a'), task('b', { pre_id: 'a' })])

    expect(layout.nodes.map((node) => node.id)).toEqual(['a', 'b'])
    expect(layout.hidden).toBe(0)
    expect(layout.edges).toHaveLength(1)
    expect(layout.edges[0].from).toBe('a')
    expect(layout.edges[0].to).toBe('b')
    expect(nodes.get('a')!.depth).toBe(0)
    expect(nodes.get('b')!.depth).toBe(1)
    expect(layout.width).toBeGreaterThan(0)
    expect(layout.height).toBeGreaterThan(0)
  })

  it('keeps finished tasks only when they link to an open task', () => {
    const tasks = [
      task('open', { pre_id: 'done-pre' }),
      task('done-pre', { status: 'done' }),
      task('done-child', { status: 'done', parent_id: 'open' }),
      task('orphan', { status: 'done' }),
      task('orphan-child', { status: 'cancelled', parent_id: 'orphan' }),
    ]
    const layout = buildTaskGraph(tasks)
    const nodes = byNodeId(tasks)

    expect(layout.nodes.map((node) => node.id).sort()).toEqual(['done-child', 'done-pre', 'open'])
    expect(layout.hidden).toBe(2)
    expect(layout.edges.map((edge) => `${edge.from}->${edge.to}`)).toEqual(['done-pre->open'])
    expect(nodes.get('done-child')!.parentId).toBe('open')
    expect(nodes.get('open')!.childIds).toEqual(['done-child'])
    const shown = new Set(layout.nodes.map((node) => node.id))
    expect(shown.has('orphan')).toBe(false)
    expect(shown.has('orphan-child')).toBe(false)
  })

  it('keeps the whole subtree of a finished parent linked to an open task', () => {
    const tasks = [
      task('open'),
      task('done-parent', { status: 'done', pre_id: 'open' }),
      task('done-child', { status: 'done', parent_id: 'done-parent' }),
      task('pending-grandchild', { parent_id: 'done-child' }),
      task('pending-branch', { parent_id: 'done-parent' }),
      task('detached', { status: 'done' }),
      task('detached-child', { status: 'cancelled', parent_id: 'detached' }),
    ]
    const layout = buildTaskGraph(tasks)

    // 已完成的父任务作为前置出现在图里，它的子任务树跟着一起显示。
    expect(layout.nodes.map((node) => node.id).sort()).toEqual([
      'done-child',
      'done-parent',
      'open',
      'pending-branch',
      'pending-grandchild',
    ])
    expect(layout.edges.map((edge) => `${edge.from}->${edge.to}`)).toEqual(['open->done-parent'])
    const shown = new Set(layout.nodes.map((node) => node.id))
    expect(shown.has('detached')).toBe(false)
    expect(shown.has('detached-child')).toBe(false)
  })

  it('ignores references to tasks that are not part of the graph', () => {
    const layout = buildTaskGraph([task('a', { pre_id: 'missing', parent_id: 'other-project' })])
    expect(layout.nodes.map((node) => node.id)).toEqual(['a'])
    expect(layout.edges).toEqual([])
    expect(layout.roots).toEqual(['a'])
  })

  it('survives prerequisite cycles and keeps every node', () => {
    const layout = buildTaskGraph([task('a', { pre_id: 'b' }), task('b', { pre_id: 'a' })])
    expect(layout.nodes).toHaveLength(2)
    expect(layout.edges).toHaveLength(2)
    expect(layout.edges.some((edge) => edge.back)).toBe(true)
  })

  it('breaks parent cycles instead of nesting forever', () => {
    const layout = buildTaskGraph([
      task('a', { parent_id: 'b' }),
      task('b', { parent_id: 'a' }),
    ])
    expect(layout.nodes).toHaveLength(2)
    expect(layout.roots).toHaveLength(1)
    expect(layout.nodes.some((node) => node.childIds.length > 0)).toBe(true)
  })

  it('keeps leaf nodes the same size whatever the title length', () => {
    const layout = buildTaskGraph([
      task('short', { title: '短标题' }),
      task('long', { title: '很长的任务标题'.repeat(6) }),
    ])
    expect(layout.nodes).toHaveLength(2)
    expect(layout.nodes[0].width).toBe(layout.nodes[1].width)
    expect(layout.nodes[0].height).toBe(layout.nodes[1].height)
  })

  it('keeps dragged root positions and lets other roots avoid them', () => {
    const tasks = [task('p'), task('c', { parent_id: 'p' }), task('q')]
    const layout = buildTaskGraph(tasks, { p: { x: 24, y: 24 } })
    const parent = layout.nodes.find((node) => node.id === 'p')!
    const child = layout.nodes.find((node) => node.id === 'c')!
    const other = layout.nodes.find((node) => node.id === 'q')!

    expect(parent.x).toBe(24)
    expect(parent.y).toBe(24)
    // 子节点跟着父节点整体移动。
    expect(child.x).toBeGreaterThan(parent.x)
    expect(child.y).toBeGreaterThan(parent.y)
    // 自动摆放的根节点让开被固定的位置。
    expect(other.y).toBeGreaterThanOrEqual(parent.y + parent.height)
    // 画布覆盖到手动位置。
    expect(layout.width).toBeGreaterThanOrEqual(24 + parent.width + 24)
  })

  it('returns an empty layout without tasks', () => {
    expect(buildTaskGraph([])).toEqual({
      nodes: [],
      roots: [],
      edges: [],
      width: 0,
      height: 0,
      hidden: 0,
    })
  })
})

describe('findOverlapParent', () => {
  const tasks = [task('parent'), task('child', { parent_id: 'parent' }), task('other')]
  const layout = buildTaskGraph(tasks)
  const node = (id: string) => layout.nodes.find((item) => item.id === id)!

  it('returns the node under a dragged node once they overlap enough', () => {
    const source = node('other')
    const target = node('parent')
    expect(findOverlapParent(layout.nodes, source, target.x, target.y)).toBe('parent')
  })

  it('ignores slight overlap and the dragged node itself', () => {
    const source = node('other')
    const target = node('parent')
    expect(findOverlapParent(layout.nodes, source, target.x + 160, target.y)).toBeNull()
    expect(findOverlapParent(layout.nodes, source, source.x, source.y)).toBeNull()
  })

  it('never suggests a task inside the dragged subtree', () => {
    const source = node('parent')
    const child = node('child')
    expect(findOverlapParent(layout.nodes, source, child.x, child.y)).toBeNull()
  })
})

describe('relationCreatesCycle', () => {
  const tasks = [
    task('a'),
    task('b', { parent_id: 'a' }),
    task('c', { parent_id: 'b' }),
    task('x'),
    task('y', { pre_id: 'x' }),
    task('z', { pre_id: 'y' }),
  ]

  it('rejects a parent link that closes the hierarchy', () => {
    // a.parent = c 会让 a → b → c 成环。
    expect(relationCreatesCycle(tasks, 'parent', 'c', 'a')).toBe(true)
    expect(relationCreatesCycle(tasks, 'parent', 'a', 'c')).toBe(false)
    expect(relationCreatesCycle(tasks, 'parent', 'a', 'a')).toBe(true)
  })

  it('rejects a prerequisite link that closes the chain', () => {
    expect(relationCreatesCycle(tasks, 'pre', 'z', 'x')).toBe(true)
    expect(relationCreatesCycle(tasks, 'pre', 'x', 'z')).toBe(false)
  })
})

function project(id: string, name: string): ProjectStats {
  return {
    id,
    name,
    created_at: '2026-03-01T09:00:00Z',
    task_count: { pending: 0, in_progress: 0, blocked: 0, done: 0, cancelled: 0 },
    total_time_minutes: 0,
  }
}

describe('buildGlobalTaskGraph', () => {
  it('groups visible tasks into project lanes, hides empty projects, and places unassigned last', () => {
    const projects = [project('p1', 'Alpha'), project('p2', 'Beta'), project('p3', 'Empty')]
    const tasks = [
      task('t1', { project_id: 'p1', status: 'pending' }),
      task('t2', { project_id: 'p2', status: 'in_progress' }),
      task('t3', { project_id: 'p2', status: 'pending' }),
      task('t4', { project_id: null, status: 'blocked' }),
      task('t5', { project_id: 'p3', status: 'done' }),
    ]
    const layout = buildGlobalTaskGraph(tasks, projects)

    expect(layout.lanes.map((l) => l.id)).toEqual(['p2', 'p1', UNASSIGNED_PROJECT_ID])
    expect(layout.lanes[0]!.activeCount).toBe(2)
    expect(layout.lanes[1]!.activeCount).toBe(1)
    expect(layout.lanes[2]!.name).toBe('unassigned')
    expect(layout.lanes[1]!.y).toBeGreaterThan(layout.lanes[0]!.y + layout.lanes[0]!.height)
    expect(layout.hidden).toBe(1)

    const nodeMap = new Map(layout.nodes.map((n) => [n.id, n]))
    expect(nodeMap.get('t1')!.y).toBeGreaterThan(layout.lanes[1]!.contentY)
  })

  it('reuses per-project manual positions and keeps cross-project pre_id edges and done neighbors', () => {
    const projects = [project('p1', 'Alpha'), project('p2', 'Beta')]
    const tasks = [
      task('a', { project_id: 'p1', status: 'done' }),
      task('b', { project_id: 'p2', status: 'pending', pre_id: 'a' }),
      task('c', { project_id: 'p2', status: 'pending', parent_id: 'a' }),
    ]
    const layout = buildGlobalTaskGraph(tasks, projects, {
      p1: { a: { x: 120, y: 40 } },
    })

    const nodeMap = new Map(layout.nodes.map((n) => [n.id, n]))
    const p1Lane = layout.lanes.find((l) => l.id === 'p1')!
    expect(nodeMap.get('a')!.x).toBe(p1Lane.contentX + 120)
    expect(nodeMap.get('a')!.y).toBe(p1Lane.contentY + 40)
    expect(nodeMap.get('c')!.parentId).toBeNull()
    expect(layout.edges.some((e) => e.from === 'a' && e.to === 'b')).toBe(true)
  })
})
