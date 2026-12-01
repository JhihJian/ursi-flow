import type { ResourceTargetInput } from './index.ts'

/**
 * `@ursi/resource-engine/git`：引擎的 Git 能力。
 *
 * 单独一个子出口是为了让「谁依赖 Git」在 import 图里可见：仓库里只有 fs-web 用它，
 * pi-web、agy-web、tmux-web 只 import 主出口。方法挂在 `engine.git` 上，实现由主出口装配，
 * 这里只定义形状与 DTO。
 *
 * 约束与文件操作相同：`repoUri` 是仓库根，`segments` 是根内路径，每次先 realpath 再校验不越出根。
 * 远程仓库只读（`status` `branches` `diff`），写操作（`push` `pull` `stage` `unstage` `commit`）
 * 由引擎在远程返回 `git_unavailable`。
 */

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

/** Git 能力的对外形状。通过 `engine.git` 访问。 */
export interface GitExtension {
  status(repoUri: string): Promise<GitStatusDto>
  branches(repoUri: string): Promise<GitBranchesDto>
  push(repoUri: string): Promise<{ ok: true }>
  pull(repoUri: string): Promise<{ ok: true }>
  diff(repoUri: string, segments: string[], staged?: boolean): Promise<GitDiffDto>
  stage(repoUri: string, segments: string[]): Promise<{ ok: true }>
  unstage(repoUri: string, segments: string[]): Promise<{ ok: true }>
  commit(repoUri: string, message: string): Promise<{ ok: true }>
}

/** 主出口的通用调用：按 `op` 名调原生能力，结果按 JSON 解析。 */
export interface GitHost {
  op<T>(uri: string, op: string, args?: Record<string, unknown>): Promise<T>
}

/** 主出口装配 `engine.git` 时调用：每个方法一行，映射到 `protocol::Request` 的同名变体。 */
export function createGitExtension(host: GitHost): GitExtension {
  const run = (repoUri: string, op: string, args?: Record<string, unknown>) =>
    host.op<null>(repoUri, op, args).then(() => ({ ok: true as const }))
  return {
    status: (repoUri) => host.op(repoUri, 'gitStatus'),
    branches: (repoUri) => host.op(repoUri, 'gitBranches'),
    push: (repoUri) => run(repoUri, 'gitPush'),
    pull: (repoUri) => run(repoUri, 'gitPull'),
    diff: (repoUri, segments, staged = false) => host.op(repoUri, 'gitDiff', { segments, staged }),
    stage: (repoUri, segments) => run(repoUri, 'gitStage', { segments }),
    unstage: (repoUri, segments) => run(repoUri, 'gitUnstage', { segments }),
    commit: (repoUri, message) => run(repoUri, 'gitCommit', { message }),
  }
}
