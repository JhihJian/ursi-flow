import { describe, expect, it, vi } from 'vitest'
import {
  buildResultRevisePrompt,
  createRouterModule,
  ROUTER_TICKET_KIND,
} from './module'
import { createRouterController } from './store'

describe('router-web 极简把关与派发闭环', () => {
  it('导出标准 WorkspaceModule 契约与极简 commands (submit / openTicket)', () => {
    const mod = createRouterModule({ apiBaseUrl: '/api/router-web' })
    expect(mod.id).toBe('router')
    expect(mod.context.kind).toBe(ROUTER_TICKET_KIND)
    expect(typeof mod.commands.submit).toBe('function')
    expect(typeof mod.commands.openTicket).toBe('function')
  })

  it('无外部依赖（Standalone 模式）下可仅凭 title + brief 建单并手工走通闭环', async () => {
    const onTicketClosed = vi.fn()
    const controller = createRouterController('/api/router-web', 'test.router.standalone', {
      onTicketClosed,
    })

    const { ticketId } = await controller.submit({
      title: '修复连接池超时释放',
      brief: '高并发场景下空闲连接未按预期回收',
    })

    let ticket = controller.getState().tickets.find((t) => t.id === ticketId)!
    expect(ticket.stage).toBe('plan_review')
    expect(ticket.references).toHaveLength(0)
    expect(ticket.planMarkdown).toContain('修复连接池超时释放')

    await controller.approveAndDispatch(ticketId)
    ticket = controller.getState().tickets.find((t) => t.id === ticketId)!
    expect(ticket.stage).toBe('running')

    controller.submitManualResult(ticketId, {
      output: '已调整 idleTimeout 为 30s 并补充释放断言',
      diff: '@@ -1,2 +1,2 @@\n-idleTimeout: 0\n+idleTimeout: 30000',
    })
    ticket = controller.getState().tickets.find((t) => t.id === ticketId)!
    expect(ticket.stage).toBe('result_review')

    await controller.closeTicket(ticketId, 'delivered', '验证通过')
    ticket = controller.getState().tickets.find((t) => t.id === ticketId)!
    expect(ticket.stage).toBe('closed')
    expect(ticket.resolution).toBe('delivered')
    expect(onTicketClosed).toHaveBeenCalledTimes(1)
  })

  it('接入可选 ContextProvider 与 Executor 端口：按需补充上下文、执行、批注返工并闭环', async () => {
    const contextProvider = vi.fn().mockResolvedValue([
      {
        id: 'ref-1',
        title: '网关热加载规范',
        content: '修改配置后必须执行平滑 reload，禁止直接 kill -9。',
        source: 'docs',
      },
    ])
    const executor = vi
      .fn()
      .mockResolvedValueOnce({
        runId: 'run-001',
        output: '已完成排查：\n- 检查了配置\n- 已重启服务',
      })
      .mockResolvedValueOnce({
        runId: 'run-002',
        output: '已按批注返工：\n- 改用平滑 reload\n- 确认连通正常',
      })
    const onTicketClosed = vi.fn()

    const controller = createRouterController(
      '/api/router-web',
      'test.router.ports',
      { contextProvider, executor, onTicketClosed },
      [{ id: 'runner-a', label: 'Runner A' }],
    )

    const { ticketId } = await controller.submit({
      title: '网关规则热更新异常',
      brief: '443 端口偶发超时',
      tags: ['gateway'],
    })

    // 按需检索参考资料
    await controller.searchReferences(ticketId)
    expect(contextProvider).toHaveBeenCalledTimes(1)
    let ticket = controller.getState().tickets.find((t) => t.id === ticketId)!
    expect(ticket.references).toHaveLength(1)
    expect(ticket.planMarkdown).toContain('网关热加载规范')

    // 派发执行
    await controller.approveAndDispatch(ticketId)
    expect(executor).toHaveBeenCalledTimes(1)
    ticket = controller.getState().tickets.find((t) => t.id === ticketId)!
    expect(ticket.stage).toBe('result_review')
    expect(ticket.runId).toBe('run-001')

    // 产出批注并返工
    controller.addAnnotation({
      ticketId,
      target: 'output',
      type: 'DELETION',
      quote: '已重启服务',
      lineStart: 3,
      lineEnd: 3,
    })
    controller.addAnnotation({
      ticketId,
      target: 'output',
      type: 'COMMENT',
      quote: '检查了配置',
      comment: '请补充 reload 后的连通性验证',
      lineStart: 2,
      lineEnd: 2,
    })

    const prompt = buildResultRevisePrompt({
      ticket: controller.getState().tickets.find((t) => t.id === ticketId)!,
      annotations: controller.getState().tickets.find((t) => t.id === ticketId)!.annotations,
      globalNote: '确保无断流',
    })
    expect(prompt).toContain('请补充 reload 后的连通性验证')

    const revised = await controller.sendResultFeedbackAndRevise(ticketId, '确保无断流')
    expect(revised.ok).toBe(true)
    expect(executor).toHaveBeenCalledTimes(2)
    ticket = controller.getState().tickets.find((t) => t.id === ticketId)!
    expect(ticket.revisionCount).toBe(1)
    expect(ticket.runId).toBe('run-002')

    // 验收交付
    await controller.closeTicket(ticketId, 'delivered')
    expect(onTicketClosed).toHaveBeenCalledWith(
      expect.objectContaining({ id: ticketId, stage: 'closed', resolution: 'delivered' }),
    )
  })
})
