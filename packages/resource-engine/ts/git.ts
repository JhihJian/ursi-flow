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

/** 原生层上 Git 方法的形状，主出口的 `NativeBinding` 与它交叉。 */
export interface NativeGitBinding {
  gitStatus(target: ResourceTargetInput): Promise<GitStatusDto>
  gitBranches(target: ResourceTargetInput): Promise<GitBranchesDto>
  gitPush(target: ResourceTargetInput): Promise<void>
  gitPull(target: ResourceTargetInput): Promise<void>
  gitDiff(target: ResourceTargetInput, segments: string[], staged: boolean): Promise<GitDiffDto>
  gitStage(target: ResourceTargetInput, segments: string[]): Promise<void>
  gitUnstage(target: ResourceTargetInput, segments: string[]): Promise<void>
  gitCommit(target: ResourceTargetInput, message: string): Promise<void>
}

export interface GitHost {
  resolveTarget(rawOrUri: string): Promise<{ input: ResourceTargetInput }>
  call<T>(fn: () => Promise<T>): Promise<T>
}

/** 主出口装配 `engine.git` 时调用：把原生方法与引擎的 URI 解析、错误映射接起来。 */
export function createGitExtension(
  host: GitHost,
  native: NativeGitBinding,
): GitExtension {
  const run = <T>(repoUri: string, fn: (input: ResourceTargetInput) => Promise<T>) =>
    host.call(async () => fn((await host.resolveTarget(repoUri)).input))
  return {
    status: (repoUri) => run(repoUri, (input) => native.gitStatus(input)),
    branches: (repoUri) => run(repoUri, (input) => native.gitBranches(input)),
    push: async (repoUri) => {
      await run(repoUri, (input) => native.gitPush(input))
      return { ok: true }
    },
    pull: async (repoUri) => {
      await run(repoUri, (input) => native.gitPull(input))
      return { ok: true }
    },
    diff: (repoUri, segments, staged = false) =>
      run(repoUri, (input) => native.gitDiff(input, segments, staged)),
    stage: async (repoUri, segments) => {
      await run(repoUri, (input) => native.gitStage(input, segments))
      return { ok: true }
    },
    unstage: async (repoUri, segments) => {
      await run(repoUri, (input) => native.gitUnstage(input, segments))
      return { ok: true }
    },
    commit: async (repoUri, message) => {
      await run(repoUri, (input) => native.gitCommit(input, message))
      return { ok: true }
    },
  }
}
