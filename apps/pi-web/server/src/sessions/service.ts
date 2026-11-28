import { createReadStream, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { createGzip } from 'node:zlib'
import { dirname, join } from 'node:path'
import { createScanner } from './scan.ts'
import { createTransformer } from './canonicalize.ts'
import { createPrefs } from './prefs.ts'
import { deleteSessionFile } from './delete.ts'
import { localPathOf } from '../shared/locate.ts'
import {
  externalOrigin,
  getEntity,
  homeOrigin,
  listEntities,
  pruneHeartbeatPlaceholders,
  removeEntity,
  upsertDisk,
  type DiskRow,
  type PiSession,
  type SessionOrigin,
} from './registry.ts'
import { statePaths } from '../state.ts'
import { MAX_TEXT_BYTES, SCAN_MAX_FILES } from '../config.ts'
import { HomeError } from '../shared/pi-home.ts'
import { homes } from '../config/registry.ts'
import {
  externalRootsList,
  originOfRoot,
  scopeKeyOf,
} from './registry.ts'

/**
 * 会话域服务：扫描、索引、轨迹文本、删除与偏好。
 *
 * 扫描结果一律写进 registry，接口只读注册表里的实体；不再各自维护一份列表。
 * 扫描有自己的节拍（`rescanAll`，由组合根定时调），不再由读请求触发：
 * 读接口只读，集合流上线后也没有轮询请求可以借。
 */

const PERSIST_DELAY_MS = 5000

export interface SessionService {
  scanner: ReturnType<typeof createScanner>
  prefs: ReturnType<typeof createPrefs>
  resolveRoot(input: unknown): Promise<string>
  /** 扫一个作用域并把磁盘事实写进注册表。 */
  list(
    origin: SessionOrigin,
    options?: { ensure?: boolean },
  ): Promise<{ sessions: PiSession[]; pendingDetails: number; truncated: boolean }>
  /** 扫所有已登记 home 的 sessions/ 与还留着的外部根。同一时刻只跑一个。 */
  rescanAll(): Promise<void>
  /** 最近一次扫描的截断与待补明细数，给集合流的快照帧用。 */
  scanStatus(): { pendingDetails: number; truncated: boolean }
  forget(session: PiSession): void
  remove(session: PiSession, root: string): Promise<string[]>
  streamText(session: PiSession, res: import('node:http').ServerResponse, acceptEncoding: string): Promise<void>
  flush(): void
}

function createPersister(scanner: ReturnType<typeof createScanner>) {
  const file = statePaths().index
  let timer: NodeJS.Timeout | null = null
  let writing: Promise<void> | null = null

  const write = (): Promise<void> => {
    timer = null
    // 单飞异步写：条目上万时同步写 JSON 会卡住事件循环，正好噎住正在流的对话。
    writing = (writing ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const { writeFile, rename } = await import('node:fs/promises')
        const temporary = `${file}.tmp`
        try {
          mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
          await writeFile(temporary, JSON.stringify({ version: 1, entries: scanner.toJSON() }), { mode: 0o600 })
          await rename(temporary, file)
        } catch {
          // 落盘只是加速：写不进去下次重启照样能扫出来
        }
      })
    return writing
  }

  return {
    schedule(): void {
      if (timer) return
      timer = setTimeout(() => void write(), PERSIST_DELAY_MS)
      timer.unref?.()
    },
    async load(): Promise<void> {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as { version?: number; entries?: unknown }
        if (parsed?.version === 1 && Array.isArray(parsed.entries)) scanner.load(parsed.entries)
      } catch {
        // 没有索引或索引损坏都从空开始
      }
    },
    flush(): void {
      if (!timer) return
      clearTimeout(timer)
      void write()
    },
  }
}

