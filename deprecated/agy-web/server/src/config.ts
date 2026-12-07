import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const HOST = process.env.AGY_WEB_HOST ?? '0.0.0.0'
export const PORT = Number(process.env.AGY_WEB_PORT ?? '8096')
export const AGY_HOME = resolve(
  process.env.AGY_HOME ?? join(homedir(), '.gemini', 'antigravity-cli'),
)
export const URSI_HOME = resolve(
  process.env.URSI_HOME ?? process.env.URSI_DATA_DIR ?? join(homedir(), '.ursi'),
)
export const ITEMS_DIR = join(URSI_HOME, 'agy', 'items')
export const AGY_BIN = process.env.AGY_BIN ?? 'agy'
const fsHostRaw = (process.env.FS_WEB_HOST ?? '').trim()
const fsHost = !fsHostRaw || fsHostRaw === '0.0.0.0' ? '127.0.0.1' : fsHostRaw
const fsPort = (process.env.FS_WEB_PORT ?? '').trim() || '8199'
export const FS_WEB_URL = `http://${fsHost}:${fsPort}/api/fs-web`
export const STATIC_DIR = resolve(
  process.env.AGY_WEB_STATIC_DIR ?? join(import.meta.dirname, '..', '..', 'web', 'dist'),
)
export const MAX_TASKS = Math.max(1, Number(process.env.AGY_WEB_MAX_TASKS ?? '4'))
export const TASK_TIMEOUT_MS = Math.max(
  5_000,
  Number(process.env.AGY_WEB_TASK_TIMEOUT_MS ?? '600000'),
)
export const BODY_LIMIT = 4 * 1024 * 1024

export class AgyError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(
    message: string,
    status = 400,
    code = 'bad_request',
    details: Record<string, unknown> = {},
  ) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}
