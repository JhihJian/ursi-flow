/**
 * 工具参数摘要：服务端与前端共用同一套规则（服务端投实体、前端解事件帧都提一次）。
 *
 * 取第一个类路径或命令样子的字符串参数（path/file_path/command/pattern/…），
 * 折叠空白后截到 120 字。只是给用户指个方向，不追求完整还原参数。
 */

const TOOL_DETAIL_MAX = 120

const PATH_LIKE_KEY = /^(path|file_?path|dir_?path|command|cmd|pattern|query|url|skill|prompt)$/i

function clamp(text: string): string {
  return text.length > TOOL_DETAIL_MAX ? `${text.slice(0, TOOL_DETAIL_MAX)}…` : text
}

export function summarizeToolArgs(args: unknown): string | null {
  if (typeof args !== 'object' || args === null) return null
  let fallback: string | null = null
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string' || !value.trim()) continue
    const text = value.replace(/\s+/g, ' ').trim()
    if (PATH_LIKE_KEY.test(key)) return clamp(text)
    fallback ??= clamp(text)
  }
  return fallback
}
