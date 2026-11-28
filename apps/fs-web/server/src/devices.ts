import { execFile } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isValidDevice } from '@ursi/location/listing'
import { ProviderError } from './local-provider.ts'

/**
 * 设备注册表：位置契约里的 `ssh://<设备名>` 到此查实际连机器的 ssh 参数。
 *
 * 设备清单是 fs-web 自己管的事实，落在本地 sqlite（`node:sqlite`，无第三方依赖），
 * 不再向 ssh-web 查询。表结构与 ssh-web 的连接表一致，便于一次性迁移。
 */

/**
 * 设备名规则与 `@ursi/location` 的 DEVICE_PATTERN 同源，直接用位置契约的 `isValidDevice`。
 * 这里再导出一次，调用方不必关心它落在哪个包。
 */
export { isValidDevice }

/** 设备名的错误提示文案（正则原文），前后端展示同一条规则。 */
export const DEVICE_NAME_RULE = '设备名须匹配 [A-Za-z0-9][A-Za-z0-9._-]*'

export interface Device {
  id: number
  name: string
  /** 完整 ssh 命令，如 `ssh -p 10000 root@nm105`。 */
  command: string
  createdAt: string
  updatedAt: string
}

export interface DevicePatch {
  name?: string
  command?: string
}

export interface DeviceStore {
  list(): Device[]
  get(name: string): Device | null
  insert(name: string, command: string): Device
  /** 不存在返回 null；newName 与其它设备重名时抛 409 exists。 */
  update(name: string, patch: DevicePatch): Device | null
  /** 返回是否真的删掉了一行。 */
  remove(name: string): boolean
  close(): void
}

const COLUMNS = 'id, name, command, created_at AS createdAt, updated_at AS updatedAt'

/**
 * 打开设备库并建表。`:memory:` 是测试默认值；
 * 文件路径的父目录不存在时按需创建（与 ssh-web 的 connect 行为一致）。
 */
export function createDeviceStore(dbPath: string): DeviceStore {
  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE IF NOT EXISTS devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    command TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)

  const selectByName = db.prepare(`SELECT ${COLUMNS} FROM devices WHERE name = ?`)
  const selectAll = db.prepare(`SELECT ${COLUMNS} FROM devices`)

  function get(name: string): Device | null {
    return (selectByName.get(name) as unknown as Device | undefined) ?? null
  }

  return {
    list() {
      // 按 name 码位序：设备名限定 ASCII 字符集，code unit 序与码位序一致。
      return (selectAll.all() as unknown as Device[]).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    },

    get,

    insert(name, command) {
      const now = new Date().toISOString()
      const info = db
        .prepare('INSERT INTO devices (name, command, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run(name, command, now, now)
      return {
        id: Number(info.lastInsertRowid),
        name,
        command,
        createdAt: now,
        updatedAt: now,
      }
    },

    update(name, patch) {
      const existing = get(name)
      if (!existing) return null
      const nextName = patch.name ?? existing.name
      const nextCommand = patch.command ?? existing.command
      if (nextName !== existing.name && get(nextName)) {
        throw new ProviderError('exists', 409, `设备已存在：${nextName}`)
      }
      const now = new Date().toISOString()
      db.prepare('UPDATE devices SET name = ?, command = ?, updated_at = ? WHERE id = ?')
        .run(nextName, nextCommand, now, existing.id)
      return { ...existing, name: nextName, command: nextCommand, updatedAt: now }
    },

    remove(name) {
      const info = db.prepare('DELETE FROM devices WHERE name = ?').run(name)
      return Number(info.changes) > 0
    },

    close() {
      db.close()
    },
  }
}

/**
 * 校验并规整 ssh 命令：首词必须是 ssh，且不含引号与反斜杠。
 *
 * 引号与反斜杠在 Rust 版里由 shell 自己解释，这里按 /\s+/ 切分成参数数组直接交给
 * execFile，不做 shell 展开；含引号的命令在两种解释下语义不同，一律拒绝，
 * 需要端口或用户请写进 `~/.ssh/config` 别名。
 */
