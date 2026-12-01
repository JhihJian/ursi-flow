import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, parse } from '@ursi/location'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))

export const HOST = process.env.KB_WEB_HOST ?? '0.0.0.0'
export const PORT = Number(process.env.KB_WEB_PORT ?? process.env.PORT ?? '8098')

const URSI_HOME = process.env.URSI_HOME ?? process.env.URSI_DATA_DIR ?? path.join(os.homedir(), '.ursi')

export const DEFAULT_STATE_DIR = process.env.KB_WEB_STATE ?? path.join(URSI_HOME, 'kb-web')
export const DEFAULT_KB_HOME_INPUT = process.env.KB_WEB_HOME ?? path.join(URSI_HOME, 'kb')
export const STATIC_DIR =
  process.env.KB_WEB_STATIC_DIR ?? path.resolve(MODULE_DIR, '../../web/dist')

/**
 * Agent 在 shell 里调用 CLI 的命令名。发布脚本在 `~/.local/bin/kb` 放一个包装脚本，
 * 用发布时的 node 跑 `apps/kb-web/server/src/cli.ts`。AGENTS.md 里写的就是这个名字。
 */
export const CLI_INVOCATION = process.env.KB_CLI_INVOCATION ?? 'kb'

/**
 * 将用户或环境变量输入的本机位置解析为规范的 `{ uri, rootDir }`：
 * - 接受 `file:///abs`、`/abs`、`~`、`~/xxx`
 * - 明确拒绝 `ssh://` 与相对路径
 */
export function resolveLocalKbHome(input: string):
  | { ok: true; uri: string; rootDir: string }
  | { ok: false; message: string } {
  const raw = input.trim()
  if (!raw) {
    return { ok: false, message: '知识库路径不能为空，且必须是本机目录' }
  }
  if (raw.startsWith('ssh://')) {
    return { ok: false, message: '知识库根目录必须是本机目录（不支持 ssh:// 远程路径）' }
  }

  let candidatePath: string
  try {
    const loc = parse(raw, { home: os.homedir() })
    if (loc.scheme !== 'file') {
      return { ok: false, message: '知识库根目录必须是本机目录（仅支持 file://）' }
    }
    candidatePath = loc.path
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, message: `知识库根目录必须是本机目录：${msg}` }
  }

  const normalizedAbs = path.resolve(candidatePath)
  mkdirSync(normalizedAbs, { recursive: true })
  const realDir = realpathSync(normalizedAbs)
  const loc = build('file', realDir)
  return { ok: true, uri: loc.uri, rootDir: realDir }
}

export interface KbConfigStore {
  get(): { kbHome: string; rootDir: string }
  set(nextInput: string):
    | { ok: true; kbHome: string; rootDir: string }
    | { ok: false; message: string }
}

export function createKbConfigStore(opts?: {
  stateDir?: string
  defaultHomeInput?: string
}): KbConfigStore {
  const stateDir = opts?.stateDir ?? DEFAULT_STATE_DIR
  const configFile = path.join(stateDir, 'config.json')
  const fallbackInput = opts?.defaultHomeInput ?? DEFAULT_KB_HOME_INPUT

  let current: { kbHome: string; rootDir: string } | null = null

  const loadInitial = (): { kbHome: string; rootDir: string } => {
    if (existsSync(configFile)) {
      try {
        const parsedJson = JSON.parse(readFileSync(configFile, 'utf8')) as { kbHome?: unknown }
        if (typeof parsedJson.kbHome === 'string') {
          const resolved = resolveLocalKbHome(parsedJson.kbHome)
          if (resolved.ok) {
            return { kbHome: resolved.uri, rootDir: resolved.rootDir }
          }
        }
      } catch {
        // 配置文件损坏时回退到默认位置
      }
    }
    const fallback = resolveLocalKbHome(fallbackInput)
    if (!fallback.ok) {
      const safeDefault = path.join(os.homedir(), '.ursi', 'kb')
      mkdirSync(safeDefault, { recursive: true })
      const real = realpathSync(safeDefault)
      return { kbHome: build('file', real).uri, rootDir: real }
    }
    return { kbHome: fallback.uri, rootDir: fallback.rootDir }
  }

  const persist = (kbHome: string) => {
    mkdirSync(stateDir, { recursive: true })
    const tmp = `${configFile}.tmp.${process.pid}.${Date.now()}`
    writeFileSync(tmp, `${JSON.stringify({ kbHome }, null, 2)}\n`, 'utf8')
    renameSync(tmp, configFile)
  }

  return {
    get() {
      if (!current) {
        current = loadInitial()
      }
      return current
    },
    set(nextInput: string) {
      const resolved = resolveLocalKbHome(nextInput)
      if (!resolved.ok) return resolved
      persist(resolved.uri)
      current = { kbHome: resolved.uri, rootDir: resolved.rootDir }
      return { ok: true, kbHome: current.kbHome, rootDir: current.rootDir }
    },
  }
}
