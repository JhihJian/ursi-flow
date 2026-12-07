import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 进程级配置：唯一读 `process.env` 的地方（另一处是 state.ts 的目录布局）。
 *
 * 合并后的服务不再按域分端口与状态根：一个进程、一个状态目录、一套上限。
 */

const HERE = fileURLToPath(new URL('.', import.meta.url))

function num(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/** 进程实例 id：集合游标的 epoch，重启后客户端据此整份重取。 */
export const EPOCH = randomUUID()

export const HOST = process.env.PI_WEB_HOST ?? '0.0.0.0'
export const PORT = num(process.env.PI_WEB_PORT, 8093)

/** 独立页面产物；生产环境只有这个目录被托管。 */
export const STATIC_DIR = resolve(
  process.env.PI_WEB_STATIC_DIR ?? join(HERE, '..', '..', 'web', 'dist'),
)

/** 请求体上限：只有配置与无头任务指令走 POST，512KB 足够。 */
export const BODY_LIMIT = 512 * 1024

/** 一次性任务并发上限与超时。 */
export const MAX_TASKS = num(process.env.PI_WEB_MAX_TASKS, 4)
export const TASK_TIMEOUT_MS = num(process.env.PI_WEB_TASK_TIMEOUT_MS, 600_000)

/** fs-web 设备服务地址（默认 http://127.0.0.1:8199/api/fs-web，可用 FS_WEB_HOST / FS_WEB_PORT 覆盖）。 */
const fsHostRaw = (process.env.FS_WEB_HOST ?? '').trim()
const fsHost = !fsHostRaw || fsHostRaw === '0.0.0.0' ? '127.0.0.1' : fsHostRaw
const fsPort = (process.env.FS_WEB_PORT ?? '').trim() || '8199'
export const FS_WEB_URL = `http://${fsHost}:${fsPort}/api/fs-web`
