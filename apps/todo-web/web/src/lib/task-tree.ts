import type { ProjectStats, Task } from '@/api/types'
import { localDateKey } from './format'

export const UNASSIGNED_PROJECT_ID = '__unassigned__'

export type TaskRelationKind = 'parent' | 'pre'

/** 未结束的任务：待办与进行中都还要在图与树上出现。 */
export function isOpenTask(task: Task): boolean {
  return task.status !== 'done'
}

/**
 * 新关系会不会在关系链上形成环。
 * parent 把 `from` 设为 `to` 的父任务，沿 `from` 的父链往上找 `to`；
 * pre 把 `from` 设为 `to` 的前置，沿 `from` 的前置链往前找 `to`。
 */
export function relationCreatesCycle(
  tasks: Task[],
  kind: TaskRelationKind,
  from: string,
  to: string,
): boolean {
  if (from === to) return true
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const visited = new Set<string>()
  let current = kind === 'parent' ? byId.get(from)?.parent_id : byId.get(from)?.pre_id
  while (current && !visited.has(current)) {
    if (current === to) return true
    visited.add(current)
    current = kind === 'parent' ? byId.get(current)?.parent_id : byId.get(current)?.pre_id
  }
  return false
}

export interface TreeNode {
  task: Task
  /** 子任务列表（渲染在父任务上方的子任务区域内）。 */
  children: TreeNode[]
  /** 同级兄弟中的前置任务 ID，用于在同级列表内画黑色实线。 */
  predecessorId: string | null
  /** 跨组或跨项目的前置任务摘要，供节点上显示轻量提示。 */
  externalPredecessor: { id: string; title: string; sameLane: boolean } | null
}

export interface TreeLane {
  id: string
  projectId: string | null
  name: string
  description?: string | null
  activeCount: number
  nodes: TreeNode[]
}

export interface BuildTaskTreeOptions {
  /** 是否显示已完成与已取消任务，默认 true。 */
  showCompleted?: boolean
  /** 按本地创建日期过滤；仅作用于 done 任务，空数组或未提供表示不过滤。 */
  dates?: string[]
  /** 当前选中的项目 ID；即使该项目没有可见任务，也在树状图中保留其泳道以便新增任务。 */
  selectedProjectId?: string | null
}

function compareByCreation(a: Task, b: Task): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function compareProjectsByCreation(a: ProjectStats, b: ProjectStats): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * 隐藏已完成任务时，保留未完成任务以及它们直接或间接依赖的父任务与前置任务，
 * 避免完成前置步骤后整条链路在树上断掉。
 */
function filterTreeTasks(
  tasks: Task[],
  showCompleted: boolean,
  dates?: string[],
): Task[] {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  let scoped = tasks

  if (dates && dates.length > 0) {
    const allowedDates = new Set(dates)
    const matched = new Set<string>()
    const queue: Task[] = []
    for (const task of tasks) {
      if (task.status !== 'done' || allowedDates.has(localDateKey(task.created_at))) {
        matched.add(task.id)
        queue.push(task)
      }
    }
    // 保留命中任务的祖先，避免子任务在树上失去所属父任务区域。
    while (queue.length > 0) {
      const current = queue.shift()!
      if (!current.parent_id || matched.has(current.parent_id)) continue
      const parent = byId.get(current.parent_id)
      if (!parent) continue
      matched.add(parent.id)
      queue.push(parent)
    }
    scoped = tasks.filter((task) => matched.has(task.id))
  }

  if (showCompleted) return scoped
  const scopedById = new Map(scoped.map((task) => [task.id, task]))
  const kept = new Set<string>()
  const queue: Task[] = []
  for (const task of scoped) {
    if (isOpenTask(task)) {
      kept.add(task.id)
      queue.push(task)
    }
  }
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const refId of [current.parent_id, current.pre_id]) {
      if (!refId || kept.has(refId)) continue
      const ref = scopedById.get(refId)
      if (!ref) continue
      kept.add(ref.id)
      queue.push(ref)
    }
  }
  return scoped.filter((task) => kept.has(task.id))
}

/**
 * 对同一层级的兄弟节点排序：
 * 1. 前置依赖（pre_id）的父节点必须排在子节点之上；
 * 2. 没有前置约束时按创建时间从旧到新排列；
 * 3. 遇到前置环时按创建时间打破环，保证永不死循环。
 */
function sortSiblings(siblings: Task[]): Task[] {
  if (siblings.length <= 1) return [...siblings].sort(compareByCreation)

  const byId = new Map(siblings.map((task) => [task.id, task]))
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()

  for (const task of siblings) {
    inDegree.set(task.id, 0)
    dependents.set(task.id, [])
  }

  for (const task of siblings) {
    if (!task.pre_id || task.pre_id === task.id || !byId.has(task.pre_id)) continue
    inDegree.set(task.id, (inDegree.get(task.id) ?? 0) + 1)
    dependents.get(task.pre_id)!.push(task.id)
  }

  const remaining = new Set(siblings.map((task) => task.id))
  const result: Task[] = []

  while (remaining.size > 0) {
    const ready = Array.from(remaining)
      .filter((id) => (inDegree.get(id) ?? 0) === 0)
      .map((id) => byId.get(id)!)
      .sort(compareByCreation)

    // 若存在环导致没有入度为 0 的节点，取创建时间最早的剩余节点打破环。
    const picked =
      ready[0] ??
      Array.from(remaining)
        .map((id) => byId.get(id)!)
        .sort(compareByCreation)[0]!

    remaining.delete(picked.id)
    result.push(picked)

    for (const depId of dependents.get(picked.id) ?? []) {
      if (!remaining.has(depId)) continue
      inDegree.set(depId, Math.max(0, (inDegree.get(depId) ?? 0) - 1))
    }
  }

  return result
}

