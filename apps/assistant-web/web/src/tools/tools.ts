import type { AgentTool } from '../core/types.ts'
import type { DomBridge } from './types.ts'

/**
 * 将 DomBridge 的 8 个原语包装为 AgentCore 可直接调度的标准 AgentTool 集合。
 */
export function createBrowserTools(bridge: DomBridge): AgentTool[] {
  return [
    {
      name: 'snapshot',
      description: '获取当前页面或指定语义区域的可交互无障碍结构快照，并返回带 ref 编号的紧凑文本树。',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', description: '可选区域名或选择器，如 "dialog"、"main"、"#form"' },
          maxDepth: { type: 'number', description: '最大遍历深度' },
        },
      },
      execute: async (_id, args) => {
        return bridge.snapshot({
          scope: typeof args.scope === 'string' ? args.scope : undefined,
          maxDepth: typeof args.maxDepth === 'number' ? args.maxDepth : undefined,
        })
      },
    },
    {
      name: 'find',
      description: '按语义角色、可访问名称或文本关键词检索当前页面中的匹配元素，返回 ref 列表。',
      parameters: {
        type: 'object',
        properties: {
          role: { type: 'string' },
          name: { type: 'string' },
          text: { type: 'string' },
          scope: { type: 'string' },
          limit: { type: 'number' },
        },
      },
      execute: async (_id, args) => {
        return bridge.find({
          role: typeof args.role === 'string' ? args.role : undefined,
          name: typeof args.name === 'string' ? args.name : undefined,
          text: typeof args.text === 'string' ? args.text : undefined,
          scope: typeof args.scope === 'string' ? args.scope : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        })
      },
    },
    {
      name: 'read',
      description: '读取指定 ref 节点的完整文本、表单当前值或下拉框全部可选项。',
      parameters: {
        type: 'object',
        required: ['ref'],
        properties: {
          ref: { type: 'string', description: 'snapshot 或 find 返回的节点编号，如 r3' },
        },
      },
      execute: async (_id, args) => bridge.read(String(args.ref ?? '')),
    },
    {
      name: 'fill',
      description: '向输入框、文本框、下拉框或复选框写入值，并触发受控框架事件。',
      parameters: {
        type: 'object',
        required: ['ref', 'value'],
        properties: {
          ref: { type: 'string' },
          value: { type: ['string', 'boolean'] },
        },
      },
      execute: async (_id, args) =>
        bridge.fill(
          String(args.ref ?? ''),
          typeof args.value === 'boolean' ? args.value : String(args.value ?? ''),
        ),
    },
    {
      name: 'click',
      description: '点击按钮、链接、选项卡或折叠控件。',
      parameters: {
        type: 'object',
        required: ['ref'],
        properties: {
          ref: { type: 'string' },
        },
      },
      execute: async (_id, args) => bridge.click(String(args.ref ?? '')),
    },
    {
      name: 'scroll',
      description: '滚动整页或指定容器以暴露视口外元素。',
      parameters: {
        type: 'object',
        required: ['direction'],
        properties: {
          ref: { type: 'string' },
          direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'] },
        },
      },
      execute: async (_id, args) =>
        bridge.scroll({
          ref: typeof args.ref === 'string' ? args.ref : undefined,
          direction: (args.direction as 'up' | 'down' | 'top' | 'bottom') ?? 'down',
        }),
    },
    {
      name: 'wait',
      description: '等待页面异步加载完成（aria-busy 结束）或目标语义元素出现。',
      parameters: {
        type: 'object',
        properties: {
          idle: { type: 'boolean' },
          role: { type: 'string' },
          name: { type: 'string' },
          text: { type: 'string' },
          timeoutMs: { type: 'number' },
        },
      },
      execute: async (_id, args) =>
        bridge.wait({
          idle: typeof args.idle === 'boolean' ? args.idle : undefined,
          role: typeof args.role === 'string' ? args.role : undefined,
          name: typeof args.name === 'string' ? args.name : undefined,
          text: typeof args.text === 'string' ? args.text : undefined,
          timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        }),
    },
    {
      name: 'dispatch',
      description: '调用宿主或当前激活模块显式授权的动作或导航能力。',
      requiresConfirm: true,
      parameters: {
        type: 'object',
        required: ['action'],
        properties: {
          action: { type: 'string' },
          args: { type: 'object' },
        },
      },
      execute: async (_id, args) =>
        bridge.dispatch(
          String(args.action ?? ''),
          (args.args && typeof args.args === 'object' ? args.args : {}) as Record<string, unknown>,
        ),
    },
  ]
}
