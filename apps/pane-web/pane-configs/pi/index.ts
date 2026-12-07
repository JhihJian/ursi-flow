import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { PaneConfig } from '../types.ts'

const PI_HOOK_PATH = fileURLToPath(new URL('../../../../plugins/sidebar-title/pi/extension.ts', import.meta.url))

export const piPaneConfig: PaneConfig = {
  id: 'pi',
  label: 'Pi',
  prefix: 'pi',
  options: [
    { key: 'model', label: '模型', placeholder: '可选，如 anthropic/claude-sonnet-4' },
    { key: 'prompt', label: '初始指令', placeholder: '可选，启动后自动发送的首条消息' },
  ],
  buildCommand(ctx) {
    const bin = process.env.PI_BIN?.trim() || 'pi'
    const argv: string[] = [bin, '--session-id', ctx.sessionId]
    if (ctx.options.model?.trim()) argv.push('--model', ctx.options.model.trim())
    if (!ctx.locationUri.startsWith('ssh://') && existsSync(PI_HOOK_PATH)) {
      argv.push('-e', PI_HOOK_PATH)
    }
    if (ctx.options.prompt?.trim()) argv.push('--', ctx.options.prompt.trim())
    return { argv }
  },
}
