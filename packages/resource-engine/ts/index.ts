import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { arch, platform } from 'node:process'
import { fileURLToPath } from 'node:url'
import { build, parentOf, parse, type Location } from '@ursi/location'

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

export interface GitChangeDto {
  path: string[]
  index: string
  worktree: string
  kind: 'dir' | 'file'
}

export interface GitStatusDto {
  isRepo: boolean
  root: string | null
  branch: string | null
  upstream?: string
  ahead: number
  behind: number
  latestCommitTitle?: string
  changes: GitChangeDto[]
  additions: number
  deletions: number
}

export interface GitBranchNodeDto {
  name: string
  kind: 'dir' | 'branch'
  hash?: string
  current?: boolean
  upstream?: string
  children?: GitBranchNodeDto[]
}

export interface GitBranchesDto {
  isRepo: boolean
  branch: string | null
  locals: GitBranchNodeDto[]
  remotes: GitBranchNodeDto[]
}

export interface GitDiffDto {
  supported: boolean
  status: string
  patch: string
}

export interface ExecResult {
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface PresenceLockEntry {
  conversationId: string
  pid: number
  tmuxPane: string | null
  cwd: string | null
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
  NativeResourceEngine: new (agentDir?: string) => {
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
    gitStatus(target: ResourceTargetInput): Promise<GitStatusDto>
    gitBranches(target: ResourceTargetInput): Promise<GitBranchesDto>
    gitPush(target: ResourceTargetInput): Promise<void>
    gitPull(target: ResourceTargetInput): Promise<void>
    gitDiff(target: ResourceTargetInput, segments: string[], staged: boolean): Promise<GitDiffDto>
    gitStage(target: ResourceTargetInput, segments: string[]): Promise<void>
    gitUnstage(target: ResourceTargetInput, segments: string[]): Promise<void>
    gitCommit(target: ResourceTargetInput, message: string): Promise<void>
    exec(
      target: ResourceTargetInput,
      segments: string[],
      command: string,
      args: string[],
      timeoutMs?: number,
    ): Promise<ExecResult>
    scanPresenceLocks(
      target: ResourceTargetInput,
      segments: string[],
    ): Promise<PresenceLockEntry[]>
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
    watchAgySessions(
      target: ResourceTargetInput,
      onSnapshot: (json: string) => void,
    ): Promise<WatchHandle>
    openPty(
      target: ResourceTargetInput,
      segments: string[],
      options: {
        command: string
        args?: string[]
        cols: number
        rows: number
        env?: { key: string; value: string }[]
      },
      onEvent: (ev: PtyEvent) => void,
    ): Promise<PtyHandle>
    ping(target: ResourceTargetInput): Promise<PingResult>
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

function rethrowNativeError(error: unknown): never {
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

/**
 * 统一的资源引擎 TS 包装：按 Location scheme 分派到本机 syscall 或 SSH 复用通道。
 */
export class ResourceEngine {
  private readonly native: InstanceType<NativeBinding['NativeResourceEngine']>
  private readonly fetchSshArgs?: FetchSshArgs

  constructor(options: ResourceEngineOptions = {}) {
    const binding = loadBinding()
    this.native = new binding.NativeResourceEngine(options.agentDir ?? NATIVE_DIR)
    this.fetchSshArgs = options.fetchSshArgs
  }

  private async toTarget(rawOrUri: string): Promise<{ loc: Location; input: ResourceTargetInput }> {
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

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      rethrowNativeError(error)
    }
  }

  async realize(rawOrUri: string): Promise<Location> {
    const { loc, input } = await this.toTarget(rawOrUri)
    const real = await this.call(() => this.native.realize(input))
    return buildLocation(loc, real)
  }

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

  async gitStatus(rootUri: string): Promise<GitStatusDto> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.gitStatus(input))
  }

  async gitBranches(rootUri: string): Promise<GitBranchesDto> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.gitBranches(input))
  }

  async gitPush(rootUri: string): Promise<{ ok: true }> {
    const { input } = await this.toTarget(rootUri)
    await this.call(() => this.native.gitPush(input))
    return { ok: true }
  }

  async gitPull(rootUri: string): Promise<{ ok: true }> {
    const { input } = await this.toTarget(rootUri)
    await this.call(() => this.native.gitPull(input))
    return { ok: true }
  }

  async gitDiff(rootUri: string, segments: string[], staged = false): Promise<GitDiffDto> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.gitDiff(input, segments, staged))
  }

  async gitStage(rootUri: string, segments: string[]): Promise<{ ok: true }> {
    const { input } = await this.toTarget(rootUri)
    await this.call(() => this.native.gitStage(input, segments))
    return { ok: true }
  }

  async gitUnstage(rootUri: string, segments: string[]): Promise<{ ok: true }> {
    const { input } = await this.toTarget(rootUri)
    await this.call(() => this.native.gitUnstage(input, segments))
    return { ok: true }
  }

  async gitCommit(rootUri: string, message: string): Promise<{ ok: true }> {
    const { input } = await this.toTarget(rootUri)
    await this.call(() => this.native.gitCommit(input, message))
    return { ok: true }
  }

  async exec(
    rootUri: string,
    segments: string[],
    command: string,
    args: string[] = [],
    timeoutMs?: number,
  ): Promise<ExecResult> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.exec(input, segments, command, args, timeoutMs))
  }

  async scanPresenceLocks(
    rootUri: string,
    segments: string[] = ['presence'],
  ): Promise<PresenceLockEntry[]> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.scanPresenceLocks(input, segments))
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

  async watch(
    rootUri: string,
    segments: string[],
    recursive: boolean,
    onEvent: (ev: WatchEvent) => void,
  ): Promise<WatchHandle> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.watch(input, segments, recursive, onEvent))
  }

  async watchAgySessions(
    rootUri: string,
    onSnapshot: (json: string) => void,
  ): Promise<WatchHandle> {
    const { input } = await this.toTarget(rootUri)
    return this.call(() => this.native.watchAgySessions(input, onSnapshot))
  }

  async openPty(
    rootUri: string,
    segments: string[],
    options: PtyOptions,
    onEvent: (ev: PtyEvent) => void,
  ): Promise<PtyHandle> {
    const { input } = await this.toTarget(rootUri)
    const envList = options.env
      ? Object.entries(options.env).map(([key, value]) => ({ key, value }))
      : undefined
    const nativeHandle = await this.call(() =>
      this.native.openPty(
        input,
        segments,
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

  async ping(rootOrDeviceUri: string): Promise<PingResult> {
    const { input } = await this.toTarget(rootOrDeviceUri)
    return this.call(() => this.native.ping(input))
  }

  async shutdown(): Promise<void> {
    await this.call(() => this.native.shutdown())
  }
}
