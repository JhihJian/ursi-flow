import { create } from 'zustand'
import * as api from '@/api/client'
import type {
  DayCount,
  ProjectInput,
  ProjectStats,
  Task,
  TaskDraft,
  TaskStatus,
} from '@/api/types'
import { todayKey, yesterdayKey } from '@/lib/format'
import { relationCreatesCycle } from '@/lib/task-tree'

export type DetailState =
  | { mode: 'view'; task: Task }
  /** 新建任务的详情面板；带 parentId 时保存后直接成为该任务的子任务；projectId 缺省时取当前选中项目。 */
  | { mode: 'new'; parentId: string | null; projectId?: string | null }

export interface ProjectEditing {
  /** null 表示新建项目。 */
  id: string | null
}

export type MoveTarget = { status: TaskStatus } | { projectId: string }

/** 状态迁移时可选提交的字段。 */
export interface StatusInput {
  result?: string
}

/** 需要用户补填一段文字时的弹窗描述。 */
export interface TextPromptOptions {
  title: string
  label: string
  confirmLabel: string
  placeholder?: string
  /** 是否多行输入；多行时 Ctrl+Enter 提交。 */
  multiline?: boolean
  /** 空输入时的提示，未提供则允许空文本。 */
  requiredMessage?: string
}

export interface TextPromptState {
  id: number
  options: TextPromptOptions
  settle: (value: string | null) => void
}

const DAY_FILTER_KEY = 'todo-web.day-filter'
const TREE_DAY_FILTER_KEY = 'todo-web.tree-day-filter'

function readStoredDates(key: string, fallback: () => string[]): string[] {
  const raw = localStorage.getItem(key)
  if (!raw) return fallback()
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed
    }
  } catch {
    // 忽略损坏的本地存储，回退默认值。
  }
  return fallback()
}

function writeStoredDates(key: string, dates: string[]): void {
  localStorage.setItem(key, JSON.stringify(dates))
}

export interface TodoState {
  projects: ProjectStats[]
  tasks: Task[]
  /** 树状视图用的全量任务，不受按日筛选影响。 */
  graphTasks: Task[]
  selectedProjectId: string | null
  statusFilter: TaskStatus | null
  dayCounts: DayCount[]
  dayFilter: string[]
  /** 树状视图的按日筛选，默认近今天与昨天，保存在浏览器本地。 */
  treeDayFilter: string[]
  projectsLoading: boolean
  projectsError: boolean
  tasksLoading: boolean
  graphLoading: boolean
  detail: DetailState | null
  projectEditing: ProjectEditing | null
  /** 完成结果、阻塞原因等一次性输入，全应用共用一个弹窗。 */
  textPrompt: TextPromptState | null

  bootstrap: () => Promise<void>
  selectProject: (id: string) => Promise<void>
  toggleStatusFilter: (status: TaskStatus) => void
  toggleDayFilter: (date: string) => Promise<void>
  setDayFilter: (dates: string[]) => Promise<void>
  toggleTreeDayFilter: (date: string) => void
  setTreeDayFilter: (dates: string[]) => void
  refreshDayCounts: () => Promise<void>
  refreshProjects: () => Promise<void>
  refreshTasks: (clear?: boolean) => Promise<void>
  refreshGraph: () => Promise<void>
  refreshAll: () => Promise<void>
  openTask: (task: Task) => void
  openNewTask: () => void
  openNewTaskInProject: (projectId: string | null) => void
  openNewTaskUnder: (parentId: string) => void
  closeDetail: () => void
  saveTask: (draft: TaskDraft) => Promise<void>
  removeTask: (id: string) => Promise<void>
  moveTask: (task: Task, target: MoveTarget) => Promise<void>
  /** 树视图里直接切换状态。 */
  setTaskStatus: (id: string, status: TaskStatus, input?: StatusInput) => Promise<void>
  /** 弹出输入框等一段文字；取消或关闭时得到 `null`。 */
  requestText: (options: TextPromptOptions) => Promise<string | null>
  settleTextPrompt: (value: string | null) => void
  /** 树视图里的关系写入，`null` 表示解除；`parent_id` 与 `pre_id` 都走这里。 */
  setTaskParent: (id: string, parentId: string | null) => Promise<void>
  setTaskPredecessor: (id: string, preId: string | null) => Promise<void>
  /** 树视图里跨项目拖拽改归属，可选同时指定目标父任务。 */
  setTaskProject: (
    id: string,
    targetProjectId: string | null,
    targetParentId?: string | null,
  ) => Promise<void>
  startCreateProject: () => void
  startEditProject: (id: string) => void
  cancelProjectForm: () => void
  saveProject: (id: string | null, input: ProjectInput) => Promise<void>
  removeProject: (id: string) => Promise<void>
}

