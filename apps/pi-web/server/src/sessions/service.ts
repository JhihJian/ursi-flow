import { createReadStream } from 'node:fs'
import { stat as statAsync } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { createGzip } from 'node:zlib'
import { createTransformer } from './canonicalize.ts'
import { createPrefs } from './prefs.ts'
import { deleteSessionFile } from './delete.ts'
import { forgetWebOriginated } from './origins.ts'
import { localPathOf } from '../shared/locate.ts'
import { getEntity, removeEntity, type PiSession } from './registry.ts'
import { MAX_TEXT_BYTES } from '../config.ts'
import { HomeError } from '../shared/pi-home.ts'
import { statePaths } from '../state.ts'

/**
 * 会话域服务：偏好、删除与单会话正文读取（供惰性分叉预览）。
 * 不再扫描 sessions/ 历史目录，历史会话回看归 review-web。
 */
export interface SessionService {
  prefs: ReturnType<typeof createPrefs>
  resolveRoot(input: unknown): Promise<string>
  remove(session: PiSession, root: string): Promise<string[]>
  streamText(session: PiSession, res: import('node:http').ServerResponse, acceptEncoding: string): Promise<void>
  flush(): void
}

export async function createSessionService(): Promise<SessionService> {
  const prefs = createPrefs({ file: statePaths().prefs })
  await prefs.load()

  async function resolveRoot(input: unknown): Promise<string> {
    const expanded = localPathOf(typeof input === 'string' ? input : '', 'invalid_root')
    const info = await statAsync(expanded).catch(() => null)
    if (!info) throw new HomeError(`目录不存在：${expanded}`, 400, 'invalid_root')
    if (!info.isDirectory()) throw new HomeError(`不是目录：${expanded}`, 400, 'invalid_root')
    return expanded
  }

  return {
    prefs,
    resolveRoot,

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
        timestamp: new Date(session.seenAt || Date.now()).toISOString(),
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

export { getEntity }