export function validateSshCommand(command: string): string {
  const trimmed = command.trim()
  if (trimmed.length === 0) {
    throw new ProviderError('bad_request', 400, 'command 不能为空')
  }
  const first = trimmed.split(/\s+/)[0] ?? ''
  if (first !== 'ssh') {
    throw new ProviderError('bad_request', 400, `command 必须以 ssh 开头，收到：${first}`)
  }
  if (/["'\\]/.test(trimmed)) {
    throw new ProviderError('bad_request', 400, '命令含引号或反斜杠，请改用 ~/.ssh/config 别名')
  }
  return trimmed
}

/** ssh 命令 → 调用参数（去掉首词 ssh，去掉终端用 `-t`/`-tt`）。 */
export function commandSshArgs(command: string): string[] {
  return command
    .trim()
    .split(/\s+/)
    .slice(1)
    .filter((arg) => arg !== '-t' && arg !== '-tt')
}

/** 批量 ssh 的基础参数：不分配 PTY，没人能回答密码提示时立即失败。 */
const BATCH_OPTIONS = [
  '-o',
  'BatchMode=yes',
  '-o',
  'StrictHostKeyChecking=accept-new',
  // 登录 banner 走 stderr，会把真正的失败原因挤掉；ERROR 级别只留 ssh 自己的错误。
  '-o',
  'LogLevel=ERROR',
]

const PROBE_TIMEOUT_MS = 15_000
const DISCOVER_TIMEOUT_MS = 5_000

/**
 * 连接自检：批量 ssh 跑一次 `hostname`，只验证传输层与认证。
 * 成功返回远端主机名；失败时错误消息是 OpenSSH 的 stderr 原文（没有 stderr 时给退出码）。
 */
export function probeConnection(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'ssh',
      [...commandSshArgs(command), ...BATCH_OPTIONS, 'hostname'],
      { timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', env: { ...process.env, LC_ALL: 'C' } },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim()
          const exit = typeof error.code === 'number' ? String(error.code) : '?'
          reject(new Error(detail || `ssh 连接失败（exit ${exit}）`))
          return
        }
        resolve(stdout.trim())
      },
    )
  })
}

export interface DiscoveredHost {
  host: string
  user: string | null
  /** 22 是默认端口，视为未设。 */
  port: number | null
}

/** OpenSSH 的通配符与否定模式，这类条目不是一台具体主机，不能导入。 */
function isPattern(host: string): boolean {
  return /[*?!]/.test(host)
}

/** 单台主机名允许的最长长度（DNS 主机名上限）。 */
const MAX_HOST_LENGTH = 255

function sshConfigPath(): string {
  return path.join(process.env.HOME || os.homedir(), '.ssh', 'config')
}

/**
 * `~/.ssh/config` 里声明的具体主机别名。
 * 不自己解析配置：Include 展开与通配符匹配是 OpenSSH 的语义，这里先按 `Host ` 行取别名。
 */
async function listConfigHosts(): Promise<string[]> {
  const config = sshConfigPath()
  let text: string
  try {
    text = await readFile(config, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${config} 不存在`)
    throw error
  }
  const hosts: string[] = []
  for (const line of text.split('\n')) {
    // 只取 `Host` 指令行的别名列表：HostName/HostKey* 因后缀不是空格不会命中。
    if (!line.startsWith('Host ')) continue
    for (const host of line.slice('Host '.length).split(/\s+/)) {
      if (!host || isPattern(host) || host.length > MAX_HOST_LENGTH) continue
      if (!hosts.includes(host)) hosts.push(host)
    }
  }
  return hosts
}

/** `ssh -G <host>` 只读本机配置，抽出 user 与 port；超时或失败抛错。 */
function queryHost(host: string): Promise<{ user: string | null; port: number | null }> {
  return new Promise((resolve, reject) => {
    execFile(
      'ssh',
      ['-G', '-o', 'BatchMode=yes', host],
      { timeout: DISCOVER_TIMEOUT_MS, killSignal: 'SIGKILL', env: { ...process.env, LC_ALL: 'C' } },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || `ssh -G ${host} 失败：${error.message}`))
          return
        }
        let user: string | null = null
        let port: number | null = null
        for (const line of stdout.split('\n')) {
          const space = line.indexOf(' ')
          if (space < 0) continue
          const key = line.slice(0, space)
          const value = line.slice(space + 1).trim()
          if (key === 'user') user = value || null
          else if (key === 'port') {
            const parsed = Number.parseInt(value, 10)
            port = Number.isFinite(parsed) && parsed !== 22 ? parsed : null
          }
        }
        resolve({ user, port })
      },
    )
  })
}

/**
 * 发现可导入的主机：先列别名，再逐台查最终生效配置。
 * 单台查询失败跳过，其余照常返回。
 */
export async function discoverSshHosts(): Promise<DiscoveredHost[]> {
  const hosts = await listConfigHosts()
  const discovered: DiscoveredHost[] = []
  for (const host of hosts) {
    try {
      const { user, port } = await queryHost(host)
      discovered.push({ host, user, port })
    } catch {
      continue
    }
  }
  return discovered
}
