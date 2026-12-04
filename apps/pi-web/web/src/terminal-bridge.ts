import {
  openTerminalBridge,
  terminalBackground,
  type TerminalBridge,
  type TerminalBridgeState,
} from '@ursi/terminal'

/**
 * Pi TUI 的终端桥接：只是 `@ursi/terminal` 的一层薄封装。
 *
 * 库负责终端本身（渲染器、列行、主题、复制、链接、输出合并），这里只回答三个
 * pi-web 自己的问题：WS 地址怎么拼、启动参数带什么、握手回来的会话身份怎么交出去。
 */

export interface PiTerminalBridgeOptions {
  host: HTMLElement
  /** 由调用方拼地址：库不碰 URL，也不认识 pi 的启动参数。 */
  wsUrl: (cols: number, rows: number) => string
  light: boolean
  onState: (state: TerminalBridgeState, message?: string) => void
  onCopyResult?: (ok: boolean) => void
  onMeta?: (meta: { sessionId: string; tmuxSession: string | null; cwd: string }) => void
}

export interface PiTerminalBridge {
  setTheme: (light: boolean) => void
  focus: () => void
  sendInput: (data: string) => void
  getSelection: () => string
  hasSelection: () => boolean
  dispose: () => void
}

export function openPiTerminalBridge(options: PiTerminalBridgeOptions): PiTerminalBridge {
  const bridge: TerminalBridge = openTerminalBridge({
    host: options.host,
    light: options.light,
    connect: (size) => new WebSocket(options.wsUrl(size.cols, size.rows)),
    onState: options.onState,
    onCopyResult: options.onCopyResult ? (error) => options.onCopyResult?.(!error) : undefined,
    onEvent: (event) => {
      if (event.type !== 'meta') return
      options.onMeta?.({
        sessionId: event.sessionId,
        tmuxSession: event.tmuxSession ?? null,
        cwd: event.cwd ?? '',
      })
    },
  })
  return {
    setTheme: bridge.setTheme,
    focus: bridge.focus,
    sendInput: bridge.sendInput,
    getSelection: bridge.getSelection,
    hasSelection: bridge.hasSelection,
    dispose: bridge.dispose,
  }
}

/** 终端面板底色，React 侧用它同步容器背景，避免 xterm 首帧前后闪色。 */
export const piTerminalBackground = terminalBackground
