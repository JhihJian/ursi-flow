import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { arch, platform } from 'node:process'
import { fileURLToPath } from 'node:url'
import { build, parentOf, parse, type Location } from '@ursi/location'
import { createGitExtension, type GitExtension, type NativeGitBinding } from './git.ts'

/**
 * `@ursi/resource-engine` 的 TypeScript 封装。
 *
 * 所有方法都以位置 URI 为入口：本机 `file:///abs/path`、远程 `ssh://<设备>/abs/path`。
 * 调用方不区分本机与远程，设备名、ssh 参数、复用通道都由引擎解析。
 *
 * 三组能力的约束不同，这是理解本模块的关键：
 *
 * - **文件**（`browse` `list` `read` `write` …）：参数是「根 + 根内段」，每次先 realpath 再校验不越出根。
 *   根是安全边界，调用方必须是已经确定好的目录。
 * - **进程**（`exec` `openPty`）：参数是「工作目录」，只要求是已存在的目录。进程的 cwd 是一个位置，
 *   不是「某根下的文件」，所以没有越界校验。`~` 在哪台机器上解析由位置决定。
 * - **观测**（`watch` `watchDirFiles` `sqliteQuery`）：与文件同约束，读的是某个根下的文件。
 *
 * Git 不在这里，见 `@ursi/resource-engine/git`。
 */

export interface ResourceTargetInput {
  kind: 'local' | 'ssh'
  root: string
  device?: string
  sshArgs?: string[]
}

export interface EntryDto {
  name: string
  type: 'dir' | 'file'
  size: number
  mtime: number
}

export interface BrowseResult {
  location: Location
  parent: Location | null
  entries: { name: string }[]
}

export interface ReadResult {
  content: string
  mtime: number
  size: number
}

export interface DownloadResult {
  filename: string
  mime: string
  data: Buffer
}

export interface WriteOptions {
  expectMtime?: number
  overwrite?: boolean
}

export interface WriteResult {
  mtime: number
}

