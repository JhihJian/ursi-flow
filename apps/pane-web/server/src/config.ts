import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

export const HOST = process.env.PANE_WEB_HOST?.trim() || '0.0.0.0'
export const PORT = Number(process.env.PANE_WEB_PORT || 8101)
export const STATIC_DIR = process.env.PANE_WEB_STATIC_DIR?.trim() || resolve(__dirname, '../../web/dist')

const FS_WEB_HOST = process.env.FS_WEB_HOST?.trim() || '127.0.0.1'
const FS_WEB_PORT = process.env.FS_WEB_PORT?.trim() || '8199'
export const FS_WEB_URL =
  process.env.FS_WEB_URL?.trim() || `http://${FS_WEB_HOST}:${FS_WEB_PORT}/api/fs-web`

export class PaneError extends Error {
  readonly status: number
  readonly code: string

  constructor(message: string, status = 400, code = 'pane_error') {
    super(message)
    this.status = status
    this.code = code
  }
}
