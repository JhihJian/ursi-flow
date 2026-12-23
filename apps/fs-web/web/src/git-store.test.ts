import { beforeEach, describe, expect, test, vi } from 'vitest'
import { ApiClientError, WorkspaceApi, type GitStatusDto, type WorkspaceInfo } from './api.ts'
import { badgeMapOf, ignoredSetOf, isPathIgnored, useGitStore } from './git-store.ts'
import { registerGitRefresh, useTreeStore } from './tree-store.ts'

function fakeApi(overrides: Partial<WorkspaceApi> = {}): WorkspaceApi {
  return Object.assign(new WorkspaceApi('/api/fs-web'), {
    list: vi.fn().mockResolvedValue({ entries: [] }),
    mkdir: vi.fn().mockResolvedValue({ name: 'sub', type: 'dir', size: 0, mtime: 0 }),
    rename: vi.fn().mockResolvedValue({ name: 'sub2', type: 'dir', size: 0, mtime: 0 }),
    delete: vi.fn().mockResolvedValue({ ok: true as const }),
    gitStatus: vi.fn().mockResolvedValue({
      isRepo: false,
      root: null,
      branch: null,
      ahead: 0,
      behind: 0,
      changes: [],
      ignored: [],
      additions: 0,
      deletions: 0,
    } satisfies GitStatusDto),
  }, overrides)
}

const LOCAL_WS: WorkspaceInfo = {
  id: 'local-1',
  label: 'local',
  provider: 'file',
  root: 'file:///tmp/local',
  ready: true,
}

const REMOTE_WS: WorkspaceInfo = {
  id: 'ssh-1',
  label: 'mac',
  provider: 'ssh',
  root: 'ssh://mac/Users/me/repo',
  ready: true,
}

