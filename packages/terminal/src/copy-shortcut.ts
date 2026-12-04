/**
 * Ctrl+C / Cmd+C 复制快捷键判定。
 *
 * 终端里 Ctrl+C 的默认语义是向前台进程发送中断（ETX）。选中内容时它应当复制，
 * 未选中时保持中断语义，这是各桌面终端的通用约定，抽成纯函数便于单测。
 */
export function isCopyShortcut(event: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}): boolean {
  const primary = event.ctrlKey !== event.metaKey
  return primary && !event.altKey && !event.shiftKey && (event.key === 'c' || event.key === 'C')
}
