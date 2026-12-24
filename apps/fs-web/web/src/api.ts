import { parse } from '@ursi/location'
import type { DirListing } from '@ursi/location/listing'
import type {
  ApiError,
  DirListingDto,
  EntryDto,
  ExecOutput,
  GitBranchesDto,
  GitCommitDto,
  GitDiffDto,
  GitDiffScope,
  GitLogDto,
  GitStatusDto,
  WorkspaceCapabilities,
  WorkspaceInfo,
} from '../../server/src/types.ts'

export type {
  ApiError,
  DirListingDto,
  EntryDto,
  ExecOutput,
  GitBranchesDto,
  GitCommitDto,
  GitDiffDto,
  GitDiffScope,
  GitLogDto,
  GitStatusDto,
  WorkspaceCapabilities,
  WorkspaceInfo,
}
export type { GitChangeDto } from '../../server/src/types.ts'

/** 统一错误：code 与服务端 ApiError 对齐，组件按 code 分支。 */
export class ApiClientError extends Error {
  code: string
  status: number
  constructor(code: string, status: number, message: string) {
    super(message)
    this.code = code
    this.status = status
  }
}

interface ReadResult {
  content: string
  mtime: number
  size: number
}

/** 一台已登记的设备：位置契约里的 `ssh://<name>` 靠 `command` 连过去。 */
export interface DeviceInfo {
  name: string
  command: string
  createdAt: string
  updatedAt: string
}

/** 连接自检结果：ok 时 detail 是远端主机名，否则是 OpenSSH 的失败原因。 */
export interface DeviceTestResult {
  ok: boolean
  detail: string | null
}

/** 远端 ursi-agent 探测结果：由 `devices-ping` 返回。 */
export interface DevicePingResult {
  ok: boolean
  rttMs: number
  version: string
  os: string
  arch: string
}

/** 批量导入结果：逐条独立校验，单条失败只记原因。 */
export interface DeviceImportResult {
  imported: { name: string }[]
  failed: { name: string; reason: string }[]
}

/** 本机 ssh config 里发现的一台可导入主机。 */
export interface SshConfigHost {
  host: string
  user: string | null
  /** 22 是默认端口，视为未设。 */
  port: number | null
}

interface WriteResult {
  mtime: number
}

/**
 * HTTP 客户端。apiBaseUrl 由宿主注入（模块契约第 6 条），缺省走开发代理。
 * 除 workspaces 外一律 POST + JSON，path 用 segments 数组。
 */
export class WorkspaceApi {
  constructor(readonly baseUrl: string) {}

  private async post<T>(route: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${this.baseUrl}/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return this.toResult<T>(res)
  }

