import { describe, expect, it } from 'vitest'
import { STATUS_ORDER, nextStatuses, requiredInput } from './task-status'
import type { TaskStatus } from '@/api/types'

describe('task status transitions', () => {
  it('列出全部状态且没有自迁移', () => {
    expect(STATUS_ORDER).toEqual(['pending', 'in_progress', 'done'])
    for (const status of STATUS_ORDER) {
      expect(nextStatuses(status)).not.toContain(status)
    }
  })

  it('支持任意不同状态之间的直接转换', () => {
    expect(nextStatuses('pending')).toEqual(['in_progress', 'done'])
    expect(nextStatuses('in_progress')).toEqual(['done', 'pending'])
    expect(nextStatuses('done')).toEqual(['in_progress', 'pending'])
  })

  it('迁移状态不需要弹窗强制输入字段', () => {
    const withInput = STATUS_ORDER.filter((status) => requiredInput(status) !== null)
    expect(withInput).toEqual([])
    expect(requiredInput('done')).toBeNull()
    expect(requiredInput('in_progress' as TaskStatus)).toBeNull()
  })
})
