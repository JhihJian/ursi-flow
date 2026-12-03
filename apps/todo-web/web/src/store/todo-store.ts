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
import {
  readAllPositions,
  readPositions,
  writePositions,
  type GraphPoint,
  type GraphPositions,
} from '@/lib/graph-positions'
import { todayKey, yesterdayKey } from '@/lib/format'
import { relationCreatesCycle, UNASSIGNED_PROJECT_ID } from '@/lib/task-graph'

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

/** 任务区有三种视图：任务表、树状泳道图与任务关系图。 */
export type TaskView = 'list' | 'tree' | 'graph'

/** 关系图范围：当前项目或全部项目。 */
export type GraphScope = 'project' | 'all'

const VIEW_KEY = 'todo-web.view'
const GRAPH_SCOPE_KEY = 'todo-web.graph-scope'
const DAY_FILTER_KEY = 'todo-web.day-filter'
const TREE_DAY_FILTER_KEY = 'todo-web.tree-day-filter'

function readStoredView(): TaskView {
  const stored = localStorage.getItem(VIEW_KEY)
  if (stored === 'graph' || stored === 'tree') return stored
  return 'list'
}

function readStoredGraphScope(): GraphScope {
  return localStorage.getItem(GRAPH_SCOPE_KEY) === 'all' ? 'all' : 'project'
}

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
  /** 关系图用的全量项目任务，不受按日筛选影响。 */
  graphTasks: Task[]
  /** 关系图里手动拖过的顶层节点位置，按项目存在浏览器本地。 */
  graphPositions: GraphPositions
  /** 全局图模式下按项目保存的手动节点位置。 */
  allGraphPositions: Record<string, GraphPositions>
  view: TaskView
  graphScope: GraphScope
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
  setView: (view: TaskView) => Promise<void>
  setGraphScope: (scope: GraphScope) => Promise<void>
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
  /** 关系图与树视图里直接切换状态。 */
  setTaskStatus: (id: string, status: TaskStatus, input?: StatusInput) => Promise<void>
  /** 弹出输入框等一段文字；取消或关闭时得到 `null`。 */
  requestText: (options: TextPromptOptions) => Promise<string | null>
  settleTextPrompt: (value: string | null) => void
  /** 图操作撤销栈：每项是能恢复上一次写入的异步动作，切换项目时清空。 */
  graphUndo: Array<() => Promise<void>>
  /** 关系图里按 Ctrl+Z 撤销上一次图操作（关系与状态写入）。 */
  undoGraphAction: () => Promise<void>
  /** 撤销回放用的直接写入：不做环检查，也不记录撤销。 */
  applyGraphUpdate: (
    id: string,
    input: Parameters<typeof api.updateTask>[1],
  ) => Promise<void>
  /** 关系图里的关系写入，`null` 表示解除；`parent_id` 与 `pre_id` 都走这里。 */
  setTaskParent: (id: string, parentId: string | null) => Promise<void>
  setTaskPredecessor: (id: string, preId: string | null) => Promise<void>
  /** 全局图里跨项目拖拽改归属，可选同时指定目标父任务。 */
  setTaskProject: (
    id: string,
    targetProjectId: string | null,
    targetParentId?: string | null,
  ) => Promise<void>
  setGraphPosition: (id: string, point: GraphPoint) => void
  resetGraphPosition: (id: string) => void
  clearGraphPositions: () => void
  startCreateProject: () => void
  startEditProject: (id: string) => void
  cancelProjectForm: () => void
  saveProject: (id: string | null, input: ProjectInput) => Promise<void>
  removeProject: (id: string) => Promise<void>
}

let tasksRequestId = 0
let graphRequestId = 0
let promptId = 0

const GRAPH_UNDO_LIMIT = 30