/**
 * 去掉同泳道内的 parent_id 环与跨泳道悬空引用，保证每个任务都能落到唯一的父节点或根节点。
 */
function resolveParentsInLane(laneTasks: Task[]): Map<string, string | null> {
  const byId = new Map(laneTasks.map((task) => [task.id, task]))
  const parentMap = new Map<string, string | null>()

  for (const task of laneTasks) {
    if (!task.parent_id || task.parent_id === task.id || !byId.has(task.parent_id)) {
      parentMap.set(task.id, null)
      continue
    }
    // 沿 parent_id 向上走，若回到自身则断开当前边以破环。
    const seen = new Set<string>([task.id])
    let cursor: string | null | undefined = task.parent_id
    let cycle = false
    while (cursor) {
      if (seen.has(cursor)) {
        cycle = true
        break
      }
      seen.add(cursor)
      cursor = byId.get(cursor)?.parent_id
    }
    parentMap.set(task.id, cycle ? null : task.parent_id)
  }

  return parentMap
}

function buildLaneNodes(laneTasks: Task[], allTasksById: Map<string, Task>): TreeNode[] {
  const laneTaskIds = new Set(laneTasks.map((task) => task.id))
  const parentMap = resolveParentsInLane(laneTasks)
  const childrenByParent = new Map<string | null, Task[]>()

  for (const task of laneTasks) {
    const pid = parentMap.get(task.id) ?? null
    const list = childrenByParent.get(pid) ?? []
    list.push(task)
    childrenByParent.set(pid, list)
  }

  const buildList = (parentId: string | null): TreeNode[] => {
    const siblings = sortSiblings(childrenByParent.get(parentId) ?? [])
    const siblingIds = new Set(siblings.map((task) => task.id))

    return siblings.map((task) => {
      const preId = task.pre_id && task.pre_id !== task.id ? task.pre_id : null
      const predecessorId = preId && siblingIds.has(preId) ? preId : null
      let externalPredecessor: TreeNode['externalPredecessor'] = null
      if (preId && !predecessorId) {
        const preTask = allTasksById.get(preId)
        if (preTask) {
          externalPredecessor = {
            id: preTask.id,
            title: preTask.title,
            sameLane: laneTaskIds.has(preTask.id),
          }
        }
      }
      return {
        task,
        children: buildList(task.id),
        predecessorId,
        externalPredecessor,
      }
    })
  }

  return buildList(null)
}

/**
 * 按项目构建纵向泳道树：
 * - 项目按创建时间从左到右横向排列；
 * - 泳道内任务默认按创建时间从上到下排列；
 * - 前置关系（pre_id）保证前置节点在上；
 * - 子任务（parent_id）归入父任务节点的 children，渲染在父任务上方区域。
 */
export function buildTaskTree(
  projects: ProjectStats[],
  tasks: Task[],
  options: BuildTaskTreeOptions = {},
): TreeLane[] {
  const showCompleted = options.showCompleted ?? true
  const visibleTasks = filterTreeTasks(tasks, showCompleted, options.dates)
  const allTasksById = new Map(visibleTasks.map((task) => [task.id, task]))

  const sortedProjects = [...projects].sort(compareProjectsByCreation)
  const projectIds = new Set(sortedProjects.map((project) => project.id))
  const tasksByLane = new Map<string, Task[]>()

  for (const project of sortedProjects) {
    tasksByLane.set(project.id, [])
  }

  const unassigned: Task[] = []
  for (const task of visibleTasks) {
    if (task.project_id && projectIds.has(task.project_id)) {
      tasksByLane.get(task.project_id)!.push(task)
    } else {
      unassigned.push(task)
    }
  }

  const lanes: TreeLane[] = []
  for (const project of sortedProjects) {
    const laneTasks = tasksByLane.get(project.id) ?? []
    if (laneTasks.length === 0 && project.id !== options.selectedProjectId) continue
    lanes.push({
      id: project.id,
      projectId: project.id,
      name: project.name,
      description: project.description,
      activeCount: laneTasks.filter(isOpenTask).length,
      nodes: buildLaneNodes(laneTasks, allTasksById),
    })
  }

  if (unassigned.length > 0) {
    lanes.push({
      id: UNASSIGNED_PROJECT_ID,
      projectId: null,
      name: '未归属任务',
      description: null,
      activeCount: unassigned.filter(isOpenTask).length,
      nodes: buildLaneNodes(unassigned, allTasksById),
    })
  }

  return lanes
}
