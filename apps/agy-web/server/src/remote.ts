import { hostname } from 'node:os'
import { ResourceEngine, ResourceEngineError } from '@ursi/resource-engine'
import { AgyError, FS_WEB_URL } from './config.ts'

const HOSTNAME = hostname()
const SSH_ARGS_CACHE_MS = 60_000
const REMOTE_HOME_CACHE_MS = 5 * 60_000

const sshArgsCache = new Map<string, { args: string[]; expiresAt: number }>()
const sshArgsInflight = new Map<string, Promise<string[]>>()
const remoteHomeCache = new Map<string, { homePath: string; expiresAt: number }>()

export function isRemoteEnabled(): boolean {
  return true
}

export async function fetchDeviceSshArgs(device: string): Promise<string[]> {
  const now = Date.now()
  const cached = sshArgsCache.get(device)
  if (cached && cached.expiresAt > now) {
    return cached.args
  }
  const existing = sshArgsInflight.get(device)
  if (existing) return existing

  const promise = (async () => {
    try {
      const res = await fetch(
        `${FS_WEB_URL}/devices/${encodeURIComponent(device)}/ssh-args`,
        { signal: AbortSignal.timeout(5_000) },
      )
      if (res.status === 404) {
        throw new AgyError(`远程设备不存在：${device}`, 404, 'device_not_found')
      }
      if (!res.ok) {
        throw new AgyError(
          `获取设备 ${device} SSH 参数失败（HTTP ${res.status}）`,
          503,
          'fs_unavailable',
        )
      }
      const data = (await res.json()) as { args?: unknown }
      const args = Array.isArray(data.args)
        ? data.args.filter((item): item is string => typeof item === 'string')
        : []
      sshArgsCache.set(device, { args, expiresAt: Date.now() + SSH_ARGS_CACHE_MS })
      return args
    } catch (err) {
      if (err instanceof AgyError) throw err
      throw new AgyError(
        `无法连接 fs-web 获取设备 ${device} 参数：${err instanceof Error ? err.message : String(err)}`,
        503,
        'fs_unavailable',
      )
    } finally {
      sshArgsInflight.delete(device)
    }
  })()

  sshArgsInflight.set(device, promise)
  return promise
}

export async function listRegisteredDevices(): Promise<string[]> {
  try {
    const res = await fetch(`${FS_WEB_URL}/devices`, {
      signal: AbortSignal.timeout(4_000),
    })
    if (!res.ok) return []
    const data = (await res.json()) as { devices?: Array<{ name?: string }> }
    if (!Array.isArray(data.devices)) return []
    return data.devices
      .map((d) => (typeof d.name === 'string' ? d.name.trim() : ''))
      .filter(Boolean)
  } catch {
    return []
  }
}

let sharedEngine: ResourceEngine | null = null

export function getResourceEngine(): ResourceEngine {
  if (!sharedEngine) {
    sharedEngine = new ResourceEngine({
      fetchSshArgs: fetchDeviceSshArgs,
    })
  }
  return sharedEngine
}

export async function shutdownResourceEngine(): Promise<void> {
  if (sharedEngine) {
    await sharedEngine.shutdown()
    sharedEngine = null
  }
}

function isUnreachableDeviceError(err: unknown): boolean {
  return (
    err instanceof ResourceEngineError &&
    (err.code === 'ssh_unavailable' || err.code === 'device_not_found')
  )
}

export async function resolveRemoteAgyHome(device: string): Promise<string> {
  const now = Date.now()
  const cached = remoteHomeCache.get(device)
  if (cached && cached.expiresAt > now) {
    return cached.homePath
  }
  const engine = getResourceEngine()
  try {
    const loc = await engine.realize(`ssh://${device}/~/.gemini/antigravity-cli`)
    remoteHomeCache.set(device, {
      homePath: loc.path,
      expiresAt: Date.now() + REMOTE_HOME_CACHE_MS,
    })
    return loc.path
  } catch (err) {
    if (isUnreachableDeviceError(err)) throw err
    const out = await engine.exec(`ssh://${device}/`, 'sh', [
      '-lc',
      'printf %s "${AGY_HOME:-$HOME/.gemini/antigravity-cli}"',
    ], 8_000)
    const homePath = out.stdout.trim()
    if (!homePath.startsWith('/')) {
      throw new AgyError(`无法解析远程设备 ${device} 的 AGY_HOME`, 503, 'ssh_unavailable')
    }
    remoteHomeCache.set(device, {
      homePath,
      expiresAt: Date.now() + REMOTE_HOME_CACHE_MS,
    })
    return homePath
  }
}

/**
 * 设备是否就是本机（如 fs-web 里登记的 `localhost`，或 ssh 回到自己的别名）。
 * 是本机就不该再按远程扫一遍，否则同一进程会在列表里出现两份。
 */
export async function isSelfDevice(device: string): Promise<boolean> {
  const engine = getResourceEngine()
  try {
    const out = await engine.exec(`ssh://${device}/`, 'hostname', [], 8_000)
    return out.stdout.trim() === HOSTNAME
  } catch (err) {
    if (isUnreachableDeviceError(err)) throw err
    return false
  }
}

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/** 经 `@ursi/resource-engine` 递归确保本机目录存在。 */
export async function ensureLocalDir(dirPath: string): Promise<void> {
  const engine = getResourceEngine()
  const parts = dirPath.split('/').filter(Boolean)
  let existingIdx = parts.length
  while (existingIdx > 0) {
    const candidate = `/${parts.slice(0, existingIdx).join('/')}`
    const exists = await engine.stat(`file://${candidate}`, []).then(() => true, () => false)
    if (exists) break
    existingIdx -= 1
  }
  for (let i = existingIdx; i < parts.length; i += 1) {
    const parent = i === 0 ? '/' : `/${parts.slice(0, i).join('/')}`
    await engine.mkdir(`file://${parent}`, [parts[i]]).catch((err) => {
      if ((err as { code?: string })?.code !== 'already_exists') throw err
    })
  }
}
