import { afterEach, describe, expect, it, vi } from 'vitest'
import { parse } from '@ursi/location'
import { keyAppend, keySegments, makeKey, type WorkspaceApi } from './api.ts'
import { flattenOpen, registerGitRefresh, resolveSelectedLocationUri, useTreeStore } from './tree-store.ts'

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

  it('无激活 workspace 或面板折叠时返回 null，展开且有激活 workspace 时返回其根目录', () => {
    expect(
      resolveSelectedLocationUri({
        activeWorkspaceId: null,
        panelVisible: true,
        locationOf,
      }),
    ).toBeNull()

    expect(
      resolveSelectedLocationUri({
        activeWorkspaceId: 'ws-local',
        panelVisible: false,
        locationOf,
      }),
    ).toBeNull()

    expect(
      resolveSelectedLocationUri({
        activeWorkspaceId: 'ws-local',
        panelVisible: true,
        locationOf,
      }),
    ).toBe('file:///data/dev/proj')

    expect(
      resolveSelectedLocationUri({
        activeWorkspaceId: 'ws-ssh',
        panelVisible: true,
        locationOf,
      }),
    ).toBe('ssh://nm105/srv/app')
  })

  it('文件树侧面板选中子目录或文件不影响全局位置上下文', () => {
    const rootKey = makeKey('ws-ssh', [])
    const dirKey = keyAppend(rootKey, 'src')
    const fileKey = keyAppend(rootKey, 'README.md')
    const state = {
      activeWorkspaceId: 'ws-ssh',
      panelVisible: true,
      selectedDirKey: dirKey,
      dirs: {
        [rootKey]: {
          status: 'ready' as const,
          entries: [
            { name: 'src', type: 'dir' as const, size: 0, mtime: 1 },
            { name: 'README.md', type: 'file' as const, size: 10, mtime: 1 },
          ],
        },
      },
      locationOf,
    }

    const fileState = { ...state, selectedDirKey: fileKey }
    expect(resolveSelectedLocationUri(state)).toBe('ssh://nm105/srv/app')
    expect(resolveSelectedLocationUri(fileState)).toBe('ssh://nm105/srv/app')
  })
})

describe('activeWorkspaceId persistence', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('优先恢复 localStorage 中记录且 ready 的目录，失效时回退首个 ready 目录', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, val: string) => { store.set(key, val) },
        removeItem: (key: string) => { store.delete(key) },
      },
    })

    const wsList = [
      { id: 'ws-a', label: 'A', root: 'file:///a', provider: 'file' as const, ready: true },
      { id: 'ws-b', label: 'B', root: 'file:///b', provider: 'file' as const, ready: true },
    ]
    const mockApi = {
      workspaces: vi.fn().mockResolvedValue(wsList),
      list: vi.fn().mockResolvedValue([]),
      gitStatus: vi.fn().mockResolvedValue({ isRepo: false, branch: '', changes: [] }),
    } as unknown as WorkspaceApi

    registerGitRefresh({ reset: vi.fn(), refresh: vi.fn().mockResolvedValue(undefined) })
    useTreeStore.setState({ api: mockApi, workspaces: [], activeWorkspaceId: null })
    useTreeStore.getState().selectWorkspace('ws-b')
    expect(store.get('fs-web.activeWorkspaceId')).toBe('ws-b')

    useTreeStore.setState({ workspaces: [], activeWorkspaceId: null })
    await useTreeStore.getState().loadWorkspaces()
    expect(useTreeStore.getState().activeWorkspaceId).toBe('ws-b')

    store.set('fs-web.activeWorkspaceId', 'ws-missing')
    useTreeStore.setState({ workspaces: [], activeWorkspaceId: null })
    await useTreeStore.getState().loadWorkspaces()
    expect(useTreeStore.getState().activeWorkspaceId).toBe('ws-a')
  })
})
