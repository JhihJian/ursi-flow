import type { PaneConfig } from './types.ts'

export const shellPaneConfig: PaneConfig = {
  id: 'shell',
  label: '终端',
  prefix: 'sh',
  buildCommand() {
    const shellBin = process.env.SHELL?.trim() || 'zsh'
    return {
      argv: [shellBin],
    }
  },
}