export async function createSessionService(): Promise<SessionService> {
  const scanner = createScanner({ maxFiles: SCAN_MAX_FILES })
  const persister = createPersister(scanner)
  await persister.load()
  scanner.onPersist(() => persister.schedule())

  const prefs = createPrefs({ file: statePaths().prefs })
  await prefs.load()

  // 后台补齐的明细直接进注册表：定时扫描的间隙里新会话不再一直显示「消息数 0」。
  scanner.onDetail(({ root, row }: { root: string; row: DiskRow }) => upsertDisk(originOfRoot(root), row))

  let scanning: Promise<void> | null = null
  let lastStatus = { pendingDetails: 0, truncated: false }
  /** 扫过的作用域：新加的 home、新选的外部根第一次被读到时要立刻扫，不能等节拍。 */
  const scanned = new Set<string>()

  async function resolveRoot(input: unknown): Promise<string> {
    const expanded = localPathOf(typeof input === 'string' ? input : '', 'invalid_root')
    const info = await stat(expanded).catch(() => null)
    if (!info) throw new HomeError(`目录不存在：${expanded}`, 400, 'invalid_root')
    if (!info.isDirectory()) throw new HomeError(`不是目录：${expanded}`, 400, 'invalid_root')
    return expanded
  }

  function rootOf(origin: SessionOrigin): string {
    return origin.kind === 'home' ? join(origin.homePath, 'sessions') : origin.rootPath
  }

  return {
    scanner,
    prefs,
    resolveRoot,

    /**
     * 扫一个作用域并把磁盘事实写进注册表，返回该作用域的实体。
     * `ensure` 为真时只在从没扫过的情况下扫：读接口用它，新目录立刻有结果，
     * 老目录靠节拍。
     */
    async list(origin, options = {}) {
      const key = scopeKeyOf(origin)
      if (options.ensure && scanned.has(key)) {
        return { sessions: listEntities({ origin }), ...lastStatus }
      }
      scanned.add(key)
      const root = rootOf(origin)
      const listing = await scanner.list(root)
      for (const row of listing.sessions as DiskRow[]) upsertDisk(origin, row)
      lastStatus = { pendingDetails: listing.pendingDetails, truncated: listing.truncated }
      // 该作用域里内存态会话（尚未落文件）也要出现在列表里。
      // 扫描完成后顺带清理心跳残留占位：条件与顺序见 registry 的注释。
      pruneHeartbeatPlaceholders(root, new Set(listing.sessions.map((row) => (row as DiskRow).path)))
      return {
        sessions: listEntities({ origin }),
        pendingDetails: listing.pendingDetails,
        truncated: listing.truncated,
      }
    },

    async rescanAll() {
      if (scanning) return scanning
      scanning = (async () => {
        const targets: SessionOrigin[] = []
        for (const entry of homes.list()) {
          if (!entry.valid) continue
          const origin = homeOrigin(entry.path)
          if (!targets.some((item) => scopeKeyOf(item) === scopeKeyOf(origin))) targets.push(origin)
        }
        for (const root of externalRootsList()) targets.push(externalOrigin(root))
        for (const origin of targets) await this.list(origin).catch(() => undefined)
      })().finally(() => {
        scanning = null
      })
      return scanning
    },

    scanStatus() {
      return lastStatus
    },

    forget(session) {
      if (session.filePath) scanner.forget(session.filePath)
      persister.schedule()
    },

    async remove(session, root) {
      if (!session.filePath) throw new HomeError('会话还没有落盘文件', 409, 'session_memory_only')
      const result = (await deleteSessionFile({ path: session.filePath, root })) as {
        removed?: string[]
        error?: [number, string]
      }
      if (result.error) throw new HomeError(result.error[1], result.error[0], 'delete_failed')
      scanner.forget(session.filePath)
      persister.schedule()
      removeEntity(session.id)
      return result.removed ?? []
    },

    async streamText(session, res, acceptEncoding) {
      if (!session.filePath) throw new HomeError('会话还没有落盘文件', 409, 'session_memory_only')
      const size = (await stat(session.filePath).catch(() => null))?.size ?? 0
      if (size > MAX_TEXT_BYTES) {
        throw new HomeError(
          `会话 ${Math.round(size / 1024 / 1024)}MB，超过 ${Math.round(MAX_TEXT_BYTES / 1024 / 1024)}MB 上限`,
          413,
          'session_too_large',
        )
      }
      const transformer = createTransformer({
        sessionId: session.id,
        project: session.cwd || null,
        timestamp: new Date(session.disk?.createdAt ?? Date.now()).toISOString(),
      })
      const gzip = /\bgzip\b/.test(acceptEncoding)
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Session-Format': session.disk?.format ?? 'unknown',
        ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
      })
      const target = gzip ? createGzip() : res
      if (gzip) target.pipe(res)
      const lines = createInterface({
        input: createReadStream(session.filePath, { encoding: 'utf8' }),
        crlfDelay: Infinity,
      })
      try {
        for await (const line of lines) {
          const chunk = transformer.transform(line)
          if (chunk.length === 0) continue
          if (!target.write(`${chunk.join('\n')}\n`)) {
            await new Promise((done) => target.once('drain', done))
          }
        }
        target.end()
      } catch (error) {
        target.destroy(error as Error)
      }
    },

    flush() {
      persister.flush()
    },
  }
}

export { getEntity }
