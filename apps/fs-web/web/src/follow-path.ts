import { basename, build, isWithin, parentOf, parse, type Location } from '@ursi/location'

const FOLLOW_STORAGE_KEY = 'fs-web.follow'

/** 读取「跟随当前模块」偏好，默认开启。 */
export function readFollowEnabled(storageKey = FOLLOW_STORAGE_KEY): boolean {
  try {
    return window.localStorage.getItem(storageKey) !== 'false'
  } catch {
    return true
  }
}

/** 保存「跟随当前模块」偏好。 */
export function saveFollowEnabled(enabled: boolean, storageKey = FOLLOW_STORAGE_KEY): void {
  try {
    window.localStorage.setItem(storageKey, String(enabled))
  } catch {
    // 忽略受限环境存储失败。
  }
}

function normalizePosixSegments(segments: string[]): string[] {
  const stack: string[] = []
  for (const segment of segments) {
    if (!segment || segment === '.') continue
    if (segment === '..') stack.pop()
    else stack.push(segment)
  }
  return stack
}

/**
 * 把「参考目录 URI + 可选文件路径（绝对或相对）」拆成：
 * - `dirUri`：要在 fs-web 里打开/跟随的目录位置 URI
 * - `segments`：文件相对 `dirUri` 的路径段（未传文件或指向目录自身时为 null）
 */
export function resolveFollowTargetAndFile(
  rootUri: string,
  filePath?: string,
): { dirUri: string; segments: string[] | null } {
  const rootLoc = parse(rootUri)
  const trimmed = filePath?.trim()
  if (!trimmed) {
    return { dirUri: rootLoc.uri, segments: null }
  }

  const baseSegments = trimmed.startsWith('/')
    ? []
    : rootLoc.path.split('/').filter(Boolean)
  const resolvedSegments = normalizePosixSegments([
    ...baseSegments,
    ...trimmed.split('/').filter(Boolean),
  ])
  const resolvedPath = `/${resolvedSegments.join('/')}`
  const fileLoc: Location =
    rootLoc.scheme === 'ssh'
      ? build('ssh', rootLoc.device!, resolvedPath)
      : build('file', resolvedPath)

  if (fileLoc.uri === rootLoc.uri) {
    return { dirUri: rootLoc.uri, segments: null }
  }

  if (isWithin(rootLoc, fileLoc)) {
    const rootSegments = rootLoc.path.split('/').filter(Boolean)
    return {
      dirUri: rootLoc.uri,
      segments: resolvedSegments.slice(rootSegments.length),
    }
  }

  // 文件落在当前目录之外（例如终端输出了 /etc/hosts）：打开其父目录并打开该文件。
  const parent = parentOf(fileLoc)
  if (!parent) {
    return { dirUri: fileLoc.uri, segments: null }
  }
  return {
    dirUri: parent.uri,
    segments: [basename(fileLoc)],
  }
}
