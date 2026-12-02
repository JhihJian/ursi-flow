/** 注入的一次性命令执行函数；与资源引擎的 `exec` 同形，但本包不依赖引擎。 */
export interface ExecResult { exitCode: number; stdout: string; stderr: string; timedOut: boolean }
export type Exec = (cwdUri: string, command: string, args?: string[], timeoutMs?: number) => Promise<ExecResult>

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

/** `repoUri` 是工作目录位置，`segments` 是其内的路径段。 */
export interface GitClient {
  status(repoUri: string): Promise<GitStatusDto>
  branches(repoUri: string): Promise<GitBranchesDto>
  push(repoUri: string): Promise<{ ok: true }>
  pull(repoUri: string): Promise<{ ok: true }>
  diff(repoUri: string, segments: string[], staged?: boolean): Promise<GitDiffDto>
  stage(repoUri: string, segments: string[]): Promise<{ ok: true }>
  unstage(repoUri: string, segments: string[]): Promise<{ ok: true }>
  commit(repoUri: string, message: string): Promise<{ ok: true }>
}
