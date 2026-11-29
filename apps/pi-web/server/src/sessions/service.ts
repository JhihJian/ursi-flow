import { createReadStream } from 'node:fs'
import { stat as statAsync } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { createGzip } from 'node:zlib'
import { join } from 'node:path'
import { createTransformer } from './canonicalize.ts'
import { scanRoot, type CatalogEntry } from './catalog.ts'
import { createPrefs } from './prefs.ts'
import { deleteSessionFile } from './delete.ts'
import { forgetWebOriginated } from './origins.ts'
import { localPathOf } from '../shared/locate.ts'
import {
  flushChanges,
  getEntity,
  homeOrigin,
  listEntities,
  pruneHeartbeatPlaceholders,
  removeEntity,
  removeVanished,
  upsertDisk,
  type DiskRow,
  type PiSession,
  type SessionOrigin,
} from './registry.ts'
import { MAX_TEXT_BYTES } from '../config.ts'
import { HomeError } from '../shared/pi-home.ts'
import { homes } from '../config/registry.ts'
import { externalOrigin, externalRootsList, scopeKeyOf } from './registry.ts'

/**
 * 会话域服务：扫描、轨迹文本、删除与偏好。
 *
 * 扫描调 `review-catalog` 原生模块（Rust），结果写进 registry，接口只读注册表里的实体。
 * 扫描有自己的节拍（`rescanAll`，由组合根定时调），不再由读请求触发。
 * 没有索引落盘：全库扫一遍 45ms，比读索引还快，落盘只会多一个要迁移的东西。
 */

export interface SessionService {
  prefs: ReturnType<typeof createPrefs>
  resolveRoot(input: unknown): Promise<string>
  /** 扫一个作用域并把磁盘事实写进注册表。 */
  list(origin: SessionOrigin, options?: { ensure?: boolean }): Promise<{ sessions: PiSession[] }>
  /** 扫所有已登记 home 的 sessions/ 与还留着的外部根。同一时刻只跑一个。 */
  rescanAll(): Promise<void>
  forget(session: PiSession): void
  remove(session: PiSession, root: string): Promise<string[]>
  streamText(session: PiSession, res: import('node:http').ServerResponse, acceptEncoding: string): Promise<void>
  flush(): void
}

/** 原生模块的一条转成注册表的 `DiskRow`。 */
function toDiskRow(entry: CatalogEntry): DiskRow {
  return {
    id: entry.id,
    path: entry.path,
    projectDir: entry.projectDir,
    projectKey: entry.projectKey,
    projectName: entry.projectName,
    cwd: entry.cwd,
    parentFile: entry.parentFile,
    name: entry.name,
    firstMessage: entry.firstMessage,
    created: entry.created,
    modified: entry.modified,
    size: entry.size,
    format: entry.format,
  }
}

export async function createSessionService(): Promise<SessionService> {
  const prefs = createPrefs({ file: statePaths().prefs })
  await prefs.load()

  let scanning: Promise<void> | null = null
  /** 扫过的作用域：新加的 home、新选的外部根第一次被读到时要立刻扫，不能等节拍。 */
  const scanned = new Set<string>()

  async function resolveRoot(input: unknown): Promise<string> {
    const expanded = localPathOf(typeof input === 'string' ? input : '', 'invalid_root')
    const info = await statAsync(expanded).catch(() => null)
    if (!info) throw new HomeError(`目录不存在：${expanded}`, 400, 'invalid_root')
    if (!info.isDirectory()) throw new HomeError(`不是目录：${expanded}`, 400, 'invalid_root')
    return expanded
  }

  function rootOf(origin: SessionOrigin): string {
    return origin.kind === 'home' ? join(origin.homePath, 'sessions') : origin.rootPath
  }

  return {
    prefs,
    resolveRoot,

    /**
     * 扫一个作用域并把磁盘事实写进注册表，返回该作用域的实体。
     * `ensure` 为真时只在从没扫过的情况下扫：读接口用它，新目录立刻有结果，
     * 老目录靠节拍。
     *
     * 一轮里所有写入只 `bump` 不 `flush`，末尾合并成一帧。逐条 flush 的话 1000 条就是
     * 1000 帧推给每个订阅者。
     */
    async list(origin, options = {}) {
      const key = scopeKeyOf(origin)
      if (options.ensure && scanned.has(key)) {
        return { sessions: listEntities({ origin }) }
      }
      scanned.add(key)
      const root = rootOf(origin)
      const entries = scanRoot(root)
      const paths = new Set<string>()
      for (const entry of entries) {
        paths.add(entry.path)
        upsertDisk(origin, toDiskRow(entry))
      }
      // 该作用域里内存态会话（尚未落文件）也要出现在列表里。
      // 扫描完成后顺带清理：心跳残留占位与被外部删掉的文件。
      pruneHeartbeatPlaceholders(root, paths)
      removeVanished(root, paths)
      flushChanges()
      return { sessions: listEntities({ origin }) }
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

    forget(session) {
      if (session.filePath) removeEntity(session.id)
    },

    async remove(session, root) {
      if (!session.filePath) throw new HomeError('会话还没有落盘文件', 409, 'session_memory_only')
      const result = (await deleteSessionFile({ path: session.filePath, root })) as {
        removed?: string[]
        error?: [number, string]
      }
      if (result.error) throw new HomeError(result.error[1], result.error[0], 'delete_failed')
      removeEntity(session.id)
      forgetWebOriginated(session.id)
      return result.removed ?? []
    },

    /** 兼容关停流程：没有索引要落盘，无事可做。 */
    flush() {},

    async streamText(session, res, acceptEncoding) {
      if (!session.filePath) throw new HomeError('会话还没有落盘文件', 409, 'session_memory_only')
      const size = (await statAsync(session.filePath).catch(() => null))?.size ?? 0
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
        'X-Session-Format': session.disk?.format ?? 'pi',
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

    }
}

import { statePaths } from '../state.ts'

export { getEntity }