  private async get<T>(route: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}/${route}`, { headers: { accept: 'application/json' } })
    return this.toResult<T>(res)
  }

  /** 响应体解析与错误归一：非 2xx 一律抛 ApiClientError（code 来自服务端 ApiError）。 */
  private async toResult<T>(res: Response): Promise<T> {
    const json: unknown = await res.json().catch(() => ({ code: 'io', message: `响应不是 JSON（${res.status}）` }))
    if (!res.ok) {
      const apiError = json as ApiError
      throw new ApiClientError(apiError.code ?? 'io', res.status, apiError.message ?? `请求失败（${res.status}）`)
    }
    return json as T
  }

  async workspaces(): Promise<WorkspaceInfo[]> {
    return this.get<WorkspaceInfo[]>('workspaces')
  }

  /** 任意目录浏览（选目录组件用，不经 workspace 清单）；非 2xx 抛 ApiClientError。 */
  browse(rawPath: string): Promise<DirListingDto> {
    return this.get<DirListingDto>(`browse?path=${encodeURIComponent(rawPath)}`)
  }

  /**
   * 选目录组件的数据源：服务端 DTO 里的位置是 URI 字符串，这里解析成 Location 再交给组件。
   * 模块内的「添加目录」与导出给兄弟模块的 `commands.browse` 共用这一份适配。
   */
  listDir = (target: string): Promise<DirListing> =>
    this.browse(target).then((dto) => ({
      location: parse(dto.location),
      parent: dto.parent ? parse(dto.parent) : null,
      entries: dto.entries,
    }))

  /** 在已存在的目录下新建子目录（选目录时顺手建一层）。 */
  createDir = (target: string, name: string): Promise<void> =>
    this.post<{ location: string }>('create-dir', { target, name }).then(() => undefined)

  list(workspaceId: string, path: string[]): Promise<{ entries: EntryDto[] }> {
    return this.post('list', { workspaceId, path })
  }

  read(workspaceId: string, path: string[]): Promise<ReadResult> {
    return this.post('read', { workspaceId, path })
  }

  /** 构造静态资源直出 URL，供 HTML 预览 iframe 与新标签页加载相对路径资源。 */
  rawUrl(workspaceId: string, path: string[]): string {
    const base = this.baseUrl.replace(/\/+$/, '')
    const encoded = path.map((seg) => encodeURIComponent(seg)).join('/')
    return encoded
      ? `${base}/raw/${encodeURIComponent(workspaceId)}/${encoded}`
      : `${base}/raw/${encodeURIComponent(workspaceId)}/`
  }

  /** 下载文件或目录（目录由服务端打包为 .tar.gz）；返回文件名与二进制 Blob。 */
  async download(workspaceId: string, path: string[]): Promise<{ filename: string; blob: Blob }> {
    const res = await fetch(`${this.baseUrl}/download`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, path }),
    })
    if (!res.ok) {
      await this.toResult(res)
    }
    const disposition = res.headers.get('content-disposition') ?? ''
    const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(disposition)
    const plainMatch = /filename="([^"]+)"/i.exec(disposition)
    const fallback = path[path.length - 1] ?? 'download'
    const filename = utf8Match
      ? decodeURIComponent(utf8Match[1]!)
      : plainMatch
        ? plainMatch[1]!
        : fallback
    const blob = await res.blob()
    return { filename, blob }
  }

  write(
    workspaceId: string,
    path: string[],
    content: string,
    options: { expectMtime?: number; overwrite?: boolean } = {},
  ): Promise<WriteResult> {
    return this.post('write', { workspaceId, path, content, ...options })
  }

  /** 上传原始二进制文件到指定路径；元数据放 query，请求体直传字节流（上限 30MB）。 */
  async upload(
    workspaceId: string,
    path: string[],
    content: Blob | ArrayBuffer | Uint8Array,
    options: { overwrite?: boolean } = {},
  ): Promise<WriteResult> {
    const params = new URLSearchParams({
      workspaceId,
      path: JSON.stringify(path),
    })
    if (options.overwrite) params.set('overwrite', 'true')
    const res = await fetch(`${this.baseUrl}/upload?${params.toString()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: content as BodyInit,
    })
    return this.toResult<WriteResult>(res)
  }

  mkdir(workspaceId: string, path: string[]): Promise<EntryDto> {
    return this.post('mkdir', { workspaceId, path })
  }

  rename(workspaceId: string, path: string[], newName: string): Promise<EntryDto> {
    return this.post('rename', { workspaceId, path, newName })
  }

  delete(workspaceId: string, path: string[]): Promise<{ ok: true }> {
    return this.post('delete', { workspaceId, path })
  }

  gitStatus(workspaceId: string): Promise<GitStatusDto> {
    return this.post('git-status', { workspaceId })
  }

  /** 推送当前分支到 upstream。 */
  gitPush(workspaceId: string): Promise<{ ok: true }> {
    return this.post('git-push', { workspaceId })
  }

  /** 拉取并快进当前分支；分叉或冲突时抛错。 */
  gitPull(workspaceId: string): Promise<{ ok: true }> {
    return this.post('git-pull', { workspaceId })
  }

  /** 分支与远端分支树。 */
  gitBranches(workspaceId: string): Promise<GitBranchesDto> {
    return this.post('git-branches', { workspaceId })
  }

  gitDiff(workspaceId: string, path: string[], scope: GitDiffScope = 'unstaged'): Promise<GitDiffDto> {
    return this.post('git-diff', { workspaceId, path, scope })
  }

  gitStage(workspaceId: string, path: string[]): Promise<{ ok: true }> {
    return this.post('git-stage', { workspaceId, path })
  }

  gitUnstage(workspaceId: string, path: string[]): Promise<{ ok: true }> {
    return this.post('git-unstage', { workspaceId, path })
  }

  gitDiscard(workspaceId: string, path: string[]): Promise<{ ok: true }> {
    return this.post('git-discard', { workspaceId, path })
  }

  gitCommit(workspaceId: string, message: string): Promise<{ ok: true }> {
    return this.post('git-commit', { workspaceId, message })
  }

  gitLog(workspaceId: string, limit?: number): Promise<GitLogDto> {
    return this.post('git-log', limit !== undefined ? { workspaceId, limit } : { workspaceId })
  }

  exec(
    workspaceId: string,
    path: string[],
    command: string,
    args: string[] = [],
    timeoutMs?: number,
  ): Promise<ExecOutput> {
    return this.post('exec', { workspaceId, path, command, args, timeoutMs })
  }

  /** 运行时添加目录：服务端 realpath 探活后返回完整 WorkspaceInfo。 */
  addWorkspace(root: string): Promise<WorkspaceInfo> {
    return this.post('workspaces-add', { root })
  }

  /** 临时跟随目录：仅驻留服务端内存，不落盘；已在固定清单里则直接返回对应条目。 */
  followWorkspace(root: string, label?: string): Promise<WorkspaceInfo> {
    return this.post('workspaces-follow', label ? { root, label } : { root })
  }

  /** label 与 description 至少一项；都传则同时更新。 */
  renameWorkspace(
    workspaceId: string,
    fields: { label?: string; description?: string },
  ): Promise<WorkspaceInfo> {
    return this.post('workspaces-rename', { workspaceId, ...fields })
  }

  removeWorkspace(workspaceId: string): Promise<{ ok: true }> {
    return this.post('workspaces-remove', { workspaceId })
  }

  /** 设备清单（fs-web 自己持有的事实，按名称码位序）。 */
  async devices(): Promise<DeviceInfo[]> {
    const result = await this.get<{ devices: DeviceInfo[] }>('devices')
    return result.devices
  }

  /** 连接自检：只跑一次远端 `hostname`，不落库。 */
  devicesTest(command: string): Promise<DeviceTestResult> {
    return this.post('devices-test', { command })
  }

  /** 探测或复用长连接通道的 ursi-agent 版本、RTT 与能力。 */
  devicesPing(name: string): Promise<DevicePingResult> {
    return this.post('devices-ping', { name })
  }

  devicesCreate(name: string, command: string): Promise<{ name: string }> {
    return this.post('devices', { name, command })
  }

  devicesImport(devices: { name: string; command: string }[]): Promise<DeviceImportResult> {
    return this.post('devices-import', { devices })
  }

  /** 改名与改命令都是可选字段，至少给一项；改名后其下目录需要重新就绪。 */
  devicesUpdate(name: string, patch: { newName?: string; command?: string }): Promise<void> {
    return this.post('devices-update', { name, ...patch }).then(() => undefined)
  }

  devicesRemove(name: string): Promise<void> {
    return this.post('devices-remove', { name }).then(() => undefined)
  }

  /** 本机 ssh config 里声明的具体主机，给批量导入用。 */
  async sshConfigHosts(): Promise<SshConfigHost[]> {
    const result = await this.get<{ hosts: SshConfigHost[] }>('ssh-config/hosts')
    return result.hosts
  }
}