export const useTodoStore = create<TodoState>((set, get) => ({
  projects: [],
  tasks: [],
  graphTasks: [],
  graphPositions: {},
  allGraphPositions: {},
  view: readStoredView(),
  graphScope: readStoredGraphScope(),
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
  graphUndo: [],

  bootstrap: async () => {
    await get().refreshProjects()
    const first = get().projects[0]
    const needsAllGraph =
      get().view === 'tree' || (get().view === 'graph' && get().graphScope === 'all')
    if (first) {
      await get().selectProject(first.id)
    } else {
      set({ selectedProjectId: null, tasks: [], dayCounts: [] })
    }
    // 直接以树状视图或全局关系图打开页面时，selectProject 不会触发全量图拉取，需在启动时补拉。
    if (needsAllGraph) {
      await get().refreshGraph()
    }
  },

  selectProject: async (id) => {
    const isGlobalGraph = (get().view === 'graph' && get().graphScope === 'all') || get().view === 'tree'
    set({
      selectedProjectId: id,
      ...(isGlobalGraph
        ? {}
        : {
            graphTasks: [],
            graphPositions: {},
            graphUndo: [],
          }),
      detail: null,
      projectEditing: null,
    })
    const loads: Array<Promise<void>> = [get().refreshTasks(true), get().refreshDayCounts()]
    if (get().view === 'graph' && get().graphScope === 'project') {
      loads.push(get().refreshGraph())
    }
    await Promise.all(loads)
  },

  setView: async (view) => {
    if (get().view === view) return
    set({ view })
    localStorage.setItem(VIEW_KEY, view)
    if (view === 'graph' || view === 'tree') await get().refreshGraph()
  },

  setGraphScope: async (scope) => {
    if (get().graphScope === scope) return
    set({ graphScope: scope, graphUndo: [] })
    localStorage.setItem(GRAPH_SCOPE_KEY, scope)
    if (get().view === 'graph') await get().refreshGraph()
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
    const loads: Array<Promise<void>> = [
      get().refreshProjects(),
      get().refreshTasks(),
      get().refreshDayCounts(),
    ]
    if (get().view === 'graph' || get().view === 'tree') loads.push(get().refreshGraph())
    await Promise.all(loads)
  },

  refreshGraph: async () => {
    const { selectedProjectId, graphScope, view } = get()
    const fetchAll = view === 'tree' || graphScope === 'all'
    if (!fetchAll && !selectedProjectId) {
      set({ graphTasks: [], graphPositions: {}, graphLoading: false })
      return
    }
    const requestId = ++graphRequestId
    set({ graphLoading: true })
    try {
      // 关系图与树状视图要看见完整的父子与前置链，不能带按日筛选。
      const { tasks } = fetchAll
        ? await api.listTasks({})
        : await api.listTasks({ project: selectedProjectId })
      if (requestId !== graphRequestId) return
      if (fetchAll) {
        set({
          graphTasks: tasks,
          ...(graphScope === 'all' ? { allGraphPositions: readAllPositions() } : {}),
          graphLoading: false,
        })
      } else {
        set({
          graphTasks: tasks,
          graphPositions: readPositions(selectedProjectId!),
          graphLoading: false,
        })
      }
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
    const previous = {
      status: task.status,
      result: task.result ?? '',
    }
    set((state) => ({
      graphUndo: [
        ...state.graphUndo.slice(-(GRAPH_UNDO_LIMIT - 1)),
        () =>
          get().applyGraphUpdate(id, {
            status: previous.status,
            ...(previous.status === 'done' ? { result: previous.result } : {}),
          }),
      ],
    }))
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
    const previous = task.parent_id ?? null
    await api.updateTask(id, { parent_id: parentId })
    set((state) => ({
      graphUndo: [
        ...state.graphUndo.slice(-(GRAPH_UNDO_LIMIT - 1)),
        () => get().applyGraphUpdate(id, { parent_id: previous }),
      ],
    }))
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
    const previous = task.pre_id ?? null
    await api.updateTask(id, { pre_id: preId })
    set((state) => ({
      graphUndo: [
        ...state.graphUndo.slice(-(GRAPH_UNDO_LIMIT - 1)),
        () => get().applyGraphUpdate(id, { pre_id: previous }),
      ],
    }))
    await get().refreshAll()
  },

  /** 全局图里跨项目拖拽改归属，可选同时指定目标父任务。 */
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

    // 从原项目的手动位置表里移除该任务坐标。
    const prevKey = prevProjectId ?? UNASSIGNED_PROJECT_ID
    const prevPositions = readPositions(prevKey)
    if (prevPositions[id]) {
      const nextPrev = { ...prevPositions }
      delete nextPrev[id]
      writePositions(prevKey, nextPrev)
    }

    set((state) => ({
      graphUndo: [
        ...state.graphUndo.slice(-(GRAPH_UNDO_LIMIT - 1)),
        () =>
          get().applyGraphUpdate(id, {
            project_id: prevProjectId,
            ...(nextParentId !== prevParentId ? { parent_id: prevParentId } : {}),
          }),
      ],
    }))
    const detail = get().detail
    if (detail?.mode === 'view' && detail.task.id === id) set({ detail: null })
    await get().refreshAll()
  },

  undoGraphAction: async () => {
    const stack = get().graphUndo
    if (stack.length === 0) return
    set({ graphUndo: stack.slice(0, -1) })
    await stack[stack.length - 1]()
  },

  applyGraphUpdate: async (id, input) => {
    await api.updateTask(id, input)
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

  /** 记录一个顶层节点的手动位置；顺带丢掉已经不在图里的坐标。 */
  setGraphPosition: (id, point) => {
    const { graphScope, selectedProjectId, graphTasks } = get()
    if (graphScope === 'all') {
      const task = graphTasks.find((t) => t.id === id)
      if (!task) return
      const key = task.project_id ?? UNASSIGNED_PROJECT_ID
      const alive = new Set(
        graphTasks.filter((t) => (t.project_id ?? UNASSIGNED_PROJECT_ID) === key).map((t) => t.id),
      )
      const current = get().allGraphPositions[key] ?? {}
      const next: GraphPositions = {}
      for (const [k, value] of Object.entries(current)) {
        if (alive.has(k)) next[k] = value
      }
      next[id] = point
      set((state) => ({
        allGraphPositions: { ...state.allGraphPositions, [key]: next },
      }))
      writePositions(key, next)
      return
    }
    if (!selectedProjectId) return
    const alive = new Set(graphTasks.map((task) => task.id))
    const next: GraphPositions = {}
    for (const [key, value] of Object.entries(get().graphPositions)) {
      if (alive.has(key)) next[key] = value
    }
    next[id] = point
    set({ graphPositions: next })
    writePositions(selectedProjectId, next)
  },

  resetGraphPosition: (id) => {
    const { graphScope, selectedProjectId, graphTasks } = get()
    if (graphScope === 'all') {
      const task = graphTasks.find((t) => t.id === id)
      const key = task ? (task.project_id ?? UNASSIGNED_PROJECT_ID) : null
      if (!key) return
      const current = get().allGraphPositions[key]
      if (!current?.[id]) return
      const next = { ...current }
      delete next[id]
      set((state) => {
        const updated = { ...state.allGraphPositions }
        if (Object.keys(next).length === 0) delete updated[key]
        else updated[key] = next
        return { allGraphPositions: updated }
      })
      writePositions(key, next)
      return
    }
    if (!selectedProjectId || !get().graphPositions[id]) return
    const next = { ...get().graphPositions }
    delete next[id]
    set({ graphPositions: next })
    writePositions(selectedProjectId, next)
  },

  clearGraphPositions: () => {
    const { graphScope, selectedProjectId, graphTasks, allGraphPositions } = get()
    if (graphScope === 'all') {
      const keys = new Set<string>(Object.keys(allGraphPositions))
      for (const task of graphTasks) {
        keys.add(task.project_id ?? UNASSIGNED_PROJECT_ID)
      }
      for (const key of keys) writePositions(key, {})
      set({ allGraphPositions: {} })
      return
    }
    if (!selectedProjectId) return
    set({ graphPositions: {} })
    writePositions(selectedProjectId, {})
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