export interface ExecResult {
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface FileContentDelta {
  upserts: Array<{ name: string; content: string }>
  removes: string[]
}

export interface PingResult {
  rttMs: number
  version: string
  os: string
  arch: string
  git: boolean
}

export type SqlParam = null | number | string | Uint8Array

export interface SqliteQueryResult {
  columns: string[]
  rows: (null | number | string | number[])[][]
}

export interface WatchEvent {
  kind: 'create' | 'modify' | 'remove' | 'other' | 'error'
  paths: string[]
  error?: string
}

export interface WatchHandle {
  close(): void
}

export interface PtyOptions {
  command: string
  args?: string[]
  cols: number
  rows: number
  env?: Record<string, string>
}

export interface PtyEvent {
  kind: 'data' | 'exit' | 'error'
  data?: Buffer
  exitCode?: number
  error?: string
}

export interface PtyHandle {
  write(data: Buffer | string): void
  resize(cols: number, rows: number): void
  close(): void
}

export class ResourceEngineError extends Error {
  code: string
  status: number
  constructor(code: string, status: number, message: string) {
    super(message)
    this.code = code
    this.status = status
  }
}

interface NativeBinding {
  NativeResourceEngine: new (agentDir?: string) => NativeGitBinding & {
    realize(target: ResourceTargetInput): Promise<string>
    browse(target: ResourceTargetInput): Promise<{ realPath: string; parentPath?: string; entries: string[] }>
    createDir(target: ResourceTargetInput, name: string): Promise<string>
    list(target: ResourceTargetInput, segments: string[]): Promise<EntryDto[]>
    read(target: ResourceTargetInput, segments: string[]): Promise<ReadResult>
    download(target: ResourceTargetInput, segments: string[]): Promise<DownloadResult>
    write(target: ResourceTargetInput, segments: string[], content: Buffer, options?: WriteOptions): Promise<WriteResult>
    stat(target: ResourceTargetInput, segments: string[]): Promise<EntryDto>
    mkdir(target: ResourceTargetInput, segments: string[]): Promise<EntryDto>
    rename(target: ResourceTargetInput, segments: string[], newName: string): Promise<EntryDto>
    delete(target: ResourceTargetInput, segments: string[]): Promise<void>
    exec(
      target: ResourceTargetInput,
      command: string,
      args: string[],
      timeoutMs?: number,
    ): Promise<ExecResult>
    sqliteQuery(
      target: ResourceTargetInput,
      segments: string[],
      sql: string,
      paramsJson?: string,
    ): Promise<string>
    watch(
      target: ResourceTargetInput,
      segments: string[],
      recursive: boolean,
      onEvent: (ev: WatchEvent) => void,
    ): Promise<WatchHandle>
    watchDirFiles(
      target: ResourceTargetInput,
      segments: string[],
      suffix: string,
      onDelta: (delta: FileContentDelta) => void,
    ): Promise<WatchHandle>
    openPty(
      target: ResourceTargetInput,
      options: {
        command: string
        args?: string[]
        cols: number
        rows: number
        env?: { key: string; value: string }[]
      },
      onEvent: (ev: PtyEvent) => void,
    ): Promise<PtyHandle>
    ping(device: string, sshArgs: string[]): Promise<PingResult>
    shutdown(): Promise<void>
  }
}

function platformTag(): string {
  if (platform === 'linux' && arch === 'x64') return 'linux-x64-gnu'
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64-gnu'
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64'
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x64'
  throw new Error(`@ursi/resource-engine 没有为 ${platform}-${arch} 构建原生模块`)
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const NATIVE_DIR = path.resolve(HERE, '..', 'native')

let cachedBinding: NativeBinding | null = null
function loadBinding(): NativeBinding {
  if (cachedBinding) return cachedBinding
  const require = createRequire(import.meta.url)
  cachedBinding = require(path.join(NATIVE_DIR, `ursi-resource.${platformTag()}.node`)) as NativeBinding
  return cachedBinding
}

export function rethrowNativeError(error: unknown): never {
  if (error instanceof Error) {
    const prefix = 'URSI_RES_ERR:'
    if (error.message.startsWith(prefix)) {
      const rest = error.message.slice(prefix.length)
      const first = rest.indexOf(':')
      const second = first >= 0 ? rest.indexOf(':', first + 1) : -1
      if (first > 0 && second > first) {
        const code = rest.slice(0, first)
        const status = Number(rest.slice(first + 1, second)) || 500
        const message = rest.slice(second + 1)
        throw new ResourceEngineError(code, status, message)
      }
    }
  }
  throw error
}

function buildLocation(loc: Location, realPath: string): Location {
  return loc.scheme === 'file' ? build('file', realPath) : build('ssh', loc.device!, realPath)
}

export type FetchSshArgs = (device: string) => Promise<string[]>

export interface ResourceEngineOptions {
  agentDir?: string
  fetchSshArgs?: FetchSshArgs
}

/** 一个位置 URI 解析成引擎内部目标后的产物：规范位置与交给原生层的输入。 */
export interface ResolvedTarget {
  loc: Location
  input: ResourceTargetInput
}

/**
 * 统一的资源引擎 TS 包装：按 Location scheme 分派到本机 syscall 或 SSH 复用通道。
 */
export class ResourceEngine {
  private readonly native: InstanceType<NativeBinding['NativeResourceEngine']>
  private readonly fetchSshArgs?: FetchSshArgs
  /** Git 能力。只有需要 Git 的模块才引用 `@ursi/resource-engine/git` 的类型。 */
  readonly git: GitExtension

  constructor(options: ResourceEngineOptions = {}) {
    const binding = loadBinding()
    this.native = new binding.NativeResourceEngine(options.agentDir ?? NATIVE_DIR)
    this.fetchSshArgs = options.fetchSshArgs
    this.git = createGitExtension(this, this.native)
  }

  /** 把位置 URI 解析成引擎目标：`file://` 走本机，`ssh://` 查设备参数后走复用通道。 */
  async resolveTarget(rawOrUri: string): Promise<ResolvedTarget> {
    const loc = parse(rawOrUri, { home: os.homedir() })
    if (loc.scheme === 'file') {
      return { loc, input: { kind: 'local', root: loc.path } }
    }
    if (!loc.device) {
      throw new ResourceEngineError('bad_request', 400, `ssh 位置缺少设备名：${loc.uri}`)
    }
    if (!this.fetchSshArgs) {
      throw new ResourceEngineError('device_not_found', 404, `未配置设备参数解析：${loc.device}`)
    }
    const sshArgs = await this.fetchSshArgs(loc.device)
    return { loc, input: { kind: 'ssh', device: loc.device, sshArgs, root: loc.path } }
  }

  private toTarget(rawOrUri: string): Promise<ResolvedTarget> {
    return this.resolveTarget(rawOrUri)
  }

  async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      rethrowNativeError(error)
    }
  }

  // ───────────── 位置 ─────────────

  /** 规范化一个位置：解析 `~`、realpath、确认是目录，返回规范 URI。 */
  async realize(rawOrUri: string): Promise<Location> {
    const { loc, input } = await this.toTarget(rawOrUri)
    const real = await this.call(() => this.native.realize(input))
    return buildLocation(loc, real)
  }

  /**
   * 探测一台设备：握手往返时延与对端 `ursi-agent` 的能力清单。
   * 收设备名而不是位置 URI，探测的对象是「这台机器能不能连上」，与它上的哪个目录无关。
   */
  async ping(device: string): Promise<PingResult> {
    if (!this.fetchSshArgs) {
      throw new ResourceEngineError('device_not_found', 404, `未配置设备参数解析：${device}`)
    }
    const sshArgs = await this.fetchSshArgs(device)
    return this.call(() => this.native.ping(device, sshArgs))
  }

  // ───────────── 文件 ─────────────

  async browse(rawOrUri: string): Promise<BrowseResult> {
    const { loc, input } = await this.toTarget(rawOrUri)
    const res = await this.call(() => this.native.browse(input))
    const location = buildLocation(loc, res.realPath)
    return {
      location,
      parent: parentOf(location),
      entries: res.entries
        .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
        .map((name) => ({ name })),
    }
  }

