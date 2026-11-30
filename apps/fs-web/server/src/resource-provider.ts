import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse, type Location } from '@ursi/location'
import { ResourceEngine, ResourceEngineError, type FetchSshArgs, type PingResult } from '@ursi/resource-engine'
import type {
  EntryDto,
  ExecOutput,
  GitBranchesDto,
  GitDiffDto,
  GitStatusDto,
  WorkspaceConfig,
} from './types.ts'

/**
 * 统一资源抽象接口：fs-web 服务端只持有目录清单、设备注册表与 HTTP 契约，
 * 底层本机与 SSH 远程资源（FS / Git / Exec）全部委托给独立的 Rust 资源引擎 `@ursi/resource-engine`。
 */
export interface WorkspaceProvider {
  realize(target: string): Promise<Location>
  browse(target: string): Promise<{ location: Location; parent: Location | null; entries: { name: string }[] }>
  createDir(target: string, name: string): Promise<Location>
  list(workspace: WorkspaceConfig, segments: string[]): Promise<EntryDto[]>
  read(
    workspace: WorkspaceConfig,
    segments: string[],
  ): Promise<{ content: string; mtime: number; size: number }>
  download(
    workspace: WorkspaceConfig,
    segments: string[],
  ): Promise<{ filename: string; mime: string; data: Buffer }>
  write(
    workspace: WorkspaceConfig,
    segments: string[],
    content: string,
    options: { expectMtime?: number; overwrite?: boolean },
  ): Promise<{ mtime: number }>
  stat(workspace: WorkspaceConfig, segments: string[]): Promise<EntryDto>
  mkdir(workspace: WorkspaceConfig, segments: string[]): Promise<EntryDto>
  rename(workspace: WorkspaceConfig, segments: string[], newName: string): Promise<EntryDto>
  delete(workspace: WorkspaceConfig, segments: string[]): Promise<void>
  gitStatus?(workspace: WorkspaceConfig): Promise<GitStatusDto>
  gitBranches?(workspace: WorkspaceConfig): Promise<GitBranchesDto>
  gitPush?(workspace: WorkspaceConfig): Promise<{ ok: true }>
  gitPull?(workspace: WorkspaceConfig): Promise<{ ok: true }>
  gitDiff?(workspace: WorkspaceConfig, segments: string[], staged?: boolean): Promise<GitDiffDto>
  gitStage?(workspace: WorkspaceConfig, segments: string[]): Promise<{ ok: true }>
  gitUnstage?(workspace: WorkspaceConfig, segments: string[]): Promise<{ ok: true }>
  gitCommit?(workspace: WorkspaceConfig, message: string): Promise<{ ok: true }>
  exec?(
    workspace: WorkspaceConfig,
    segments: string[],
    command: string,
    args?: string[],
    timeoutMs?: number,
  ): Promise<ExecOutput>
  pingDevice?(device: string): Promise<PingResult>
  shutdown?(): Promise<void>
}

/** provider 层错误：code 进 ApiError，层上不碰 HTTP。 */
export class ProviderError extends Error {
  code: string
  status: number
  constructor(code: string, status: number, message: string) {
    super(message)
    this.code = code
    this.status = status
  }
}

function mapEngineError(error: unknown): never {
  if (error instanceof ResourceEngineError) {
    throw new ProviderError(error.code, error.status, error.message)
  }
  throw error
}

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    mapEngineError(error)
  }
}

export interface ResourceProviderOptions {
  fetchSshArgs?: FetchSshArgs
  agentDir?: string
}

/**
 * 构建基于 `@ursi/resource-engine` 的统一资源 provider，同时服务本机（file）与远程（ssh）目录。
 */
