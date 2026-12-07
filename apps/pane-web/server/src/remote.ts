import { hostname } from 'node:os'
import { ResourceEngine } from '@ursi/resource-engine'
import { FS_WEB_URL, PaneError } from './config.ts'

const HOSTNAME = hostname()
const SSH_ARGS_CACHE_MS = 60_000

const sshArgsCache = new Map<string, { args: string[]; expiresAt: number }>()
const sshArgsInflight = new Map<string, Promise<string[]>>()

export async function fetchDeviceSshArgs(device: string): Promise<string[]> {
  const now = Date.now()
  const cached = sshArgsCache.get(device)
  if (cached && cached.expiresAt > now) return cached.args
  const existing = sshArgsInflight.get(device)
  if (existing) return existing

  const promise = (async () => {
    try {
      const res = await fetch(`${FS_WEB_URL}/devices/${encodeURIComponent(device)}/ssh-args`, {
        signal: AbortSignal.timeout(5_000),
      })
      if (res.status === 404) throw new PaneError(`远程设备不存在：${device}`, 404, 'device_not_found')
      if (!res.ok) throw new PaneError(`获取设备 ${device} SSH 参数失败（HTTP ${res.status}）`, 503, 'fs_unavailable')
      const data = (await res.json()) as { args?: unknown }
      const args = Array.isArray(data.args) ? data.args.filter((x): x is string => typeof x === 'string') : []
      sshArgsCache.set(device, { args, expiresAt: Date.now() + SSH_ARGS_CACHE_MS })
      return args
    } catch (err) {
      if (err instanceof PaneError) throw err
      throw new PaneError(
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
    const res = await fetch(`${FS_WEB_URL}/devices`, { signal: AbortSignal.timeout(4_000) })
    if (!res.ok) return []
    const data = (await res.json()) as { devices?: Array<{ name?: string }> }
    if (!Array.isArray(data.devices)) return []
    return data.devices.map((d) => (typeof d.name === 'string' ? d.name.trim() : '')).filter(Boolean)
  } catch {
    return []
  }
}

let sharedEngine: ResourceEngine | null = null

export function getResourceEngine(): ResourceEngine {
  if (!sharedEngine) {
    sharedEngine = new ResourceEngine({ fetchSshArgs: fetchDeviceSshArgs })
  }
  return sharedEngine
}

export async function shutdownResourceEngine(): Promise<void> {
  if (sharedEngine) {
    await sharedEngine.shutdown()
    sharedEngine = null
  }
}

export async function isSelfDevice(device: string): Promise<boolean> {
  if (device === 'local' || device === 'localhost' || device === HOSTNAME) return true
  try {
    const res = await getResourceEngine().exec(`ssh://${device}/`, 'hostname', [], 4_000)
    return res.exitCode === 0 && res.stdout.trim() === HOSTNAME
  } catch {
    return false
  }
}
