import type { PaneConfig } from './types.ts'

export const shellPaneConfig: PaneConfig = {
  id: 'shell',
  label: '终端',
  prefix: 'sh',
  buildCommand() {
    // 留空 argv，让 tmux 在目标设备（本机或远程）启动其默认登录 shell，避免把服务端本机的 SHELL 路径带到远程环境。
    return {
      argv: [],
    }
  },
}
