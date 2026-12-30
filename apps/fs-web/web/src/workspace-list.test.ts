import { describe, expect, it } from 'vitest'
import type { WorkspaceInfo } from './api.ts'
import { flattenWorkspaceHierarchy } from './workspace-list.tsx'

function ws(id: string, root: string): WorkspaceInfo {
  return { id, label: id, root, provider: root.startsWith('ssh://') ? 'ssh' : 'file', ready: true }
}

describe('flattenWorkspaceHierarchy', () => {
  it('按最长严格祖先建立直接层次关系并保持同级顺序', () => {
    const items = [
      ws('ursi-flow', 'file:///Users/a/data/github/ursi-flow'),
      ws('notes', 'file:///Users/a/notes'),
      ws('github', 'file:///Users/a/data/github'),
      ws('web', 'file:///Users/a/data/github/ursi-flow/apps/web'),
      ws('todo', 'file:///Users/a/data/github/todo-web'),
    ]

    const result = flattenWorkspaceHierarchy(items).map((entry) => [entry.workspace.id, entry.depth])
    expect(result).toEqual([
      ['notes', 0],
      ['github', 0],
      ['ursi-flow', 1],
      ['web', 2],
      ['todo', 1],
    ])
  })

  it('前缀相似但非目录边界的路径不误判为父子', () => {
    const items = [
      ws('app', 'file:///srv/app'),
      ws('app2', 'file:///srv/app2'),
    ]

    const result = flattenWorkspaceHierarchy(items).map((entry) => [entry.workspace.id, entry.depth])
    expect(result).toEqual([
      ['app', 0],
      ['app2', 0],
    ])
  })
})