let tasksRequestId = 0
let graphRequestId = 0
let promptId = 0

export const useTodoStore = create<TodoState>((set, get) => ({
  projects: [],
  tasks: [],
  graphTasks: [],
  selectedProjectId: null,
  statusFilter: null,
  dayCounts: [],
  dayFilter: readStoredDates(DAY_FILTER_KEY, () => []),
  treeDayFilter: readStoredDates(TREE_DAY_FILTER_KEY, () => [yesterdayKey(), todayKey()]),
  projectsLoading: true,
  projectsError: false,
  tasksLoading: false,
  graphLoading: false,
  detail: null,
  projectEditing: null,
  textPrompt: null,

  bootstrap: async () => {
    await get().refreshProjects()
    const first = get().projects[0]
    if (first) {
      await get().selectProject(first.id)
    } else {
      set({ selectedProjectId: null, tasks: [], dayCounts: [] })
    }
    await get().refreshGraph()
  },

  selectProject: async (id) => {
    set({
      selectedProjectId: id,
      detail: null,
      projectEditing: null,
    })
    await Promise.all([get().refreshTasks(true), get().refreshDayCounts()])
  },

  toggleStatusFilter: (status) => {
    set({ statusFilter: get().statusFilter === status ? null : status })
  },

  toggleDayFilter: async (date) => {
    const current = get().dayFilter
    await get().setDayFilter(
      current.includes(date) ? current.filter((day) => day !== date) : [...current, date],
    )
  },

  setDayFilter: async (dates) => {
    set({ dayFilter: dates })
    writeStoredDates(DAY_FILTER_KEY, dates)
    await get().refreshTasks()
  },

  toggleTreeDayFilter: (date) => {
    const current = get().treeDayFilter
    get().setTreeDayFilter(
      current.includes(date) ? current.filter((day) => day !== date) : [...current, date],
    )
  },

  setTreeDayFilter: (dates) => {
    set({ treeDayFilter: dates })
    writeStoredDates(TREE_DAY_FILTER_KEY, dates)
  },

  refreshDayCounts: async () => {
    const { selectedProjectId } = get()
    if (!selectedProjectId) {
      set({ dayCounts: [] })
      return
    }
    const { days } = await api.listDailyCounts(selectedProjectId, 7)
    set({ dayCounts: days })
  },

  refreshProjects: async () => {
    const hasProjects = get().projects.length > 0
    set({ projectsLoading: !hasProjects, projectsError: false })
    try {
      const { projects } = await api.listProjects(false)
      set({ projects, projectsLoading: false })
    } catch (error) {
      set({ projectsLoading: false, projectsError: !hasProjects })
      throw error
    }
  },

  refreshTasks: async (clear = false) => {
    const { selectedProjectId, dayFilter } = get()
    const requestId = ++tasksRequestId
    if (!selectedProjectId) {
      set({ tasks: [], tasksLoading: false })
      return
    }
    if (clear) set({ tasks: [], tasksLoading: true })
    try {
      const { tasks } = await api.listTasks({
        project: selectedProjectId,
        dates: dayFilter,
      })
      if (requestId !== tasksRequestId) return
      set({ tasks, tasksLoading: false })
    } catch (error) {
      if (requestId === tasksRequestId) set({ tasksLoading: false })
      throw error
    }
  },

  refreshAll: async () => {
    await Promise.all([
      get().refreshProjects(),
      get().refreshTasks(),
      get().refreshDayCounts(),
      get().refreshGraph(),
    ])
  },

  refreshGraph: async () => {
    const requestId = ++graphRequestId
    set({ graphLoading: true })
    try {
      // 树状视图要看见完整的父子与前置链，拉取全量任务。
      const { tasks } = await api.listTasks({})
      if (requestId !== graphRequestId) return
      set({
        graphTasks: tasks,
        graphLoading: false,
      })
    } catch (error) {
      if (requestId === graphRequestId) set({ graphLoading: false })
      throw error
    }
  },

  openTask: (task) => set({ detail: { mode: 'view', task } }),

  openNewTask: () =>
    set({
      detail: { mode: 'new', parentId: null },
      projectEditing: null,
    }),

  openNewTaskInProject: (projectId) =>
    set({
      detail: { mode: 'new', parentId: null, projectId },
      projectEditing: null,
    }),

  openNewTaskUnder: (parentId) => {
    const parent =
      get().graphTasks.find((item) => item.id === parentId) ??
      get().tasks.find((item) => item.id === parentId)
    set({
      detail: {
        mode: 'new',
        parentId,
        ...(parent ? { projectId: parent.project_id ?? null } : {}),
      },
      projectEditing: null,
    })
  },

  closeDetail: () => set({ detail: null }),

  saveTask: async (draft) => {
    const detail = get().detail
    const parentId = detail?.mode === 'new' ? detail.parentId : null
    const targetProjectId =
      detail?.mode === 'new' && detail.projectId !== undefined
        ? detail.projectId
        : get().selectedProjectId
    if (draft.id) {
      await api.updateTask(draft.id, {
        title: draft.title,
        priority: draft.priority,
        status: draft.status,
        tags: draft.tags,
        log: draft.log,
        result: draft.result,
      })
    } else {
      await api.createTask({
        title: draft.title,
        priority: draft.priority,
        status: draft.status,
        tags: draft.tags,
        project_id: targetProjectId,
        ...(parentId === null ? {} : { parent_id: parentId }),
        // 新建时详情面板里填的记录与结果一起提交，避免保存后再补一次。
        ...(draft.log ? { log: draft.log } : {}),
        ...(draft.result ? { result: draft.result } : {}),
      })
    }
    set({ detail: null })
    await get().refreshAll()
  },

  removeTask: async (id) => {
    await api.deleteTask(id)
    const detail = get().detail
    if (detail?.mode === 'view' && detail.task.id === id) set({ detail: null })
    await get().refreshAll()
  },

  moveTask: async (task, target) => {
    if ('status' in target) {
      if (task.status === target.status) return
      await api.updateTask(task.id, { status: target.status })
    } else {
      if (task.project_id === target.projectId) return
      await api.updateTask(task.id, { project_id: target.projectId })
    }
    const detail = get().detail
    if (detail?.mode === 'view' && detail.task.id === task.id) set({ detail: null })
    await get().refreshAll()
  },

  setTaskStatus: async (id, status, input = {}) => {
    const task =
      get().graphTasks.find((item) => item.id === id) ??
      get().tasks.find((item) => item.id === id)
    if (!task || task.status === status) return
    await api.updateTask(id, {
      status,
      ...(input.result !== undefined ? { result: input.result } : {}),
    })
    const detail = get().detail
    if (detail?.mode === 'view' && detail.task.id === id) set({ detail: null })
    await get().refreshAll()
  },

  /** 把 `parentId` 设为任务的父任务；传 `null` 解除父子关系。 */
  setTaskParent: async (id, parentId) => {
    const tasks = get().graphTasks
    const task = tasks.find((item) => item.id === id)
    if (!task) throw new Error('Task is not in the current graph')
    if ((task.parent_id ?? null) === parentId) return
    if (parentId !== null && relationCreatesCycle(tasks, 'parent', parentId, id)) {
      throw new Error('That would create a loop in the parent chain')
    }
    await api.updateTask(id, { parent_id: parentId })
    await get().refreshAll()
  },

  /** 把 `preId` 设为任务的前置任务；传 `null` 解除前置依赖。 */
  setTaskPredecessor: async (id, preId) => {
    const tasks = get().graphTasks
    const task = tasks.find((item) => item.id === id)
    if (!task) throw new Error('Task is not in the current graph')
    if ((task.pre_id ?? null) === preId) return
    if (preId !== null && relationCreatesCycle(tasks, 'pre', preId, id)) {
      throw new Error('That would create a loop in the prerequisites')
    }
    await api.updateTask(id, { pre_id: preId })
    await get().refreshAll()
  },

  /** 树视图里跨项目拖拽改归属，可选同时指定目标父任务。 */
  setTaskProject: async (id, targetProjectId, targetParentId) => {
    const tasks = get().graphTasks
    const task = tasks.find((item) => item.id === id)
    if (!task) throw new Error('Task is not in the current graph')
    const prevProjectId = task.project_id ?? null
    const prevParentId = task.parent_id ?? null
    let nextParentId = prevParentId
    if (targetParentId !== undefined) {
      if (targetParentId !== null && relationCreatesCycle(tasks, 'parent', targetParentId, id)) {
        throw new Error('That would create a loop in the parent chain')
      }
      nextParentId = targetParentId
    } else if (prevProjectId !== targetProjectId && prevParentId) {
      const parent = tasks.find((item) => item.id === prevParentId)
      if (!parent || (parent.project_id ?? null) !== targetProjectId) {
        nextParentId = null
      }
    }
    if (prevProjectId === targetProjectId && prevParentId === nextParentId) return

    const updatePayload: Parameters<typeof api.updateTask>[1] = {
      project_id: targetProjectId,
      ...(nextParentId !== prevParentId ? { parent_id: nextParentId } : {}),
    }
    await api.updateTask(id, updatePayload)

    const detail = get().detail
    if (detail?.mode === 'view' && detail.task.id === id) set({ detail: null })
    await get().refreshAll()
  },

  requestText: (options) =>
    new Promise((resolve) => {
      // 同时只保留一个输入请求，旧请求按取消处理。
      get().settleTextPrompt(null)
      promptId += 1
      set({ textPrompt: { id: promptId, options, settle: resolve } })
    }),

  settleTextPrompt: (value) => {
    const prompt = get().textPrompt
    if (!prompt) return
    set({ textPrompt: null })
    prompt.settle(value)
  },

  startCreateProject: () => set({ projectEditing: { id: null }, detail: null }),

  startEditProject: (id) => set({ projectEditing: { id }, detail: null }),

  cancelProjectForm: () => set({ projectEditing: null }),

  saveProject: async (id, input) => {
    if (id) {
      await api.updateProject(id, input)
      set({ projectEditing: null })
      await get().refreshProjects()
      return
    }
    const created = await api.createProject(input)
    set({ projectEditing: null, selectedProjectId: created.id })
    await get().refreshProjects()
    await get().selectProject(created.id)
  },

  removeProject: async (id) => {
    await api.deleteProject(id)
    const removingSelected = get().selectedProjectId === id
    set({
      detail: null,
      projectEditing: null,
      ...(removingSelected ? { selectedProjectId: null, tasks: [] } : {}),
    })
    await get().refreshProjects()
    if (removingSelected) {
      const first = get().projects[0]
      if (first) await get().selectProject(first.id)
    }
  },
}))
