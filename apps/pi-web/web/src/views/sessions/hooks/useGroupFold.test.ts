// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { act } from 'react'
import { renderHook } from './test-utils'
import { GROUP_VISIBLE, SHOW_MORE_STEP, useGroupFold } from './useGroupFold'
import { groupSessions, type SessionGroup } from '../lib/format'
import { row } from '../test-fixtures'

const groupsOf = (rows: Parameters<typeof groupSessions>[0]): SessionGroup[] => groupSessions(rows)

describe('useGroupFold', () => {
  const setup = (rows: Parameters<typeof groupSessions>[0], activeId: string | null) => {
    const groups = groupsOf(rows)
    return renderHook(() => useGroupFold(groups, activeId, '/root', {}))
  }

  test('活跃会话分组默认展开，点击可切换折叠与查看更多', () => {
    const rows = [row({ id: 'a', path: '/root/a.jsonl', modified: 2, projectKey: '/p' })]
    const rendered = setup(rows, null)
    expect(rendered.result.current.visibleCount('/p')).toBe(GROUP_VISIBLE)
    expect(rendered.result.current.isFolded('/p')).toBe(false)

    act(() => rendered.result.current.toggleGroup('/p'))
    expect(rendered.result.current.isFolded('/p')).toBe(true)

    act(() => rendered.result.current.toggleGroup('/p'))
    expect(rendered.result.current.isFolded('/p')).toBe(false)

    act(() => rendered.result.current.showMore('/p'))
    expect(rendered.result.current.visibleCount('/p')).toBe(GROUP_VISIBLE + SHOW_MORE_STEP)

    act(() => rendered.result.current.collapseMore('/p'))
    expect(rendered.result.current.visibleCount('/p')).toBe(GROUP_VISIBLE)
  })
})
