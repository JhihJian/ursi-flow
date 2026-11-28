// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { act } from 'react'
import { renderHook } from './test-utils'
import { CHAIN_PREFIX, GROUP_VISIBLE, useGroupFold } from './useGroupFold'
import { groupSessions, type SessionGroup } from '../lib/format'
import { row } from '../test-fixtures'

/**
 * 组折叠与链折叠的规则：
 * - 组：用户记录优先于默认（默认是含 activeId 的组展开），搜索时全部展开。
 * - 链：默认折叠；强制展开（含 activeId 或活会话）压过用户记录。
 */

const groupsOf = (rows: Parameters<typeof groupSessions>[0]): SessionGroup[] => groupSessions(rows)

describe('useGroupFold 的链折叠', () => {
  const setup = (rows: Parameters<typeof groupSessions>[0], activeId: string | null) => {
    const groups = groupsOf(rows)
    return renderHook(() => useGroupFold(groups, activeId, '/root', {}))
  }

  test('链默认折叠，强制展开（含 activeId）压过用户折叠记录', async () => {
    const parent = row({ id: 'parent', path: '/root/p.jsonl', modified: 2, projectKey: '/p' })
    const child = row({ id: 'child', path: '/root/c.jsonl', parentFile: parent.path, modified: 1, projectKey: '/p' })
    const rendered = setup([parent, child], null)
    const chainKey = `${CHAIN_PREFIX}parent`

    // 默认折叠。
    expect(rendered.result.current.isChainFolded(chainKey, false)).toBe(true)
    // 用户手动展开后：记录为展开。
    rendered.rerender()
    act(() => rendered.result.current.toggleChain(chainKey))
    expect(rendered.result.current.isChainFolded(chainKey, false)).toBe(false)
    // 用户再折叠成收起，但强制展开条件命中时仍展开。
    act(() => rendered.result.current.toggleChain(chainKey))
    expect(rendered.result.current.isChainFolded(chainKey, true)).toBe(false)
  })

  test('toggleChain 翻转基于当前默认（折叠），连续两次回到原状', async () => {
    const parent = row({ id: 'parent', path: '/root/p2.jsonl', modified: 2, projectKey: '/p' })
    const child = row({ id: 'child', path: '/root/c2.jsonl', parentFile: parent.path, modified: 1, projectKey: '/p' })
    const rendered = setup([parent, child], null)
    const chainKey = `${CHAIN_PREFIX}parent`
    act(() => rendered.result.current.toggleChain(chainKey))
    expect(rendered.result.current.isChainFolded(chainKey, false)).toBe(false)
    act(() => rendered.result.current.toggleChain(chainKey))
    expect(rendered.result.current.isChainFolded(chainKey, false)).toBe(true)
  })

  test('链键与组键互不干扰，visibleCount 不变', () => {
    const rows = [row({ id: 'a', path: '/root/a.jsonl', modified: 2, projectKey: '/p' })]
    const rendered = setup(rows, null)
    expect(rendered.result.current.visibleCount('/p')).toBe(GROUP_VISIBLE)
    const chainKey = `${CHAIN_PREFIX}a`
    expect(rendered.result.current.isChainFolded(chainKey, false)).toBe(true)
    expect(rendered.result.current.isFolded('/p')).toBe(true)
  })
})
