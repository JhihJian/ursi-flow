import { LocationError, parse } from '@ursi/location'

/**
 * 校验并规范化知识库位置 URI：仅接受 `file:///abs/path` 或本机绝对路径 `/abs/path`，
 * 拒绝 `ssh://`、相对路径及 `~` 缩写。
 */
export function normalizeLocalKbUri(input: string): string {
  const trimmed = input.trim()
  if (!trimmed) {
    throw new Error('请输入本机知识库绝对路径或 file:///abs/path')
  }

  let loc
  try {
    loc = parse(trimmed)
  } catch (err) {
    if (err instanceof LocationError) {
      if (err.code === 'relative_path') {
        throw new Error('仅接受本机绝对路径（/abs/path）或 file:///abs/path，不支持相对路径或 ~')
      }
      if (err.code === 'unsupported_scheme') {
        throw new Error('仅支持 file:///abs/path 本机位置 URI')
      }
      throw new Error(err.message)
    }
    throw err
  }

  if (loc.scheme !== 'file') {
    throw new Error(`知识库仅支持本机位置（file:///abs/path），拒绝远程位置：${loc.uri}`)
  }

  return loc.uri
}

export function localPathFromUri(uri: string): string | undefined {
  if (!uri.trim()) return undefined
  try {
    const loc = parse(uri)
    return loc.scheme === 'file' ? loc.path : undefined
  } catch {
    return undefined
  }
}

export function formatLocationLabel(uri: string): string {
  if (!uri) return '未绑定目录'
  return localPathFromUri(uri) ?? uri
}
