// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { act } from 'react'
import { renderHook } from './test-utils'
import { GROUP_VISIBLE, SHOW_MORE_STEP, useGroupFold } from './useGroupFold'

describe('useGroupFold', () => {
  test('默认显示前 GROUP_VISIBLE 条，点击可加载更多或收起', () => {
    const rendered = renderHook(() => useGroupFold('/pi'))
    expect(rendered.result.current.visibleCount('/p')).toBe(GROUP_VISIBLE)

    act(() => rendered.result.current.showMore('/p'))
    expect(rendered.result.current.visibleCount('/p')).toBe(GROUP_VISIBLE + SHOW_MORE_STEP)

    act(() => rendered.result.current.collapseMore('/p'))
    expect(rendered.result.current.visibleCount('/p')).toBe(GROUP_VISIBLE)
  })
})