export function createResourceProvider(options: ResourceProviderOptions = {}): WorkspaceProvider {
  const engine = new ResourceEngine({
    agentDir: options.agentDir,
    fetchSshArgs: options.fetchSshArgs,
  })

  return {
    realize: (target) => wrap(() => engine.realize(target)),
    browse: (target) => wrap(() => engine.browse(target)),
    createDir: (target, name) => wrap(() => engine.createDir(target, name)),
    list: (workspace, segments) => wrap(() => engine.list(workspace.root, segments)),
    read: (workspace, segments) => wrap(() => engine.read(workspace.root, segments)),
    download: (workspace, segments) => wrap(() => engine.download(workspace.root, segments)),
    write: (workspace, segments, content, opts) => wrap(() => engine.write(workspace.root, segments, content, opts)),
    stat: (workspace, segments) => wrap(() => engine.stat(workspace.root, segments)),
    mkdir: (workspace, segments) => wrap(() => engine.mkdir(workspace.root, segments)),
    rename: (workspace, segments, newName) => wrap(() => engine.rename(workspace.root, segments, newName)),
    delete: (workspace, segments) => wrap(() => engine.delete(workspace.root, segments)),
    gitStatus: (workspace) => wrap(() => engine.gitStatus(workspace.root)),
    gitBranches: (workspace) => wrap(() => engine.gitBranches(workspace.root)),
    gitPush: (workspace) => wrap(() => engine.gitPush(workspace.root)),
    gitPull: (workspace) => wrap(() => engine.gitPull(workspace.root)),
    gitDiff: (workspace, segments, staged) => wrap(() => engine.gitDiff(workspace.root, segments, staged)),
    gitStage: (workspace, segments) => wrap(() => engine.gitStage(workspace.root, segments)),
    gitUnstage: (workspace, segments) => wrap(() => engine.gitUnstage(workspace.root, segments)),
    gitCommit: (workspace, message) => wrap(() => engine.gitCommit(workspace.root, message)),
    exec: (workspace, segments, command, args, timeoutMs) =>
      wrap(() => engine.exec(workspace.root, segments, command, args, timeoutMs)),
    pingDevice: (device) => wrap(() => engine.ping(`ssh://${device}/`)),
    shutdown: () => engine.shutdown(),
  }
}

/**
 * 单条 workspace 记录校验与规范化；配置文件与运行时状态文件共用。
 * root 必须是位置 URI；provider 必须与 root 的 scheme 一致。
 */
export function parseWorkspaceSeed(item: unknown, source: string): WorkspaceConfig {
  const record = item as Record<string, unknown> | null
  if (typeof record?.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(record.id)) {
    throw new Error(`workspace id 非法：${JSON.stringify(record?.id)}（小写字母、数字、短横线）：${source}`)
  }
  let root: Location
  try {
    root = parse(typeof record.root === 'string' ? record.root : '', { home: os.homedir() })
  } catch (error) {
    throw new Error(
      `workspace ${record.id} 的 root 不是合法位置：${String(record.root)}（${error instanceof Error ? error.message : String(error)}）：${source}`,
    )
  }
  if (record.provider !== undefined && record.provider !== root.scheme) {
    throw new Error(
      `workspace ${record.id} 的 provider 与 root 不一致：${String(record.provider)} vs ${root.uri}：${source}`,
    )
  }
  return {
    id: record.id,
    label: typeof record.label === 'string' && record.label ? record.label : record.id,
    description: typeof record.description === 'string' && record.description ? record.description : undefined,
    provider: root.scheme,
    root: root.uri,
  }
}

/** 配置加载：内置默认清单 + FS_WEB_CONFIG JSON 覆盖。 */
export function loadWorkspaceConfig(env: NodeJS.ProcessEnv): WorkspaceConfig[] {
  const file = env.FS_WEB_CONFIG
  if (!file) {
    return [
      {
        id: 'default',
        label: path.basename(process.cwd()) || process.cwd(),
        provider: 'file',
        root: parse(process.cwd()).uri,
      },
    ]
  }
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(raw)) throw new Error(`${file} 应为 workspace 数组`)
  const seen = new Set<string>()
  return raw.map((item) => {
    const config = parseWorkspaceSeed(item, file)
    if (seen.has(config.id)) throw new Error(`workspace id 重复：${config.id}`)
    seen.add(config.id)
    return config
  })
}
