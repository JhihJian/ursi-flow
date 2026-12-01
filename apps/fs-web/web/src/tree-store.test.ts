import { describe, expect, it } from 'vitest'
import { makeKey } from './api.ts'
import { flattenOpen } from './tree-store.ts'

describe('flattenOpen', () => {
  it('keeps the root row visible when the root directory is collapsed', () => {
    const rootKey = makeKey('ws-hash-123', [])
    const dirs = {
      [rootKey]: {
        status: 'ready' as const,
        entries: [{ name: 'README.md', type: 'file' as const, size: 10, mtime: 1 }],
      },
    }

    const expanded = flattenOpen([{ key: rootKey, depth: 0 }], dirs, rootKey)
    expect(expanded.map((row) => row.key)).toEqual([rootKey, makeKey('ws-hash-123', ['README.md'])])
    expect(expanded[0]?.isOpen).toBe(true)

    const collapsed = flattenOpen([], dirs, rootKey)
    expect(collapsed.map((row) => row.key)).toEqual([rootKey])
    expect(collapsed[0]?.isOpen).toBe(false)
  })
})
