import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { arch, platform } from 'node:process'
import { fileURLToPath } from 'node:url'
import { build, parentOf, parse, type Location } from '@ursi/location'
import { createGitExtension, type GitExtension } from './git.ts'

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
 * - **进程**（`exec` `openPty` `spawn`）：参数是「工作目录」，只要求是已存在的目录。进程的 cwd 是一个位置，
 *   不是「某根下的文件」，所以没有越界校验。`~` 在哪台机器上解析由位置决定。
 * - **观测**（`watch` `watchDirFiles` `sqliteQuery`）：与文件同约束，读的是某个根下的文件。
 *
 * Git 不在这里，见 `@ursi/resource-engine/git`。
 */

export interface ResourceTargetInput { kind: 'local' | 'ssh'; root: string; device?: string; sshArgs?: string[] }
export interface EntryDto { name: string; type: 'dir' | 'file'; size: number; mtime: number }
export interface BrowseResult { location: Location; parent: Location | null; entries: { name: string }[] }
export interface ReadResult { content: string; mtime: number; size: number }
export interface DownloadResult { filename: string; mime: string; data: Buffer }
export interface WriteOptions { expectMtime?: number; overwrite?: boolean }
export interface WriteResult { mtime: number }
export interface ExecResult { exitCode: number; stdout: string; stderr: string; timedOut: boolean }
export interface FileContentDelta { upserts: Array<{ name: string; content: string }>; removes: string[] }
export interface PingResult { rttMs: number; version: string; os: string; arch: string; git: boolean }
export type SqlParam = null | number | string | Uint8Array
export interface SqliteQueryResult { columns: string[]; rows: (null | number | string | number[])[][] }
export interface WatchEvent { kind: 'create' | 'modify' | 'remove' | 'other' | 'error'; paths: string[]; error?: string }
export interface WatchHandle { close(): void }
export interface PtyOptions { command: string; args?: string[]; cols: number; rows: number; env?: Record<string, string> }
export interface PtyEvent { kind: 'data' | 'exit' | 'error'; data?: Buffer; exitCode?: number; error?: string }
export interface PtyHandle { write(data: Buffer | string): void; resize(cols: number, rows: number): void; close(): void }
export interface SpawnOptions { command: string; args?: string[]; env?: Record<string, string>; timeoutMs?: number }
export interface SpawnEvent { kind: 'stdout' | 'stderr' | 'exit' | 'error'; data?: Buffer; exitCode?: number; timedOut?: boolean; error?: string }
export interface SpawnHandle { writeStdin(data: Buffer | string): void; closeStdin(): void; kill(signal?: 'SIGTERM' | 'SIGKILL'): void; close(): void }

export class ResourceEngineError extends Error {
  code: string
  status: number
  constructor(code: string, status: number, message: string) {
    super(message)
    this.code = code
    this.status = status
  }
}

/** 原生层统一的流事件，流式能力共用。TS 层按 `kind` 还原成各自原来的形状。 */
interface NativeStreamEvent {
  kind: string
  paths: string[]
  error?: string
  upserts: Array<{ name: string; content: string }>
  removes: string[]
  data?: Buffer
  exitCode?: number | null
  timedOut?: boolean | null
}

interface NativeStreamHandle {
  close(): void
  write?(data: Buffer): void
  resize?(cols: number, rows: number): void
  writeStdin?(data: Buffer): void
  closeStdin?(): void
  kill?(signal?: string): void
}

