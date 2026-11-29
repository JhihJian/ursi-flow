export interface ParsedPathLink {
  path: string
  line?: number
  column?: number
  startIndex: number
  endIndex: number
}

const ABS_PATH_SOURCE = String.raw`/(?:[A-Za-z0-9._-]+/)+[A-Za-z0-9._-]+`
const REL_PATH_SOURCE = String.raw`(?:\.\.?/)+(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+|(?:[A-Za-z0-9._-]+/)+[A-Za-z0-9._-]+`
const PATH_REGEX = new RegExp(
  String.raw`(^|[\s"'(\[<,:;=])((?:${ABS_PATH_SOURCE})|(?:${REL_PATH_SOURCE}))(?::(\d+)(?::(\d+))?)?`,
  'g',
)

const HAS_EXT_REGEX = /\.[A-Za-z0-9]{1,12}$/
const HAS_ALPHA_REGEX = /[A-Za-z]/

function isLikelyFilePath(candidate: string): boolean {
  if (candidate.startsWith('/')) return true
  if (candidate.startsWith('./') || candidate.startsWith('../')) return HAS_ALPHA_REGEX.test(candidate)
  if (!HAS_ALPHA_REGEX.test(candidate)) return false
  // 相对路径（不带 ./ 前缀）：至少带扩展名或三级路径（如 apps/fs-web/SPEC.md 或 a/b/c），减少普通斜杠词误判。
  const slashCount = (candidate.match(/\//g) ?? []).length
  return HAS_EXT_REGEX.test(candidate) || slashCount >= 2
}

/**
 * 从终端逻辑行提取可点击的文件路径（支持可选 `:line` / `:line:col` 后缀）。
 * 会跳过与 `occupied`（如 HTTP URL）重叠的区间。
 */
export function extractTerminalPathLinks(
  lineText: string,
  occupied: Array<{ startIndex: number; endIndex: number }> = [],
): ParsedPathLink[] {
  const links: ParsedPathLink[] = []
  PATH_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PATH_REGEX.exec(lineText)) !== null) {
    const prefix = match[1] ?? ''
    const rawPath = match[2] ?? ''
    const lineStr = match[3]
    const colStr = match[4]
    if (!isLikelyFilePath(rawPath)) continue

    const startIndex = match.index + prefix.length
    const suffixLen = (lineStr ? `:${lineStr}`.length : 0) + (colStr ? `:${colStr}`.length : 0)
    const endIndex = startIndex + rawPath.length + suffixLen
    const overlaps = occupied.some((span) => startIndex < span.endIndex && endIndex > span.startIndex)
    if (overlaps) continue

    links.push({
      path: rawPath,
      ...(lineStr ? { line: Number(lineStr) } : {}),
      ...(colStr ? { column: Number(colStr) } : {}),
      startIndex,
      endIndex,
    })
  }
  return links
}
