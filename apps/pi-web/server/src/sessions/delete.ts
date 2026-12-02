/**
 * 删除一个会话文件。
 *
 * pi 把会话和它的 subagent 分两处放：`<时间>_<uuid>.jsonl` 是主会话，
 * 同名的 `<时间>_<uuid>/` 目录里是它派生出来的 subagent 运行记录。删主会话时
 * 两者一起删，否则留下的是再也打不开的孤儿目录。
 *
 * 只接受调用方已经定位好的、位于扫描根目录内的 `.jsonl` 路径：这里不再解释
 * 任何用户输入，也因此不会顺着 `..` 或符号链接删到根目录以外。
 */
import { relative, sep } from 'node:path'
import { build, parse } from '@ursi/location'
import { ResourceEngine, ResourceEngineError } from '@ursi/resource-engine'

let defaultEngine: ResourceEngine | null = null
function getEngine(): ResourceEngine {
  if (!defaultEngine) defaultEngine = new ResourceEngine()
  return defaultEngine
}

function toRootUri(root: string): { rootUri: string; rootPath: string } {
  if (root.startsWith('file://') || root.startsWith('ssh://')) {
    const loc = parse(root)
    return { rootUri: loc.uri, rootPath: loc.path }
  }
  return { rootUri: build('file', root).uri, rootPath: root }
}

/**
 * 返回 `{ removed }` 与删除掉的路径；路径不在根目录内、不是 `.jsonl` 或文件
 * 已不存在时返回 `{ error: [status, message] }`。
 */
export async function deleteSessionFile({
  path,
  root,
  engine = getEngine(),
}: {
  path: string
  root: string
  engine?: ResourceEngine
}): Promise<{ removed?: string[]; error?: [number, string] }> {
  const { rootUri, rootPath } = toRootUri(root)
  const prefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`
  if (typeof path !== 'string' || !path.startsWith(prefix)) {
    return { error: [400, '会话文件不在当前根目录内'] }
  }
  if (!path.endsWith('.jsonl')) {
    return { error: [400, '只能删除 .jsonl 会话文件'] }
  }
  const rel = relative(rootPath, path)
  const segments = rel.split(sep).filter(Boolean)
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) {
    return { error: [400, '会话文件不在当前根目录内'] }
  }

  let info
  try {
    info = await engine.stat(rootUri, segments)
  } catch (err) {
    if (err instanceof ResourceEngineError && err.code === 'not_found') {
      return { error: [404, '会话文件已不存在'] }
    }
    return { error: [404, '会话文件已不存在'] }
  }
  if (info.type !== 'file') return { error: [400, '不是普通文件'] }

  const removed: string[] = []
  await engine.delete(rootUri, segments)
  removed.push(path)

  const subagentDir = path.slice(0, -'.jsonl'.length)
  if (subagentDir.length > prefix.length) {
    const subSegments = [...segments.slice(0, -1), segments[segments.length - 1].slice(0, -'.jsonl'.length)]
    const subInfo = await engine.stat(rootUri, subSegments).catch(() => null)
    if (subInfo?.type === 'dir') {
      await engine.delete(rootUri, subSegments)
      removed.push(subagentDir)
    }
  }

  return { removed }
}
