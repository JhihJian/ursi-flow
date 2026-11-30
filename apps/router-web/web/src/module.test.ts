import { describe, expect, it, vi } from 'vitest'
import {
  buildAuditRevisePrompt,
  buildNaturalSearchQuery,
  createRouterModule,
  ROUTER_TICKET_KIND,
  synthesizeDeterministicMandate,
} from './module'
import { createRouterController } from './store'
import type { RouterKbSnippet } from './types'

const SAMPLE_SNIPPETS: RouterKbSnippet[] = [
  {
    ref: 'netops/nm105.md',
    path: 'netops/nm105.md',
    title: 'nm105 网关运维与 dae 热加载规程',
    when: '涉及 nm105 登录、dae 规则修改或热加载时必读',
    kind: 'card',
    slicedSection: null,
    content: '## 关键路径\n- 配置：`/etc/dae/config.dae`\n- 严禁直接 kill -9 dae 主进程，改完必须执行 `dae reload`。',
    tags: ['nm105', 'dae', 'netops'],
    selected: true,
  },
]

describe('router-web 任务路由、知识丰富与 Plannotator 把关闭环', () => {
  it('导出标准 WorkspaceModule 契约与具名 commands', () => {
    const mod = createRouterModule({ apiBaseUrl: '/api/router-web' })
    expect(mod.id).toBe('router')
    expect(mod.context.kind).toBe(ROUTER_TICKET_KIND)
    expect(typeof mod.commands.ingestTask).toBe('function')
    expect(typeof mod.commands.ingestTrigger).toBe('function')
    expect(typeof mod.commands.openTicket).toBe('function')
  })

  it('不依赖固定三维标签，从任务单自由提炼检索词并合成上下文清晰的 Mandate', () => {
    const query = buildNaturalSearchQuery({
      title: '排查 nm105 dae 断流问题',
      tags: ['gateway', 'role:netops'],
      projectName: 'edge-gateway',
      locationUri: 'ssh://nm105/etc/dae',
    })
    expect(query).toContain('edge-gateway')
    expect(query).toContain('nm105')
    expect(query).toContain('netops')
    expect(query).toContain('dae')

    const mandate = synthesizeDeterministicMandate({
      rawTitle: '排查 nm105 dae 断流问题',
      rawLog: '用户反馈 443 端口偶发超时',
      tags: ['nm105', 'dae'],
      projectName: 'edge-gateway',
      locationUri: 'ssh://nm105/etc/dae',
      searchQuery: query,
      snippets: SAMPLE_SNIPPETS,
      executor: {
        target: 'agy',
        agentName: 'netops-operator',
        effort: 'high',
        cwd: '/data/dev/ursi-flow',
      },
    })
    expect(mandate).toContain('排查 nm105 dae 断流问题')
    expect(mandate).toContain('netops/nm105.md')
    expect(mandate).toContain('严禁直接 kill -9 dae 主进程')
  })

  it('完整闭环：ingestTask → searchKnowledge → approveAndDispatch → Audit 批注返工 → approveAndDeliver 回写 todo', async () => {
    const searchKnowledge = vi.fn().mockResolvedValue({
      headSha: 'abc1234',
      query: 'nm105 dae',
      total: 1,
      snippets: SAMPLE_SNIPPETS,
    })
    const dispatchAgent = vi
      .fn()
      .mockResolvedValueOnce({
        target: 'agy',
        sessionId: 'agy-sess-001',
        answer: '已完成初版排查：\n- 检查了 /etc/dae/config.dae\n- 已重启 dae 服务',
      })
      .mockResolvedValueOnce({
        target: 'agy',
        sessionId: 'agy-sess-002',
        answer: '已按批注返工：\n- 改用 `dae reload` 平滑重载\n- 确认 443 端口连通正常',
      })
    const syncTodoOutcome = vi.fn().mockResolvedValue(undefined)

    const controller = createRouterController('/api/router-web', 'test.router.loop', {
      searchKnowledge,
      dispatchAgent,
      syncTodoOutcome,
    })

    // 1. 从 todo-web 接入简短任务单
    const { ticketId } = await controller.ingestTask({
      taskId: 't-100',
      source: 'todo-web',
      title: 'nm105 dae 规则修复',
      tags: ['nm105', 'dae'],
      locationUri: 'ssh://nm105/etc/dae',
    })

    expect(searchKnowledge).toHaveBeenCalledTimes(1)
    let ticket = controller.getState().tickets.find((t) => t.id === ticketId)!
    expect(ticket.stage).toBe('awaiting_mandate')
    expect(ticket.kbSnippets).toHaveLength(1)
    expect(ticket.mandateMarkdown).toContain('nm105 网关运维与 dae 热加载规程')

    // 2. 批准 Mandate 并派发给 agent-web
    const dispatched = await controller.approveAndDispatch(ticketId)
    expect(dispatched).toBe(true)
    expect(dispatchAgent).toHaveBeenCalledTimes(1)
    expect(syncTodoOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 't-100', status: 'in_progress' }),
    )

    ticket = controller.getState().tickets.find((t) => t.id === ticketId)!
    expect(ticket.stage).toBe('awaiting_audit')
    expect(ticket.executor.sessionId).toBe('agy-sess-001')

    // 3. Plannotator Audit：在产出报告上框选划线与批注，打回给 Agent 返工
    controller.addAnnotation({
      ticketId,
      target: 'report',
      type: 'DELETION',
      quote: '已重启 dae 服务',
      lineStart: 3,
      lineEnd: 3,
    })
    controller.addAnnotation({
      ticketId,
      target: 'report',
      type: 'COMMENT',
      quote: '检查了 /etc/dae/config.dae',
      comment: '请补充 dae reload 后的连通性验证结果',
      lineStart: 2,
      lineEnd: 2,
    })

    const revisePrompt = buildAuditRevisePrompt({
      ticket: controller.getState().tickets.find((t) => t.id === ticketId)!,
      auditAnnotations: controller.getState().tickets.find((t) => t.id === ticketId)!.annotations,
      globalNote: '确保无断流',
    })
    expect(revisePrompt).toContain('划线删除 Redline')
    expect(revisePrompt).toContain('行内批注 Comment')
    expect(revisePrompt).toContain('请补充 dae reload 后的连通性验证结果')

    const revised = await controller.sendAuditFeedbackAndRevise(ticketId, '确保无断流')
    expect(revised).toBe(true)
    expect(dispatchAgent).toHaveBeenCalledTimes(2)

    ticket = controller.getState().tickets.find((t) => t.id === ticketId)!
    expect(ticket.stage).toBe('awaiting_audit')
    expect(ticket.revisionCount).toBe(1)
    expect(ticket.annotations).toHaveLength(0)
    expect(ticket.outputReport).toContain('平滑重载')

    // 4. Audit 验收通过，闭环回写 todo-web
    const delivered = await controller.approveAndDeliver(ticketId)
    expect(delivered).toBe(true)
    expect(syncTodoOutcome).toHaveBeenLastCalledWith(
      expect.objectContaining({
        taskId: 't-100',
        status: 'done',
      }),
    )
    ticket = controller.getState().tickets.find((t) => t.id === ticketId)!
    expect(ticket.stage).toBe('completed')
  })
})
