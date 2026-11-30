import { open, stat as statAsync, type FileHandle } from 'node:fs/promises'
import type { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { createGzip } from 'node:zlib'
import { createTransformer } from './canonicalize.ts'
import { deleteSessionFile } from './delete.ts'
import { forgetWebOriginated } from './origins.ts'
import { localPathOf } from '../shared/locate.ts'
import { getEntity, removeEntity, type PiSession } from './registry.ts'
import { MAX_TEXT_BYTES } from '../config.ts'
import { HomeError } from '../shared/pi-home.ts'

function waitDrain(stream: NodeJS.WritableStream & EventEmitter): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      stream.off('drain', done)
      stream.off('close', done)
      stream.off('error', done)
      resolve()
    }
    stream.once('drain', done)
    stream.once('close', done)
    stream.once('error', done)
  })
}

/**
 * 会话域服务：删除与单会话正文读取（供惰性分叉预览）。
 * 不再扫描 sessions/ 历史目录，历史会话回看归 review-web。
 */
export interface SessionService {
  resolveRoot(input: unknown): Promise<string>
  remove(session: PiSession, root: string): Promise<string[]>
  streamText(session: PiSession, res: import('node:http').ServerResponse, acceptEncoding: string): Promise<void>
  flush(): void
}

export async function createSessionService(): Promise<SessionService> {
  async function resolveRoot(input: unknown): Promise<string> {
    const expanded = localPathOf(typeof input === 'string' ? input : '', 'invalid_root')
    const info = await statAsync(expanded).catch(() => null)
    if (!info) throw new HomeError(`目录不存在：${expanded}`, 400, 'invalid_root')
    if (!info.isDirectory()) throw new HomeError(`不是目录：${expanded}`, 400, 'invalid_root')
    return expanded
  }

  return {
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
      let handle: FileHandle
      try {
        handle = await open(session.filePath, 'r')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new HomeError(`会话文件不存在：${session.filePath}`, 404, 'session_absent')
        }
        throw error
      }
      let size = 0
      try {
        const info = await handle.stat()
        if (!info.isFile()) {
          throw new HomeError(`会话路径不是普通文件：${session.filePath}`, 400, 'invalid_session_file')
        }
        size = info.size
      } catch (error) {
        await handle.close().catch(() => undefined)
        throw error
      }
      if (size > MAX_TEXT_BYTES) {
        await handle.close().catch(() => undefined)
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
      if (gzip) {
        target.on('error', (error) => {
          if (!res.destroyed) res.destroy(error)
        })
        target.pipe(res)
      }
      const stream = handle.createReadStream({ encoding: 'utf8' })
      const lines = createInterface({ input: stream, crlfDelay: Infinity })
      const onClose = () => {
        lines.close()
        stream.destroy()
        if (gzip && !target.destroyed) target.destroy()
      }
      res.once('close', onClose)
      try {
        for await (const line of lines) {
          if (res.destroyed || target.destroyed) break
          const chunk = transformer.transform(line)
          if (chunk.length === 0) continue
          if (!target.write(`${chunk.join('\n')}\n`)) {
            await waitDrain(target)
          }
        }
        if (!target.destroyed && !res.destroyed) target.end()
      } catch (error) {
        if (!target.destroyed) target.destroy(error as Error)
      } finally {
        res.off('close', onClose)
      }
    },
  }
}

export { getEntity }
