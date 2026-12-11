import type { TaskStatus } from '@/api/types'

/** 状态展示顺序：待办、进行中、完成。 */
export const STATUS_ORDER: TaskStatus[] = ['pending', 'in_progress', 'done']

/**
 * 每个状态可迁移到的目标，与 `todo-core` 的 `Task::transition` 一一对应。
 * 界面只在此基础上列出下一步，迁移规则仍然由服务端裁决。
 */
const NEXT_STATUS: Record<TaskStatus, TaskStatus[]> = {
  pending: ['in_progress', 'done'],
  in_progress: ['done', 'pending'],
  done: ['in_progress', 'pending'],
}

export function nextStatuses(status: TaskStatus): TaskStatus[] {
  return NEXT_STATUS[status]
}

/** 只有直接新建已完成任务时才必填结果，已有任务迁移状态不再弹窗强制填写。 */
export function requiredInput(_status: TaskStatus): null {
  return null
}