describe('git-store 与远程目录降级', () => {
  beforeEach(() => {
    registerGitRefresh(useGitStore.getState())
    useGitStore.getState().reset()
    useTreeStore.setState({
      api: fakeApi(),
      workspaces: [],
      activeWorkspaceId: null,
      dirs: {},
      openDirs: [],
      selectedDirKey: null,
      lastError: null,
    })
  })

  test('501 git_unavailable 静默降级为无 git 视图，不设置 error 且清空旧快照', async () => {
    useGitStore.setState({
      snapshot: {
        isRepo: true,
        root: '/tmp/local',
        branch: 'main',
        ahead: 0,
        behind: 0,
        changes: [],
        ignored: [],
        additions: 0,
        deletions: 0,
      },
      error: '旧错误',
    })
    const api = fakeApi({
      gitStatus: vi.fn().mockRejectedValue(new ApiClientError('git_unavailable', 501, '该目录不支持 git 状态')),
    })

    await useGitStore.getState().refresh(api, REMOTE_WS.id)

    const state = useGitStore.getState()
    expect(state.snapshot).toBeNull()
    expect(state.error).toBeNull()
    expect(state.loading).toBe(false)
  })

  test('503 git_unavailable 保留失败状态，供摘要条显示重试', async () => {
    const api = fakeApi({
      gitStatus: vi.fn().mockRejectedValue(new ApiClientError('git_unavailable', 503, 'git 执行超时')),
    })

    await useGitStore.getState().refresh(api, LOCAL_WS.id)

    const state = useGitStore.getState()
    expect(state.error).toBe('git 执行超时')
    expect(state.loading).toBe(false)
  })

  test('切换到远程 ssh 目录时不请求 git-status，并清空上一个本机仓库的快照', async () => {
    const gitStatus = vi.fn().mockResolvedValue({
      isRepo: true,
      root: '/tmp/local',
      branch: 'main',
      ahead: 1,
      behind: 0,
      changes: [{ path: ['a.txt'], index: ' ', worktree: 'M', kind: 'file' }],
      ignored: [],
      additions: 2,
      deletions: 0,
    } satisfies GitStatusDto)
    const api = fakeApi({ gitStatus })
    useTreeStore.setState({ api, workspaces: [LOCAL_WS, REMOTE_WS] })

    useTreeStore.getState().selectWorkspace(LOCAL_WS.id)
    await vi.waitFor(() => expect(useGitStore.getState().snapshot?.branch).toBe('main'))
    expect(gitStatus).toHaveBeenCalledTimes(1)

    useTreeStore.getState().selectWorkspace(REMOTE_WS.id)
    await Promise.resolve()

    expect(gitStatus).toHaveBeenCalledTimes(1)
    expect(useGitStore.getState().snapshot).toBeNull()
    expect(useGitStore.getState().error).toBeNull()

    await useTreeStore.getState().refreshAll()
    await useTreeStore.getState().createDir(JSON.stringify([REMOTE_WS.id]), 'sub')
    expect(gitStatus).toHaveBeenCalledTimes(1)
  })

  test('远程 ssh 目录声明 capabilities.git 为 true 时自动请求并展示远程 git 快照', async () => {
    const remoteGitWs: WorkspaceInfo = {
      ...REMOTE_WS,
      capabilities: { git: true, exec: true },
    }
    const gitStatus = vi.fn().mockResolvedValue({
      isRepo: true,
      root: '/Users/me/repo',
      branch: 'feat/remote',
      ahead: 2,
      behind: 0,
      changes: [{ path: ['src', 'app.ts'], index: 'M', worktree: ' ', kind: 'file' }],
      ignored: [],
      additions: 5,
      deletions: 1,
    } satisfies GitStatusDto)
    const api = fakeApi({ gitStatus })
    useTreeStore.setState({ api, workspaces: [remoteGitWs] })

    useTreeStore.getState().selectWorkspace(remoteGitWs.id)
    await vi.waitFor(() => expect(useGitStore.getState().snapshot?.branch).toBe('feat/remote'))
    expect(gitStatus).toHaveBeenCalledTimes(1)
    expect(useGitStore.getState().error).toBeNull()
  })

  test('ignoredSetOf 与 isPathIgnored 支持目录及祖先继承判断，badgeMapOf 携带语义色调', () => {
    const ignored = ignoredSetOf([['node_modules'], ['apps', 'web', 'dist'], ['.env']])
    expect(isPathIgnored('', ignored)).toBe(false)
    expect(isPathIgnored('node_modules', ignored)).toBe(true)
    expect(isPathIgnored('node_modules/react/index.js', ignored)).toBe(true)
    expect(isPathIgnored('node_modules_extra', ignored)).toBe(false)
    expect(isPathIgnored('apps/web/dist/bundle.js', ignored)).toBe(true)
    expect(isPathIgnored('.env', ignored)).toBe(true)

    const badges = badgeMapOf([
      { path: ['src', 'a.ts'], index: 'M', worktree: ' ', kind: 'file' },
      { path: ['src', 'b.ts'], index: '?', worktree: '?', kind: 'file' },
      { path: ['src', 'c.ts'], index: 'U', worktree: 'U', kind: 'file' },
    ])
    expect(badges.get('src/a.ts')).toEqual({ code: 'M', tone: 'modified' })
    expect(badges.get('src/b.ts')).toEqual({ code: 'U', tone: 'added' })
    expect(badges.get('src/c.ts')).toEqual({ code: 'U', tone: 'conflict' })
    expect(badges.get('src')).toEqual({ code: '·', tone: 'dir', count: 3 })
  })

  test('discard 调用 gitDiscard 并刷新快照', async () => {
    const gitDiscard = vi.fn().mockResolvedValue({ ok: true as const })
    const gitStatus = vi.fn().mockResolvedValue({
      isRepo: true,
      root: '/tmp/local',
      branch: 'main',
      ahead: 0,
      behind: 0,
      changes: [],
      ignored: [],
      additions: 0,
      deletions: 0,
    } satisfies GitStatusDto)
    const api = fakeApi({ gitDiscard, gitStatus })

    await useGitStore.getState().discard(api, LOCAL_WS.id, ['src', 'a.ts'])

    expect(gitDiscard).toHaveBeenCalledWith(LOCAL_WS.id, ['src', 'a.ts'])
    expect(gitStatus).toHaveBeenCalledWith(LOCAL_WS.id)
    expect(useGitStore.getState().snapshot?.changes).toEqual([])
  })
})
