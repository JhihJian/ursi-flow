import { describe, expect, it, vi } from 'vitest'
import type { ShellHandle } from '@ursi/workspace-shell'
import {
  createTriggerModule,
  formatTriggerItemForTodoLog,
  parseWebhookJsonPayload,
  TRIGGER_ITEM_KIND,
} from './module'
import { fetchGithubIssues, parseGithubTarget } from './adapters'

function createMockShell(enabledModules: string[] = ['todo', 'router']): ShellHandle {
  const set = new Set(enabledModules)
  return {
    enabled: (id: string) => set.has(id),
    reveal: vi.fn(),
  }
}

describe('trigger-web 外部平台工单接入台', () => {
  it('导出符合 MODULE-CONTRACT 的模块对象、选中类型与 commands', () => {
    const mod = createTriggerModule({ storageKey: 'test.trigger.contract' })
    expect(mod.id).toBe('trigger')
    expect(mod.title).toBe('Triggers')
    expect(mod.context.kind).toBe(TRIGGER_ITEM_KIND)
    expect(typeof mod.commands.ingestExternalItem).toBe('function')
    expect(typeof mod.commands.openItem).toBe('function')

    const initialItems = mod.controller.getState().items
    expect(initialItems.length).toBeGreaterThanOrEqual(2)
    expect(initialItems.every((x) => x.sourceKind === 'github')).toBe(true)
  })

  it('支持从 GitHub 适配器同步拉取增量工单、按状态/类别/关键词筛选以及 JSON 解析', () => {
    const mod = createTriggerModule({ storageKey: 'test.trigger.sync' })
    const beforeCount = mod.controller.getState().items.length

    const syncRes = mod.controller.syncAdapters()
    expect(syncRes.addedCount).toBeGreaterThan(0)
    expect(mod.controller.getState().items.length).toBe(beforeCount + syncRes.addedCount)

    // 再次同步同一批内置增量池应当自动按 externalId 去重
    const secondSync = mod.controller.syncAdapters()
    expect(secondSync.addedCount).toBe(0)

    // 筛选测试
    mod.controller.setKindFilter('github')
    const ghItems = mod.controller.getFilteredItems()
    expect(ghItems.every((x) => x.sourceKind === 'github')).toBe(true)

    mod.controller.setKindFilter('all')
    mod.controller.setSearchQuery('nm105')
    const nm105Items = mod.controller.getFilteredItems()
    expect(nm105Items.length).toBeGreaterThan(0)
    expect(
      nm105Items.every(
        (x) =>
          x.title.toLowerCase().includes('nm105') ||
          x.rawBody.toLowerCase().includes('nm105') ||
          x.locationUri.toLowerCase().includes('nm105') ||
          x.tags.includes('nm105'),
      ),
    ).toBe(true)

    // 解析 JSON 载荷
    const parsed = parseWebhookJsonPayload(
      JSON.stringify([
        {
          externalId: 'GH-777',
          title: '边缘节点证书续期问题',
          priority: 'high',
          tags: ['nm105', 'tls'],
          projectName: 'edge-gateway',
          locationUri: 'ssh://nm105/etc/dae',
        },
      ]),
    )
    expect(parsed).toHaveLength(1)
    expect(parsed[0]?.externalId).toBe('GH-777')
    expect(parsed[0]?.sourceKind).toBe('github')
    expect(parsed[0]?.locationUri).toBe('ssh://nm105/etc/dae')
  })

  it('支持入列前校准并将工单加入 todo-web 跟踪 (host.enqueueTodoTask) 及批量入列', async () => {
    const enqueueTodoTask = vi.fn(async () => ({
      taskId: 'todo-task-101',
      projectId: 'proj-edge',
    }))

    const mod = createTriggerModule({
      storageKey: 'test.trigger.todo',
      host: { enqueueTodoTask },
    })

    const targetId = mod.commands.ingestExternalItem({
      externalId: 'GH-9901',
      sourceKind: 'github',
      title: '原始 Issue 标题',
      rawBody: 'Issue 原文：nm105 网关 DNS 解析异常',
      requester: 'github:@zhangsan',
      priority: 'medium',
      tags: ['github'],
      projectName: 'edge-gateway',
      locationUri: 'ssh://nm105/etc/dae',
    })

    // 入列前校准：修改标题、提升优先级、补充自由标签与远程位置契约 URI
    mod.controller.updateItemCalibration(targetId, {
      title: '校准后：排查 nm105 网关 dae DNS 分流策略',
      priority: 'high',
      tags: ['nm105', 'dae', 'netops'],
      locationUri: 'ssh://nm105/etc/dae',
    })

    const res = await mod.controller.enqueueItemToTodo(targetId)
    expect(res.taskId).toBe('todo-task-101')
    expect(enqueueTodoTask).toHaveBeenCalledTimes(1)
    expect(enqueueTodoTask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '[GH-9901] 校准后：排查 nm105 网关 dae DNS 分流策略',
        priority: 'high',
        tags: ['nm105', 'dae', 'netops'],
        projectName: 'edge-gateway',
        locationUri: 'ssh://nm105/etc/dae',
      }),
    )

    const updated = mod.controller.getState().items.find((x) => x.id === targetId)!
    expect(updated.status).toBe('queued_todo')
    expect(updated.linkedTodoTaskId).toBe('todo-task-101')
    expect(formatTriggerItemForTodoLog(updated)).toContain('ssh://nm105/etc/dae')

    // 批量入列
    const idA = mod.commands.ingestExternalItem({ externalId: 'BATCH-1', title: '批量单 1' })
    const idB = mod.commands.ingestExternalItem({ externalId: 'BATCH-2', title: '批量单 2' })
    const batchRes = await mod.controller.batchEnqueueToTodo([idA, idB])
    expect(batchRes).toHaveLength(2)
    expect(enqueueTodoTask).toHaveBeenCalledTimes(3)
  })

  it('支持「加入 Todo 并立即转交 Router」以及工作区外壳 actions 的 disabledReason 校验', async () => {
    const enqueueTodoTask = vi.fn(async () => ({
      taskId: 'todo-task-202',
      projectId: 'proj-ursi',
    }))
    const routeTrigger = vi.fn(async () => ({
      ticketId: 'router-tkt-303',
    }))

    const mod = createTriggerModule({
      storageKey: 'test.trigger.router',
      host: { enqueueTodoTask, routeTrigger },
    })

    const itemId = mod.commands.ingestExternalItem({
      externalId: 'GH-999',
      sourceKind: 'github',
      title: 'nm105 eBPF 丢包修复',
      rawBody: 'interface eth0 drop rate > 5%',
      priority: 'high',
      tags: ['nm105', 'ebpf'],
      projectName: 'edge-gateway',
      locationUri: 'ssh://nm105/etc/dae',
    })

    const combined = await mod.controller.enqueueAndRouteItem(itemId)
    expect(combined).toEqual({
      taskId: 'todo-task-202',
      ticketId: 'router-tkt-303',
    })
    expect(routeTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceId: 'GH-999',
        title: 'nm105 eBPF 丢包修复',
        locationUri: 'ssh://nm105/etc/dae',
        todoTaskId: 'todo-task-202',
      }),
    )

    const itemAfter = mod.controller.getState().items.find((x) => x.id === itemId)!
    expect(itemAfter.status).toBe('routed')
    expect(itemAfter.linkedTodoTaskId).toBe('todo-task-202')
    expect(itemAfter.linkedRouterTicketId).toBe('router-tkt-303')

    // 验证外壳 Action disabledReason
    const selection = { kind: TRIGGER_ITEM_KIND, id: itemId, label: itemAfter.title }
    const enqueueAndRouteAction = mod.actions?.find(
      (a) => a.id === 'trigger.enqueue-and-route',
    )!
    const shellAllEnabled = createMockShell(['todo', 'router'])
    expect(enqueueAndRouteAction.appliesTo(selection, shellAllEnabled)).toBe(true)

    const shellWithoutRouter = createMockShell(['todo'])
    expect(enqueueAndRouteAction.disabledReason?.(selection, shellWithoutRouter)).toContain(
      'Router 模块未在当前 profile 中启用',
    )

    expect(enqueueAndRouteAction.disabledReason?.(selection, shellAllEnabled)).toBeNull()
  })

  it('支持直连 GitHub Issues API：解析目标、拉取单条 Issue 与仓库同步去重', async () => {
    expect(parseGithubTarget('octocat/Hello-World')).toEqual({
      owner: 'octocat',
      repo: 'Hello-World',
      issueNumber: undefined,
    })
    expect(parseGithubTarget('https://github.com/octocat/Hello-World/issues/42')).toEqual({
      owner: 'octocat',
      repo: 'Hello-World',
      issueNumber: 42,
    })
    expect(parseGithubTarget('octocat/Hello-World#7')).toEqual({
      owner: 'octocat',
      repo: 'Hello-World',
      issueNumber: 7,
    })

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/issues/42')) {
        return new Response(
          JSON.stringify({
            number: 42,
            title: 'Fix remote ssh:// URI parsing',
            body: 'Details about ssh:// URI handling',
            html_url: 'https://github.com/octocat/Hello-World/issues/42',
            user: { login: 'octocat' },
            labels: [{ name: 'p0' }, { name: 'bug' }],
            created_at: '2026-11-30T10:00:00Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify([
          {
            number: 101,
            title: 'Support GitHub token auth',
            body: 'Allow optional PAT',
            html_url: 'https://github.com/octocat/Hello-World/issues/101',
            user: { login: 'alice' },
            labels: [{ name: 'enhancement' }],
            created_at: '2026-11-30T11:00:00Z',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const single = await fetchGithubIssues({
      target: 'https://github.com/octocat/Hello-World/issues/42',
      token: 'ghp_test',
      fetchImpl: mockFetch,
    })
    expect(single.repo).toBe('octocat/Hello-World')
    expect(single.items[0]).toMatchObject({
      externalId: 'octocat/Hello-World#42',
      externalUrl: 'https://github.com/octocat/Hello-World/issues/42',
      priority: 'high',
      requester: '@octocat',
    })

    const mod = createTriggerModule({ storageKey: 'test.trigger.github' })
    const connectRes = await mod.controller.connectGithubTarget({
      target: 'https://github.com/octocat/Hello-World/issues/42',
      fetchImpl: mockFetch,
    })
    expect(connectRes.addedCount).toBe(1)
    const connectedItem = mod.controller.getState().items.find((x) => x.id === connectRes.ids[0])!
    expect(connectedItem.externalUrl).toBe('https://github.com/octocat/Hello-World/issues/42')
    expect(formatTriggerItemForTodoLog(connectedItem)).toContain(
      'https://github.com/octocat/Hello-World/issues/42',
    )

    // 配置仓库适配器并同步，应拉取 #101 并自动去重
    const repoAdapter = mod.controller.addCustomAdapter({
      name: 'Hello-World Repo',
      kind: 'github',
      repo: 'octocat/Hello-World',
    })
    const sync1 = await mod.controller.syncGithubAdapters(repoAdapter.id, mockFetch)
    expect(sync1.addedCount).toBe(1)
    const sync2 = await mod.controller.syncGithubAdapters(repoAdapter.id, mockFetch)
    expect(sync2.addedCount).toBe(0)
  })
})
