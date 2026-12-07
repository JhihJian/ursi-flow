/**
 * 界面发起标记：哪些会话是从 pi-web 页面发起的。
 *
 * 标记落在 pi-web 自己的状态目录，不写进会话文件。会话文件是 pi 的格式，多写一行
 * 会跟着进 transcript，轨迹页与对话页都会看到它，还要改 Rust 扫描器才能读出来；
 * 而「谁发起的」是 pi-web 自己的行为记录，本来就该归 pi-web 保管。
 *
 * 清单只增不减地记住 id，丢了等于「未知」：会话照常显示，只是不带徽标，不会被
 * 误标成别的来源。写盘用临时文件加改名，半个文件不会被下次启动读到。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { statePaths } from '../state.ts'

const VERSION = 1
/** 最多记这么多条，超出的从最旧的丢。清单只是标识，丢了不影响会话本身。 */
const MAX_IDS = 5000

/** 会话 id 是 uuid；放宽到 64 字符只为容错，不在这里做业务校验。 */
function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64
}

/** 去掉非法项与重复项，保留首次出现的顺序（最近记的在最前）。 */
export function normalizeIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const kept: string[] = []
  for (const id of value) {
    if (!isId(id) || seen.has(id)) continue
    seen.add(id)
    kept.push(id)
    if (kept.length >= MAX_IDS) break
  }
  return kept
}

/**
 * 一份清单。`file` 给函数而不是路径：状态根按环境变量现算，测试改一个变量就换目录。
 * 读是懒的，第一次问才读盘；进程内只读一次。
 */
export function createOrigins({ file }: { file: () => string }) {
  let ids: string[] = []
  let index = new Set<string>()
  let loaded = false

  function load(): void {
    loaded = true
    try {
      const parsed = JSON.parse(readFileSync(file(), 'utf8')) as { ids?: unknown }
      ids = normalizeIds(parsed?.ids)
    } catch {
      // 没有清单或内容损坏：当成空清单，全部会话按「未知」显示。
      ids = []
    }
    index = new Set(ids)
  }

  function ensure(): Set<string> {
    if (!loaded) load()
    return index
  }

  function persist(): void {
    const target = file()
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const temporary = `${target}.tmp`
    writeFileSync(temporary, JSON.stringify({ version: VERSION, ids }), { mode: 0o600 })
    renameSync(temporary, target)
  }

  return {
    has(id: string): boolean {
      return ensure().has(id)
    },

    /** 记一条；已经在清单里就不重写文件。 */
    mark(id: string): boolean {
      if (!isId(id) || ensure().has(id)) return false
      ids = [id, ...ids].slice(0, MAX_IDS)
      index = new Set(ids)
      try {
        persist()
      } catch {
        // 状态目录不可写：本次进程内仍按界面发起显示，重启后退回「未知」，
        // 会话本身不受影响，不值得让建对话失败。
      }
      return true
    },

    /** 会话文件删掉了，同一条来源记录一起清掉。 */
    forget(id: string): boolean {
      if (!ensure().has(id)) return false
      ids = ids.filter((item) => item !== id)
      index = new Set(ids)
      try {
        persist()
      } catch {
        // 同上：删不掉这份清单不影响会话文件已经删除的事实。
      }
      return true
    },

    all(): string[] {
      return [...ensure()]
    },

    /** 只给测试用：丢掉进程内缓存，下次访问重新读盘。 */
    reload(): void {
      loaded = false
    },
  }
}

const webOrigins = createOrigins({ file: () => statePaths().sessionOrigins })

/** 这条会话是不是从 pi-web 界面发起的。 */
export function isWebOriginated(id: string): boolean {
  return webOrigins.has(id)
}

/** 从 pi-web 界面新建了会话：记一笔来源。 */
export function markWebOriginated(id: string): boolean {
  return webOrigins.mark(id)
}

/** 会话文件删掉了：清掉它的来源记录。 */
export function forgetWebOriginated(id: string): boolean {
  return webOrigins.forget(id)
}
