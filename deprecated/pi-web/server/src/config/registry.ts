import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { HomeRegistry, type HomeSummary } from './homes.ts'
import { HomeError } from '../shared/pi-home.ts'

/**
 * home 注册表：进程内唯一实例。
 */

export const homes = new HomeRegistry()

/** 参与 profile 版本的配置文件：任一变化即视为配置变更。 */
const PROFILE_FILES = [
  'settings.json',
  'models.json',
  'auth.json',
  'mcp.json',
  'agents/settings.json',
]

const profileState = new Map<string, { hash: string; revision: number }>()

function hashProfile(homePath: string): string {
  const hash = createHash('sha256')
  for (const relative of PROFILE_FILES) {
    const info = statSync(join(homePath, relative), { throwIfNoEntry: false })
    hash.update(`${relative}:${info ? `${Math.round(info.mtimeMs)}.${info.size}` : 'absent'}\n`)
  }
  return hash.digest('hex')
}

/** 单调递增的配置版本：内容摘要变化时 +1，进程重启后从 1 重新计。 */
export function profileRevisionOf(homePath: string): number {
  const hash = hashProfile(homePath)
  const current = profileState.get(homePath)
  if (!current) {
    profileState.set(homePath, { hash, revision: 1 })
    return 1
  }
  if (current.hash !== hash) {
    current.hash = hash
    current.revision += 1
  }
  return current.revision
}

/** 按 id 或 realpath 找一份 home；找不到时给出可读错误。 */
export function requireHome(idOrPath: string): HomeSummary {
  const summary = homes.list().find((item) => item.id === idOrPath || item.path === idOrPath)
  if (summary) return summary
  throw new HomeError(`没有这个 pi home：${idOrPath}`, 404, 'home_not_found')
}