/** 键：JSON 编码的 [workspaceId, ...segments]。文件名可含任意可见字符，JSON 编码无歧义且可逆。 */
export type FileKey = string

export function makeKey(workspaceId: string, segments: string[]): FileKey {
  return JSON.stringify([workspaceId, ...segments])
}

export function keyToParent(key: FileKey): { parentKey: FileKey; name: string } | null {
  const parts = JSON.parse(key) as string[]
  if (parts.length < 2) return null
  return { parentKey: JSON.stringify(parts.slice(0, -1)), name: parts[parts.length - 1]! }
}

export function keyToWorkspaceId(key: FileKey): string {
  return (JSON.parse(key) as string[])[0]!
}

export function keyAppend(key: FileKey, name: string): FileKey {
  return JSON.stringify([...(JSON.parse(key) as string[]), name])
}

export function keySegments(key: FileKey): { workspaceId: string; path: string[] } {
  const parts = JSON.parse(key) as string[]
  return { workspaceId: parts[0]!, path: parts.slice(1) }
}

export function keyName(key: FileKey): string {
  const parts = JSON.parse(key) as string[]
  return parts[parts.length - 1] ?? parts[0]!
}

const BINARY_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.avif']

export function isBinaryImageName(filename: string): boolean {
  const lower = filename.toLowerCase()
  return BINARY_IMAGE_EXTS.some((ext) => lower.endsWith(ext))
}

export function isSvgName(filename: string): boolean {
  return filename.toLowerCase().endsWith('.svg')
}
