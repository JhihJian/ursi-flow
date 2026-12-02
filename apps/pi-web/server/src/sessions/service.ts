import { stat as statAsync } from 'node:fs/promises'
import { deleteSessionFile } from './delete.ts'
import { forgetWebOriginated } from './origins.ts'
import { localPathOf } from '../shared/locate.ts'
import { getEntity, removeEntity, type PiSession } from './registry.ts'
import { HomeError } from '../shared/pi-home.ts'

/**
 * 会话域服务：作用域目录解析与落盘会话删除。
 * 不再扫描 sessions/ 历史目录，也不再流式转换轨迹正文。
 */
export interface SessionService {
  resolveRoot(input: unknown): Promise<string>
  remove(session: PiSession, root: string): Promise<string[]>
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
  }
}

export { getEntity }
