import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { build, parse } from '@ursi/location'
import { ResourceEngine } from '@ursi/resource-engine'
import { FS_WEB_API } from '../config.ts'
import { HomeError } from '../shared/pi-home.ts'

const SSH_ARGS_CACHE_MS = 60_000
const REMOTE_HOME_CACHE_MS = 5 * 60_000

const sshArgsCache = new Map<string, { args: string[]; expiresAt: number }>()
const sshArgsInflight = new Map<string, Promise<string[]>>()
const remoteHomeCache = new Map<string, { homePath: string; expiresAt: number }>()

export function isRemoteEnabled(): boolean {
  return Boolean(FS_WEB_API)
}

export async function fetchDeviceSshArgs(device: string): Promise<string[]> {
  if (!FS_WEB_API) {
    throw new HomeError(`未配置 FS_WEB_API，无法解析远程设备 ${device}`, 503, 'fs_unavailable')
  }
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
        `${FS_WEB_API}/devices/${encodeURIComponent(device)}/ssh-args`,
        { signal: AbortSignal.timeout(5_000) },
      )
      if (res.status === 404) {
        throw new HomeError(`远程设备不存在：${device}`, 404, 'device_not_found')
      }
      if (!res.ok) {
        throw new HomeError(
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
      if (err instanceof HomeError) throw err
      throw new HomeError(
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
  if (!FS_WEB_API) return []
  try {
    const res = await fetch(`${FS_WEB_API}/devices`, {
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

export async function resolveRemotePiHome(device: string): Promise<string> {
  const now = Date.now()
  const cached = remoteHomeCache.get(device)
  if (cached && cached.expiresAt > now) {
    return cached.homePath
  }
  const engine = getResourceEngine()
  try {
    const loc = await engine.realize(`ssh://${device}/~/.pi/agent`)
    remoteHomeCache.set(device, {
      homePath: loc.path,
      expiresAt: Date.now() + REMOTE_HOME_CACHE_MS,
    })
    return loc.path
  } catch {
    const out = await engine.exec(
      `ssh://${device}/`,
      [],
      'sh',
      ['-lc', 'printf %s "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"'],
      8_000,
    )
    const homePath = out.stdout.trim()
    if (!homePath.startsWith('/')) {
      throw new HomeError(`无法解析远程设备 ${device} 的 pi home`, 503, 'ssh_unavailable')
    }
    remoteHomeCache.set(device, {
      homePath,
      expiresAt: Date.now() + REMOTE_HOME_CACHE_MS,
    })
    return homePath
  }
}

export interface ResolvedPiCwd {
  kind: 'local' | 'ssh'
  device: string | null
  cwd: string
  locationUri: string
}

export function resolvePiCwdUri(
  rawCwd?: string | null,
  fallbackCwd = process.cwd(),
): ResolvedPiCwd {
  const input = (rawCwd ?? '').trim() || fallbackCwd
  if (input.startsWith('ssh://')) {
    let loc
    try {
      loc = parse(input, { home: homedir() })
    } catch (err) {
      throw new HomeError(
        `无效的远程位置 URI：${err instanceof Error ? err.message : String(err)}`,
        400,
        'invalid_cwd',
      )
    }
    if (loc.scheme !== 'ssh' || !loc.device) {
      throw new HomeError(`ssh:// 位置缺少设备名：${input}`, 400, 'invalid_cwd')
    }
    return {
      kind: 'ssh',
      device: loc.device,
      cwd: loc.path,
      locationUri: loc.uri,
    }
  }
  const loc = input.startsWith('file://')
    ? parse(input, { home: homedir() })
    : build('file', resolve(input))
  return {
    kind: 'local',
    device: null,
    cwd: loc.path,
    locationUri: loc.uri,
  }
}

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}
