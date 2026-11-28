/**
 * 轨迹索引：调 `review-catalog` 原生模块的 `indexTrajectory`，按指纹缓存。
 *
 * 索引只有行号、字节偏移、turn 编号，大小与文件字节数无关（30MB 文件 2ms 出索引，几十 KB）。
 * 正文不由这里出：前端拿索引后按字节范围请求原始文件，服务端只做 pipe。
 * 设计见 docs/design/review-web/TRAJECTORY-STREAM.md。
 */
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { arch, platform } from 'node:process'

export interface LineIndex {
  line: number
  start: number
  end: number
  kind: 'header' | 'user' | 'assistant' | 'toolresult' | 'system' | 'compaction' | 'other'
  onBranch: boolean
  turn: number
  at: number | null
}

export interface TurnIndex {
  turn: number
  firstLine: number
  lastLine: number
  start: number
  end: number
  id: string | null
  at: number | null
}

export interface TrajectoryIndex {
  /** 扫描时的文件长度。字节请求超过它会被截到它。 */
  len: number
  lines: LineIndex[]
  turns: TurnIndex[]
}

interface NativeModule {
  indexTrajectory(path: string): TrajectoryIndex | null
}

function loadNative(): NativeModule {
  const tag = platform === 'linux' && arch === 'x64' ? 'linux-x64-gnu' : platform === 'darwin' && arch === 'arm64' ? 'darwin-arm64' : null
  if (!tag) throw new Error(`review-catalog 没有为 ${platform}-${arch} 构建原生模块`)
  const require = createRequire(import.meta.url)
  return require(`../../native/review-catalog.${tag}.node`) as NativeModule
}

let cached: NativeModule | null = null

/** 同一个文件（size + mtime 没变）的索引只建一次。侧栏 15 秒重扫时指纹会变，索引跟着重建。 */
const cache = new Map<string, { key: string; index: TrajectoryIndex }>()
const CACHE_MAX = 32

export async function trajectoryIndexOf(path: string): Promise<{ index: TrajectoryIndex; stat: { size: number; mtimeMs: number } }> {
  const { size, mtimeMs } = await open(path).then(async (f) => {
    const s = await f.stat()
    await f.close()
    return s
  })
  const key = `${size}:${mtimeMs}`
  const hit = cache.get(path)
  if (hit && hit.key === key) return { index: hit.index, stat: { size, mtimeMs } }
  cached ??= loadNative()
  const index = cached.indexTrajectory(path)
  if (!index) throw new Error(`不是 pi 会话文件：${path}`)
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string)
  cache.set(path, { key, index })
  return { index, stat: { size, mtimeMs } }
}

/** 读 `[start, end)` 的原始字节。`end` 超过索引记录的长度时截到索引长度，文件被追加也不影响本次。 */
export async function readRange(path: string, start: number, end: number): Promise<Buffer> {
  const length = Math.max(0, end - start)
  if (length === 0) return Buffer.alloc(0)
  const handle = await open(path, 'r')
  try {
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buf, 0, length, start)
    return bytesRead === length ? buf : buf.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}