/** 原生层每个一次性能力的形状：`op` 对应 `protocol::Request` 的变体，`args` 是其余字段。 */
type Op = string
interface NativeBinding {
  NativeResourceEngine: new (agentDir?: string) => {
    /** 本机同步入口：不建 Promise、不进线程池。远程位置必须走 `call`。 */
    callSync(target: ResourceTargetInput, op: Op, argsJson: string): string
    call(target: ResourceTargetInput, op: Op, argsJson: string): Promise<string>
    /** 本机读文件：内容走 Buffer 直传，不经 JSON。 */
    readSync(target: ResourceTargetInput, segments: string[]): { content: Buffer; mtime: number; size: number }
    download(target: ResourceTargetInput, segments: string[]): Promise<DownloadResult>
    write(target: ResourceTargetInput, segments: string[], content: Buffer, options?: WriteOptions): Promise<string>
    watch(target: ResourceTargetInput, segments: string[], recursive: boolean, onEvent: (ev: NativeStreamEvent) => void): Promise<NativeStreamHandle>
    watchDirFiles(target: ResourceTargetInput, segments: string[], suffix: string, onDelta: (ev: NativeStreamEvent) => void): Promise<NativeStreamHandle>
    openPty(
      target: ResourceTargetInput,
      options: { command: string; args?: string[]; cols: number; rows: number; env?: { key: string; value: string }[] },
      onEvent: (ev: NativeStreamEvent) => void,
    ): Promise<NativeStreamHandle>
    spawn(
      target: ResourceTargetInput,
      options: { command: string; args?: string[]; env?: { key: string; value: string }[]; timeoutMs?: number },
      onEvent: (ev: NativeStreamEvent) => void,
    ): Promise<NativeStreamHandle>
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
const ZH = 'zh-Hans-CN'
/** 需要起子进程或做重活的能力，本机也走异步入口：既保留并发并行度，也不占 JS 主线程。 */
const ASYNC_OPS = new Set(['exec', 'download', 'list', 'gitStatus', 'gitBranches', 'gitPush', 'gitPull', 'gitDiff', 'gitStage', 'gitUnstage', 'gitCommit'])

let cachedBinding: NativeBinding | null = null
function loadBinding(): NativeBinding {
  if (cachedBinding) return cachedBinding
  const require = createRequire(import.meta.url)
  cachedBinding = require(path.join(NATIVE_DIR, `ursi-resource.${platformTag()}.node`)) as NativeBinding
  return cachedBinding
}

/** 把原生层的 `URSI_RES_ERR:<code>:<status>:<message>` 还原成 `ResourceEngineError`。 */
export function rethrowNativeError(error: unknown): never {
  if (error instanceof Error) {
    const prefix = 'URSI_RES_ERR:'
    if (error.message.startsWith(prefix)) {
      const rest = error.message.slice(prefix.length)
      const first = rest.indexOf(':')
      const second = first >= 0 ? rest.indexOf(':', first + 1) : -1
      if (first > 0 && second > first) {
        throw new ResourceEngineError(rest.slice(0, first), Number(rest.slice(first + 1, second)) || 500, rest.slice(second + 1))
      }
    }
  }
  throw error
}

/** `rethrowNativeError` 的返回版本，给不方便 throw 的回调用。 */
function toNativeError(error: unknown): unknown {
  try {
    rethrowNativeError(error)
  } catch (e) {
    return e
  }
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
    this.git = createGitExtension(this)
  }

  /** 把位置 URI 解析成引擎目标。本机不需要查任何东西，直接返回；远程要查设备参数。 */
  private resolveTarget(loc: Location): Promise<ResourceTargetInput> {
    if (loc.scheme === 'file') return Promise.resolve({ kind: 'local', root: loc.path })
    if (!loc.device) throw new ResourceEngineError('bad_request', 400, `ssh 位置缺少设备名：${loc.uri}`)
    if (!this.fetchSshArgs) throw new ResourceEngineError('device_not_found', 404, `未配置设备参数解析：${loc.device}`)
    const device = loc.device
    return this.fetchSshArgs(device).then(
      (sshArgs): ResourceTargetInput => ({ kind: 'ssh', device, sshArgs, root: loc.path }),
    )
  }

  async resolveTargetInfo(rawOrUri: string): Promise<ResolvedTarget> {
    const loc = parse(rawOrUri, { home: os.homedir() })
    return { loc, input: await this.resolveTarget(loc) }
  }

  async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      rethrowNativeError(error)
    }
  }

  /**
   * 调一个原生能力，结果按 JSON 解析。所有一次性能力（含 Git）都从这里走。
   * 本机位置走同步入口：文件操作本身只有几十微秒，异步调度的固定开销比操作还大。
   */
  op<T>(uri: string, op: Op, args: Record<string, unknown> = {}): Promise<T> {
    const loc = parse(uri, { home: os.homedir() })
    if (loc.scheme === 'file') return this.opAt<T>({ kind: 'local', root: loc.path }, op, args)
    return this.resolveTarget(loc).then((input) => this.opAt<T>(input, op, args))
  }

  private opAt<T>(input: ResourceTargetInput, op: Op, args: Record<string, unknown>): Promise<T> {
    const argsJson = JSON.stringify(args)
    if (input.kind === 'local' && !ASYNC_OPS.has(op)) {
      try {
        return Promise.resolve(JSON.parse(this.native.callSync(input, op, argsJson)) as T)
      } catch (error) {
        return Promise.reject(toNativeError(error))
      }
    }
    return this.call(async () => JSON.parse(await this.native.call(input, op, argsJson)) as T)
  }

  // ───────────── 位置 ─────────────

  /** 规范化一个位置：解析 `~`、realpath、确认是目录，返回规范 URI。 */
  async realize(rawOrUri: string): Promise<Location> {
    const loc = parse(rawOrUri, { home: os.homedir() })
    return buildLocation(loc, await this.op<string>(rawOrUri, 'realize'))
  }

  /**
   * 探测一台设备：握手往返时延与对端 `ursi-agent` 的能力清单。
   * 收设备名而不是位置 URI，探测的对象是「这台机器能不能连上」，与它上的哪个目录无关。
   */
  async ping(device: string): Promise<PingResult> {
    if (!this.fetchSshArgs) throw new ResourceEngineError('device_not_found', 404, `未配置设备参数解析：${device}`)
    const sshArgs = await this.fetchSshArgs(device)
    return this.call(() => this.native.ping(device, sshArgs))
  }

  // ───────────── 文件 ─────────────

  async browse(rawOrUri: string): Promise<BrowseResult> {
    const loc = parse(rawOrUri, { home: os.homedir() })
    const res = await this.op<{ realPath: string; parentPath?: string; entries: string[] }>(rawOrUri, 'browse')
    const location = buildLocation(loc, res.realPath)
    return {
      location,
      parent: parentOf(location),
      entries: res.entries.sort((a, b) => a.localeCompare(b, ZH)).map((name) => ({ name })),
    }
  }

  /** 原生能力返回一条规范路径，这里把它拼回位置。 */
  private async loc(rawOrUri: string, op: Op, args: Record<string, unknown>): Promise<Location> {
    const loc = parse(rawOrUri, { home: os.homedir() })
    return buildLocation(loc, await this.op<string>(rawOrUri, op, args))
  }

  createDir(rawOrUri: string, name: string): Promise<Location> {
    return this.loc(rawOrUri, 'createDir', { name })
  }

  async list(rootUri: string, segments: string[]): Promise<EntryDto[]> {
    const entries = await this.op<EntryDto[]>(rootUri, 'list', { segments })
    return entries.sort((a, b) => (a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name, ZH)))
  }

  async read(rootUri: string, segments: string[]): Promise<ReadResult> {
    const loc = parse(rootUri, { home: os.homedir() })
    if (loc.scheme === 'file') {
      try {
        const r = this.native.readSync({ kind: 'local', root: loc.path }, segments)
        return { content: r.content.toString('utf8'), mtime: r.mtime, size: r.size }
      } catch (error) {
        rethrowNativeError(error)
      }
    }
    return this.op(rootUri, 'read', { segments })
  }

  async download(rootUri: string, segments: string[]): Promise<DownloadResult> {
    const { input } = await this.resolveTargetInfo(rootUri)
    return this.call(() => this.native.download(input, segments))
  }

  async write(rootUri: string, segments: string[], content: string, options: WriteOptions = {}): Promise<WriteResult> {
    const { input } = await this.resolveTargetInfo(rootUri)
    return this.call(async () => JSON.parse(await this.native.write(input, segments, Buffer.from(content, 'utf8'), options)) as WriteResult)
  }

  stat(rootUri: string, segments: string[]): Promise<EntryDto> {
    return this.op(rootUri, 'stat', { segments })
  }

  mkdir(rootUri: string, segments: string[]): Promise<EntryDto> {
    return this.op(rootUri, 'mkdir', { segments })
  }

  rename(rootUri: string, segments: string[], newName: string): Promise<EntryDto> {
    return this.op(rootUri, 'rename', { segments, newName })
  }

  async delete(rootUri: string, segments: string[]): Promise<void> {
    await this.op(rootUri, 'delete', { segments })
  }

  // ───────────── 进程 ─────────────

  /**
   * 在 `cwdUri` 里执行一条命令，等它结束。
   * `cwdUri` 必须是已存在的目录；`~` 按位置所在的机器展开。
   * 命令不加登录 shell 包装，环境由调用方在 `command` 与 `args` 里自己决定。
   */
  exec(cwdUri: string, command: string, args: string[] = [], timeoutMs?: number): Promise<ExecResult> {
    return this.op(cwdUri, 'exec', { command, args, timeoutMs })
  }

  /**
   * 在 `cwdUri` 里起一个交互式终端。
   * 与 `exec` 同约束：cwd 是已存在的目录，不做越界校验。
   */
  async openPty(cwdUri: string, options: PtyOptions, onEvent: (ev: PtyEvent) => void): Promise<PtyHandle> {
    const { input } = await this.resolveTargetInfo(cwdUri)
    const env = options.env ? Object.entries(options.env).map(([key, value]) => ({ key, value })) : undefined
    const handle = await this.call(() =>
      this.native.openPty(input, { command: options.command, args: options.args, cols: options.cols, rows: options.rows, env }, (ev) => {
        if (ev.kind === 'data') onEvent({ kind: 'data', data: ev.data })
        else if (ev.kind === 'exit') onEvent({ kind: 'exit', exitCode: ev.exitCode ?? undefined })
        else if (ev.kind === 'error') onEvent({ kind: 'error', error: ev.error })
      }),
    )
    return {
      write: (data) => handle.write!(typeof data === 'string' ? Buffer.from(data, 'utf8') : data),
      resize: (cols, rows) => handle.resize!(cols, rows),
      close: () => handle.close(),
    }
  }

  /**
   * 在 `cwdUri` 里以非 PTY 管道模式流式执行一条命令。
   * 与 `exec` / `openPty` 同约束：cwd 是已存在的目录，不做越界校验；不加登录 shell 包装。
   */
  async spawn(cwdUri: string, options: SpawnOptions, onEvent: (ev: SpawnEvent) => void): Promise<SpawnHandle> {
    const { input } = await this.resolveTargetInfo(cwdUri)
    const env = options.env ? Object.entries(options.env).map(([key, value]) => ({ key, value })) : undefined
    const handle = await this.call(() =>
      this.native.spawn(input, { command: options.command, args: options.args, env, timeoutMs: options.timeoutMs }, (ev) => {
        if (ev.kind === 'stdout' || ev.kind === 'stderr') onEvent({ kind: ev.kind, data: ev.data })
        else if (ev.kind === 'exit') onEvent({ kind: 'exit', exitCode: ev.exitCode ?? undefined, timedOut: ev.timedOut ?? false })
        else if (ev.kind === 'error') onEvent({ kind: 'error', error: ev.error })
      }),
    )
    return {
      writeStdin: (data) => handle.writeStdin!(typeof data === 'string' ? Buffer.from(data, 'utf8') : data),
      closeStdin: () => handle.closeStdin!(),
      kill: (signal) => handle.kill!(signal),
      close: () => handle.close(),
    }
  }

  // ───────────── 观测 ─────────────

  async watch(rootUri: string, segments: string[], recursive: boolean, onEvent: (ev: WatchEvent) => void): Promise<WatchHandle> {
    const { input } = await this.resolveTargetInfo(rootUri)
    const handle = await this.call(() =>
      this.native.watch(input, segments, recursive, (ev) => {
        if (ev.kind !== 'fileChange') onEvent({ kind: ev.kind as WatchEvent['kind'], paths: ev.paths, error: ev.error })
      }),
    )
    return { close: () => handle.close() }
  }

  async watchDirFiles(rootUri: string, segments: string[], suffix: string, onDelta: (delta: FileContentDelta) => void): Promise<WatchHandle> {
    const { input } = await this.resolveTargetInfo(rootUri)
    const handle = await this.call(() =>
      this.native.watchDirFiles(input, segments, suffix, (ev) => {
        if (ev.kind === 'fileChange') onDelta({ upserts: ev.upserts, removes: ev.removes })
      }),
    )
    return { close: () => handle.close() }
  }

  async sqliteQuery(rootUri: string, segments: string[], sql: string, params: SqlParam[] = []): Promise<SqliteQueryResult> {
    const encoded = params.map((p) => {
      if (p === null) return 'Null'
      if (typeof p === 'number') return Number.isInteger(p) ? { Int: p } : { Float: p }
      if (typeof p === 'string') return { Text: p }
      return { Blob: Array.from(p) }
    })
    type Cell = { Int?: number; Float?: number; Text?: string; Blob?: number[] } | 'Null' | null
    const raw = await this.op<{ columns: string[]; rows: Cell[][] }>(rootUri, 'sqliteQuery', { segments, sql, params: encoded })
    return {
      columns: raw.columns,
      rows: raw.rows.map((row) =>
        row.map((cell) => {
          if (cell === 'Null' || cell === null) return null
          return cell.Int ?? cell.Float ?? cell.Text ?? (cell.Blob as number[] | undefined) ?? null
        }),
      ),
    }
  }

  async shutdown(): Promise<void> {
    await this.call(() => this.native.shutdown())
  }
}
