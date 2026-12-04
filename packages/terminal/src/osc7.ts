/**
 * 解析终端发出的 OSC 7（`\e]7;file://host/path\a`）工作目录。
 * 非合法 `file://` URI 或不含绝对路径时返回 null。
 */
export function parseOsc7Cwd(payload: string): string | null {
  const trimmed = payload.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('/')) return trimmed
  if (!trimmed.toLowerCase().startsWith('file://')) return null
  const afterScheme = trimmed.slice(7)
  const slashIndex = afterScheme.indexOf('/')
  if (slashIndex === -1) return null
  const rawPath = afterScheme.slice(slashIndex)
  try {
    const decoded = decodeURIComponent(rawPath)
    return decoded.startsWith('/') ? decoded : null
  } catch {
    return null
  }
}
