import { describe, expect, it } from 'vitest'
import { parse } from '@ursi/location'
import { keyAppend, keySegments, makeKey } from './api.ts'
import { flattenOpen, resolveSelectedLocationUri } from './tree-store.ts'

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

describe('resolveSelectedLocationUri', () => {
  const workspaces = [
    {
      id: 'ws-local',
      label: 'local',
      root: 'file:///data/dev/proj',
      provider: 'file' as const,
      ready: true,
    },
    {
      id: 'ws-ssh',
      label: 'nm105',
      root: 'ssh://nm105/srv/app',
      provider: 'ssh' as const,
      ready: true,
    },
  ]
  const locationOf = (key: string) => {
    const { workspaceId: wsId, path: rest } = keySegments(key)
    const ws = workspaces.find((item) => item.id === wsId)
    if (!ws) return null
    const base = parse(ws.root)
    if (rest.length === 0) return base
    return parse(`${base.uri.replace(/\/$/, '')}/${rest.join('/')}`)
  }

  it('无激活 workspace 时返回 null，未选中节点时回退根目录', () => {
    expect(
      resolveSelectedLocationUri({
        workspaces,
        activeWorkspaceId: null,
        selectedDirKey: null,
        dirs: {},
        locationOf,
      }),
    ).toBeNull()

    expect(
      resolveSelectedLocationUri({
        workspaces,
        activeWorkspaceId: 'ws-local',
        selectedDirKey: null,
        dirs: {},
        locationOf,
      }),
    ).toBe('file:///data/dev/proj')
  })

  it('选中目录取自身位置，选中文件取其父目录位置', () => {
    const rootKey = makeKey('ws-ssh', [])
    const dirKey = keyAppend(rootKey, 'src')
    const fileKey = keyAppend(rootKey, 'README.md')
    const dirs = {
      [rootKey]: {
        status: 'ready' as const,
        entries: [
          { name: 'src', type: 'dir' as const, size: 0, mtime: 1 },
          { name: 'README.md', type: 'file' as const, size: 10, mtime: 1 },
        ],
      },
    }

    expect(
      resolveSelectedLocationUri({
        workspaces,
        activeWorkspaceId: 'ws-ssh',
        selectedDirKey: dirKey,
        dirs,
        locationOf,
      }),
    ).toBe('ssh://nm105/srv/app/src')

    expect(
      resolveSelectedLocationUri({
        workspaces,
        activeWorkspaceId: 'ws-ssh',
        selectedDirKey: fileKey,
        dirs,
        locationOf,
      }),
    ).toBe('ssh://nm105/srv/app')
  })
})
