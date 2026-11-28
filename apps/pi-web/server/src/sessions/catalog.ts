/**
 * 会话目录扫描：调 `review-catalog` 的 Node 原生模块。
 *
 * 扫描逻辑在 `apps/review-web/catalog`（Rust），这里是唯一的 JS 入口。字段口径对齐
 * `registry.ts` 的 `DiskRow`：`created` 是首行时间，`modified` 是尾窗口内最后一条 user 或
 * assistant 行的时间，`firstMessage` 是首条 user 行前 200 字。不数 `messageCount`。
 *
 * 只收首行是 `{"type":"session"}` 的 pi 格式，跳过 `subagents/`。
 * 设计见 docs/design/review-web/SESSION-CATALOG.md。
 */
import { createRequire } from 'node:module'
import { arch, platform } from 'node:process'

/** 原生模块返回的一条。camelCase，与 Rust 侧 `SessionEntry` 一致。 */
export interface CatalogEntry {
  id: string
  path: string
  cwd: string
  projectKey: string
  projectName: string
  projectDir: string
  parentFile: string | null
  name: string | null
  firstMessage: string
  created: number
  modified: number
  /** 字节数。原生模块给的是 number（f64），文件大小用不满 53 位。 */
  size: number
  format: 'pi'
  /** `(size, mtime_ns, ctime_ns, tail_hash)` 拼成的可比较字符串。 */
  fingerprint: string
}

interface NativeModule {
  scanRoot(root: string): CatalogEntry[]
}

function loadNative(): NativeModule {
  const tag = platform === 'linux' && arch === 'x64' ? 'linux-x64-gnu' : platform === 'darwin' && arch === 'arm64' ? 'darwin-arm64' : null
  if (!tag) throw new Error(`review-catalog 没有为 ${platform}-${arch} 构建原生模块`)
  const require = createRequire(import.meta.url)
  // 本文件在 server/src/sessions/，native 在 server/native/，所以是 `../../native/`
  return require(`../../native/review-catalog.${tag}.node`) as NativeModule
}

let cached: NativeModule | null = null

/** 扫一个根目录，返回全部 pi 格式会话。同步：Rust 侧全库 45ms，不值得异步化。 */
export function scanRoot(root: string): CatalogEntry[] {
  cached ??= loadNative()
  return cached.scanRoot(root)
}
