import { describe, expect, it, vi } from 'vitest'
import { resolveFollowTargetAndFile } from './follow-path.ts'
import { registerGitRefresh, useTreeStore } from './tree-store.ts'
import { ApiClientError, type WorkspaceApi, type WorkspaceInfo } from './api.ts'

describe('resolveFollowTargetAndFile', () => {
  it('目录本身不带文件段', () => {
    expect(resolveFollowTargetAndFile('ssh://nm105/srv/app')).toEqual({
      dirUri: 'ssh://nm105/srv/app',
      segments: null,
    })
  })

  it('相对路径与 ./ ../ 解析在 root 内时保留 root 为基底', () => {
    expect(resolveFollowTargetAndFile('ssh://nm105/srv/app', './src/main.rs')).toEqual({
      dirUri: 'ssh://nm105/srv/app',
      segments: ['src', 'main.rs'],
    })
    expect(resolveFollowTargetAndFile('ssh://nm105/srv/app', 'src/../README.md')).toEqual({
      dirUri: 'ssh://nm105/srv/app',
      segments: ['README.md'],
    })
  })

  it('绝对路径落在 root 内时拆出相对段', () => {
    expect(resolveFollowTargetAndFile('file:///data/dev/ursi-flow', '/data/dev/ursi-flow/apps/fs-web/SPEC.md')).toEqual({
      dirUri: 'file:///data/dev/ursi-flow',
      segments: ['apps', 'fs-web', 'SPEC.md'],
    })
  })

  it('路径超出 root 时回退到目标文件的父目录', () => {
    expect(resolveFollowTargetAndFile('ssh://nm105/srv/app', '/etc/nginx/nginx.conf')).toEqual({
      dirUri: 'ssh://nm105/etc/nginx',
      segments: ['nginx.conf'],
    })
  })
})

describe('useTreeStore follow 懒同步', () => {
  it('面板折叠时只记录 followTarget 不发请求，展开后再触发 followWorkspace', async () => {
    registerGitRefresh({ refresh: async () => {}, reset: () => {} })
    const followResult: WorkspaceInfo = {
      id: 'id-b',
      label: 'app',
      provider: 'ssh',
      root: 'ssh://nm105/srv/app',
      ready: true,
      ephemeral: true,
    }
    const followWorkspace = vi.fn(async () => followResult)
    const list = vi.fn(async () => ({ entries: [] }))
    const api = { followWorkspace, list } as unknown as WorkspaceApi

    useTreeStore.setState({
      api,
      workspaces: [],
      activeWorkspaceId: null,
      panelVisible: false,
      followEnabled: true,
      followTarget: null,
      followLoading: false,
      followError: null,
    })

    useTreeStore.getState().syncLocation({ uri: 'ssh://nm105/srv/app', source: 'tmux', label: 'nm105:main' })
    expect(followWorkspace).not.toHaveBeenCalled()
    expect(useTreeStore.getState().followTarget?.uri).toBe('ssh://nm105/srv/app')

    useTreeStore.getState().setPanelVisible(true)
    await vi.waitFor(() => {
      expect(followWorkspace).toHaveBeenCalledWith('ssh://nm105/srv/app', 'nm105:main')
    })
    expect(useTreeStore.getState().followError).toBeNull()
    expect(useTreeStore.getState().activeWorkspaceId).toBe('id-b')
  })

  it('目标目录已不存在时不报错，且不再重复请求', async () => {
    registerGitRefresh({ refresh: async () => {}, reset: () => {} })
    const followWorkspace = vi.fn(async () => {
      throw new ApiClientError('not_found', 404, '路径不存在：/Users/x/data/dev/ursi-flow')
    })
    const api = { followWorkspace, list: vi.fn(async () => ({ entries: [] })) } as unknown as WorkspaceApi

    useTreeStore.setState({
      api,
      workspaces: [],
      activeWorkspaceId: null,
      panelVisible: true,
      followEnabled: true,
      followTarget: null,
      followLoading: false,
      followError: null,
    })

    const target = { uri: 'ssh://maco/data/dev/ursi-flow', source: 'tmux', label: 'maco:ursi-flow' }
    useTreeStore.getState().syncLocation(target)
    await vi.waitFor(() => expect(followWorkspace).toHaveBeenCalledTimes(1))

    // 目录不存在是「跟不到」，不是错误：侧栏不弹红条。
    expect(useTreeStore.getState().followError).toBeNull()
    expect(useTreeStore.getState().followLoading).toBe(false)

    // 同一位置不再问第二次：终端可能每帧都同步过来。
    useTreeStore.getState().syncLocation({ ...target, label: 'maco:other' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(followWorkspace).toHaveBeenCalledTimes(1)
  })
})
