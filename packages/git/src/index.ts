import { GitError } from './error.ts'
import {
  buildBranchTree,
  mapChanges,
  mapIgnored,
  numstatTotals,
  parseBranchLine,
  parseChanges,
  parseIgnored,
  parseLastCommitDiff,
  parseLog,
  parseRefs,
  splitStatus,
} from './parse.ts'
import type { Exec, GitBranchesDto, GitClient, GitDiffDto, GitDiffScope, GitLogDto, GitStatusDto } from './types.ts'

export { GitError } from './error.ts'
export type * from './types.ts'

const READ_TIMEOUT_MS = 5_000
const WRITE_TIMEOUT_MS = 5_000
const SYNC_TIMEOUT_MS = 60_000

/**
 * 固定环境：`LC_ALL=C` 让输出可解析，`GIT_TERMINAL_PROMPT=0` 与 `ssh -o BatchMode=yes` 防止等待交互。
 * 引擎的 exec 不加环境包装，所以由这里经 sh 设置；用户自己设了 `GIT_SSH_COMMAND` 则不覆盖。
 */
const WRAPPER =
  'export LC_ALL=C GIT_TERMINAL_PROMPT=0; : "${GIT_SSH_COMMAND:=ssh -o BatchMode=yes}"; export GIT_SSH_COMMAND; exec git -c core.quotepath=false "$@"'

interface RunOptions { timeoutMs?: number; noLocks?: boolean; literalPaths?: boolean }

/** 路径段校验：非空、不是 `.`/`..`、不含分隔符、NUL、控制字符，且不超 255 字符。 */
export function assertValidSegments(segments: string[]): void {
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || /[/\\]/.test(seg)) {
      throw new GitError('bad_request', 400, `非法名称：${JSON.stringify(seg)}`)
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f]/.test(seg)) throw new GitError('bad_request', 400, `名称包含控制字符：${JSON.stringify(seg)}`)
    if ([...seg].length > 255) throw new GitError('bad_request', 400, '名称超过 255 字符')
  }
}