  async createDir(rawOrUri: string, name: string): Promise<Location> {
    const { loc, input } = await this.toTarget(rawOrUri)
    const real = await this.call(() => this.native.createDir(input, name))
    return buildLocation(loc, real)
  }

  async list(rootUri: string, segments: string[]): Promise<EntryDto[]> {
    const { input } = await this.toTarget(rootUri)
    const entries = await this.call(() => this.native.list(input, segments))
    return entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-Hans-CN')
    })
  }

  async read(rootUri: string, segments: string[]): Promise<ReadResult> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.read(input, segments))
  }

  async download(rootUri: string, segments: string[]): Promise<DownloadResult> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.download(input, segments))
  }

  async write(rootUri: string, segments: string[], content: string, options: WriteOptions = {}): Promise<WriteResult> {
    const { input } = await this.toTarget(rootUri)
    const buf = Buffer.from(content, 'utf8')
    return this.call(() => this.native.write(input, segments, buf, options))
  }

  async stat(rootUri: string, segments: string[]): Promise<EntryDto> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.stat(input, segments))
  }

  async mkdir(rootUri: string, segments: string[]): Promise<EntryDto> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.mkdir(input, segments))
  }

  async rename(rootUri: string, segments: string[], newName: string): Promise<EntryDto> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.rename(input, segments, newName))
  }

  async delete(rootUri: string, segments: string[]): Promise<void> {
    const { input } = await this.toTarget(rootUri)
    await this.call(() => this.native.delete(input, segments))
  }

  // ───────────── 进程 ─────────────

  /**
   * 在 `cwdUri` 里执行一条命令，等它结束。
   * `cwdUri` 必须是已存在的目录；`~` 按位置所在的机器展开。
   * 命令不加登录 shell 包装，环境由调用方在 `command` 与 `args` 里自己决定。
   */
  async exec(
    cwdUri: string,
    command: string,
    args: string[] = [],
    timeoutMs?: number,
  ): Promise<ExecResult> {
    const { input } = await this.toTarget(cwdUri)
    return this.call(() => this.native.exec(input, command, args, timeoutMs))
  }

  /**
   * 在 `cwdUri` 里起一个交互式终端。
   * 与 `exec` 同约束：cwd 是已存在的目录，不做越界校验。
   */
  async openPty(cwdUri: string, options: PtyOptions, onEvent: (ev: PtyEvent) => void): Promise<PtyHandle> {
    const { input } = await this.toTarget(cwdUri)
    const envList = options.env
      ? Object.entries(options.env).map(([key, value]) => ({ key, value }))
      : undefined
    const nativeHandle = await this.call(() =>
      this.native.openPty(
        input,
        {
          command: options.command,
          args: options.args,
          cols: options.cols,
          rows: options.rows,
          env: envList,
        },
        onEvent,
      ),
    )
    return {
      write: (data: Buffer | string) => {
        const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
        nativeHandle.write(buf)
      },
      resize: (cols: number, rows: number) => nativeHandle.resize(cols, rows),
      close: () => nativeHandle.close(),
    }
  }

  // ───────────── 观测 ─────────────

  async watch(
    rootUri: string,
    segments: string[],
    recursive: boolean,
    onEvent: (ev: WatchEvent) => void,
  ): Promise<WatchHandle> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.watch(input, segments, recursive, onEvent))
  }

  async watchDirFiles(
    rootUri: string,
    segments: string[],
    suffix: string,
    onDelta: (delta: FileContentDelta) => void,
  ): Promise<WatchHandle> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.watchDirFiles(input, segments, suffix, onDelta))
  }

  async sqliteQuery(
    rootUri: string,
    segments: string[],
    sql: string,
    params: SqlParam[] = [],
  ): Promise<SqliteQueryResult> {
    const { input } = await this.toTarget(rootUri)
    const encodedParams = params.map((p) => {
      if (p === null) return 'Null'
      if (typeof p === 'number') {
        return Number.isInteger(p) ? { Int: p } : { Float: p }
      }
      if (typeof p === 'string') return { Text: p }
      return { Blob: Array.from(p) }
    })
    const raw = await this.call(() =>
      this.native.sqliteQuery(input, segments, sql, JSON.stringify(encodedParams)),
    )
    const parsed = JSON.parse(raw) as {
      columns: string[]
      rows: (string | { Int?: number; Float?: number; Text?: string; Blob?: number[] })[][]
    }
    return {
      columns: parsed.columns,
      rows: parsed.rows.map((row) =>
        row.map((cell) => {
          if (cell === 'Null' || cell === null) return null
          if (typeof cell !== 'object') return null
          if ('Int' in cell && cell.Int !== undefined) return cell.Int
          if ('Float' in cell && cell.Float !== undefined) return cell.Float
          if ('Text' in cell && cell.Text !== undefined) return cell.Text
          if ('Blob' in cell && cell.Blob !== undefined) return cell.Blob
          return null
        }),
      ),
    }
  }

  async shutdown(): Promise<void> {
    await this.call(() => this.native.shutdown())
  }
}
