/**
 * fs-web 服务端契约：HTTP 层与 provider 层共用。
 * 前端用 `import type` 复制这些类型，不引服务端代码。
 */

import type { Location } from '@ursi/location'
import type { ExecResult } from '@ursi/resource-engine'
import type { GitBranchesDto, GitBranchNodeDto, GitChangeDto, GitCommitDto, GitDiffDto, GitDiffScope, GitLogDto, GitStatusDto } from '@ursi/git'

// Git 的 DTO 以 `@ursi/git` 为唯一事实源，命令执行的 DTO 以资源引擎为唯一事实源：前端 `import type` 这里。
export type {
  GitBranchesDto,
  GitBranchNodeDto,
  GitChangeDto,
  GitCommitDto,
  GitDiffDto,
  GitDiffScope,
  GitLogDto,
  GitStatusDto,
}
/** fs-web 对外契约里命令执行的结果，与引擎的 `ExecResult` 同形。 */
export type ExecOutput = ExecResult

export interface WorkspaceConfig {
  /** 清单内唯一；静态配置用 slug，运行时添加用 root 位置键（见 `@ursi/location/keys`）。 */
  id: string
  /** 展示名，缺省同 id。 */
  label?: string
  /** 一句话说明（这是什么目录），可选。 */
  description?: string
  /** 与 root 的 scheme 一一对应：file 走本机 provider，ssh 走远程 provider。 */
  provider: Location['scheme']
  /** 工作目录的身份：位置 URI（`file:///abs` 或 `ssh://<设备>/abs`）。 */
  root: string
}

export interface WorkspaceCapabilities {
  git: boolean
  exec: boolean
}

export interface WorkspaceInfo {
  id: string
  label: string
  /** 一句话说明；无说明时不返回。 */
  description?: string
  provider: Location['scheme']
  /** 位置 URI（运行时添加的条目为 realpath 后的规范 URI）。 */
  root: string
  /** root 不存在或不可读时为 false，该 workspace 只读出错信息。 */
  ready: boolean
  error?: string
  /** 当前 workspace 支持的扩展能力（由后端下发，前后端不再按 scheme 硬编码猜测）。 */
  capabilities?: WorkspaceCapabilities
  /** 仅驻留内存的临时跟随目录（不落盘），固定后转为普通目录。 */
  ephemeral?: boolean
}

export interface EntryDto {
  name: string
  type: 'dir' | 'file'
  /** 字节；目录无意义，填 0。 */
  size: number
  /** 毫秒时间戳。 */
  mtime: number
}

/** 任意目录浏览：给选目录组件用，只列子目录，不碰文件。 */
export interface DirListingDto {
  /** 规范位置 URI（本机为 realpath 后的 `file://`，远程为 `ssh://<设备>` + 真实路径），组件以它为锚。 */
  location: string
  /** 上一级目录；设备根目录为 null。 */
  parent: string | null
  /** 子目录名，按名称排序。 */
  entries: { name: string }[]
}

/** 服务端错误：code 供前端分支，message 直接展示。 */
export interface ApiError {
  code:
    | 'workspace_not_found'
    | 'workspace_not_ready'
    | 'bad_request'
    | 'not_found'
    | 'not_dir'
    | 'path_outside_root'
    | 'forbidden_origin'
    | 'exists'
    | 'conflict'
    | 'too_large'
    | 'binary'
    | 'git_unavailable'
    | 'ssh_unavailable'
    | 'device_not_found'
    | 'io'
  message: string
}