export function createGitClient(exec: Exec): GitClient {
  /** 跑一条 git 命令，失败时统一是 `git_unavailable`，消息取 stderr 第一行。 */
  async function git(cwd: string, args: string[], opts: RunOptions = {}): Promise<string> {
    const full = [
      ...(opts.noLocks ? ['--no-optional-locks'] : []),
      ...(opts.literalPaths ? ['--literal-pathspecs'] : []),
      ...args,
    ]
    const res = await exec(cwd, 'sh', ['-c', WRAPPER, 'git', ...full], opts.timeoutMs ?? READ_TIMEOUT_MS)
    if (res.timedOut) throw new GitError('git_unavailable', 503, 'git 执行超时')
    if (res.exitCode === 127) throw new GitError('git_unavailable', 503, 'git 命令不存在')
    if (res.exitCode !== 0) {
      const line = res.stderr.split('\n').find((l) => l.trim())
      throw new GitError('git_unavailable', 503, line ?? 'git 执行失败')
    }
    return res.stdout
  }

  const notRepo = (e: unknown): boolean => {
    if (!(e instanceof GitError)) return false
    const m = e.message.toLowerCase()
    return m.includes('not a git repository') || m.includes('fatal')
  }

  /** 当前分支与上游信息。detached 或无上游时抛 `git_unavailable`。 */
  async function assertSyncable(cwd: string): Promise<void> {
    const out = await git(cwd, ['status', '--porcelain=v1', '-z', '--branch'], { noLocks: true })
    const { branch, upstream } = parseBranchLine(splitStatus(out).branchLine ?? '')
    if (!branch) throw new GitError('git_unavailable', 503, 'detached HEAD 无法同步')
    if (!upstream) throw new GitError('git_unavailable', 503, '当前分支没有上游，无法同步')
  }

  /** 工作目录内一段路径的 pathspec（git 在工作目录下跑，所以就是段拼接）。 */
  function pathspec(segments: string[], empty: string): string {
    assertValidSegments(segments)
    return segments.length ? segments.join('/') : empty
  }

  const ok = { ok: true } as const

  return {
    async status(repoUri): Promise<GitStatusDto> {
      // 四条命令互不依赖，一起发：status 与 rev-parse 判定是否仓库，numstat 与 log 只是补充信息
      const [status, top, numstat, log] = await Promise.allSettled([
        git(repoUri, ['status', '--porcelain=v1', '-z', '--branch', '--ignored'], { noLocks: true }),
        git(repoUri, ['rev-parse', '--show-toplevel', '--show-prefix'], { noLocks: true }),
        git(repoUri, ['diff', 'HEAD', '--numstat', '--', '.'], { noLocks: true }),
        git(repoUri, ['log', '-1', '--format=%s'], { noLocks: true }),
      ])
      if (status.status === 'rejected' || top.status === 'rejected') {
        const err = status.status === 'rejected' ? status.reason : (top as PromiseRejectedResult).reason
        if (notRepo(err)) return { isRepo: false, root: null, branch: null, ahead: 0, behind: 0, changes: [], ignored: [], additions: 0, deletions: 0 }
        throw err
      }
      const [toplevel = '', prefix = ''] = top.value.split('\n')
      const { branchLine, fields } = splitStatus(status.value)
      const line = parseBranchLine(branchLine ?? '')
      const totals = numstatTotals(numstat.status === 'fulfilled' ? numstat.value : '')
      const title = log.status === 'fulfilled' ? log.value.trim() : ''
      return {
        isRepo: true,
        root: toplevel.trim(),
        branch: line.branch,
        ...(line.upstream ? { upstream: line.upstream } : {}),
        ahead: line.ahead,
        behind: line.behind,
        ...(title ? { latestCommitTitle: title } : {}),
        changes: mapChanges(prefix, parseChanges(fields)),
        ignored: mapIgnored(prefix, parseIgnored(fields)),
        ...totals,
      }
    },

    async branches(repoUri): Promise<GitBranchesDto> {
      const fmt = '--format=%(refname)|%(objectname:short)|%(upstream:short)|%(HEAD)'
      const [status, refs] = await Promise.allSettled([
        git(repoUri, ['status', '--porcelain=v1', '-z', '--branch'], { noLocks: true }),
        git(repoUri, ['for-each-ref', fmt, 'refs/heads', 'refs/remotes'], { noLocks: true }),
      ])
      if (status.status === 'rejected' || refs.status === 'rejected') {
        const err = status.status === 'rejected' ? status.reason : (refs as PromiseRejectedResult).reason
        if (notRepo(err)) return { isRepo: false, branch: null, locals: [], remotes: [] }
        throw err
      }
      const { locals, remotes } = parseRefs(refs.value)
      return {
        isRepo: true,
        branch: parseBranchLine(splitStatus(status.value).branchLine ?? '').branch,
        locals: buildBranchTree(locals),
        remotes: buildBranchTree(remotes),
      }
    },

    async push(repoUri) {
      await assertSyncable(repoUri)
      await git(repoUri, ['push'], { timeoutMs: SYNC_TIMEOUT_MS })
      return ok
    },

    async pull(repoUri) {
      await assertSyncable(repoUri)
      await git(repoUri, ['pull', '--ff-only'], { timeoutMs: SYNC_TIMEOUT_MS })
      return ok
    },

    async diff(repoUri, segments, scope: GitDiffScope = 'unstaged'): Promise<GitDiffDto> {
      const spec = pathspec(segments, '')
      if (scope === 'last-commit') {
        const args = [
          'log',
          '-1',
          '-p',
          '--no-color',
          '--format=%x1e%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%b%x1e',
          '--',
          ...(spec ? [spec] : []),
        ]
        try {
          const out = await git(repoUri, args, { noLocks: true, literalPaths: true })
          const { commit, patch } = parseLastCommitDiff(out)
          return { supported: true, status: 'last-commit', patch, ...(commit ? { commit } : {}) }
        } catch (err) {
          if (err instanceof GitError && /does not have any commits yet|bad default revision/i.test(err.message)) {
            return { supported: true, status: 'last-commit', patch: '' }
          }
          throw err
        }
      }
      const args = ['diff', '--no-color', ...(scope === 'staged' ? ['--cached'] : []), '--', ...(spec ? [spec] : [])]
      const patch = await git(repoUri, args, { noLocks: true, literalPaths: true })
      return { supported: true, status: scope, patch }
    },

    async stage(repoUri, segments) {
      await git(repoUri, ['add', '--', pathspec(segments, '.')], { timeoutMs: WRITE_TIMEOUT_MS, literalPaths: true })
      return ok
    },

    async unstage(repoUri, segments) {
      await git(repoUri, ['restore', '--staged', '--', pathspec(segments, '.')], { timeoutMs: WRITE_TIMEOUT_MS, literalPaths: true })
      return ok
    },

    async discard(repoUri, segments) {
      if (segments.length === 0) throw new GitError('bad_request', 400, '路径不能为空')
      const spec = pathspec(segments, '')
      const out = await git(repoUri, ['status', '--porcelain=v1', '-z', '--', spec], { noLocks: true, literalPaths: true })
      const { fields } = splitStatus(out)
      const hasUntracked = fields.some((f) => f.startsWith('?? '))
      const hasTracked = fields.some((f) => !f.startsWith('?? '))
      if (hasTracked) {
        await git(repoUri, ['restore', '--worktree', '--', spec], { timeoutMs: WRITE_TIMEOUT_MS, literalPaths: true })
      }
      if (hasUntracked) {
        await git(repoUri, ['clean', '-fd', '--', spec], { timeoutMs: WRITE_TIMEOUT_MS, literalPaths: true })
      }
      return ok
    },

    async commit(repoUri, message) {
      if (!message.trim()) throw new GitError('bad_request', 400, '提交信息不能为空')
      await git(repoUri, ['commit', '-m', message], { timeoutMs: WRITE_TIMEOUT_MS })
      return ok
    },

    async log(repoUri, limit = 50): Promise<GitLogDto> {
      const count = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 50
      try {
        const out = await git(
          repoUri,
          ['log', '-n', String(count), '--format=%x1e%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%b'],
          { noLocks: true },
        )
        return { isRepo: true, commits: parseLog(out) }
      } catch (err) {
        if (err instanceof GitError && /does not have any commits yet|bad default revision/i.test(err.message)) {
          return { isRepo: true, commits: [] }
        }
        if (notRepo(err)) return { isRepo: false, commits: [] }
        throw err
      }
    },
  }
}
