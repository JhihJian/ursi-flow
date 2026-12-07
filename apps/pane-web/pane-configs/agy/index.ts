import type { PaneConfig } from '../types.ts'

export const agyPaneConfig: PaneConfig = {
  id: 'agy',
  label: 'Antigravity',
  prefix: 'agy',
  options: [
    { key: 'model', label: '模型', placeholder: '可选，如 gemini-4-hydrogen-medium' },
    { key: 'prompt', label: '初始指令', placeholder: '可选，启动后自动发送的首条消息' },
  ],
  buildCommand(ctx) {
    const bin = process.env.AGY_BIN?.trim() || 'agy'
    const argv: string[] = [bin]
    if (!ctx.isNew) argv.push('--conversation', ctx.sessionId)
    if (ctx.options.model?.trim()) argv.push('--model', ctx.options.model.trim())
    if (ctx.options.prompt?.trim()) argv.push('-i', ctx.options.prompt.trim())
    return { argv }
  },
}
