import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  countDiffStats,
  isIndexPath,
  lintEntry,
  normalizeEntryPath,
} from './frontmatter.ts'
import { KbRepoError, type KbRepository } from './git-repo.ts'
import type {
  KbChangeStatus,
  KbLintIssue,
  KbPullRequestDetail,
  KbPullRequestFile,
  KbPullRequestSummary,
} from './types.ts'

const execFileAsync = promisify(execFile)

export type GhRunner = (
  cwd: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string; code: number }>

async function defaultGhRunner(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync('gh', args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    })
    return { stdout, stderr, code: 0 }
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    const numericCode = typeof e.code === 'number' ? e.code : 1
    return {
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : (e.message ?? ''),
      code: numericCode,
    }
  }
}

async function runGitCmd(
  cwd: string,
  args: string[],
  allowExitCodes: number[] = [],
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      'git',
      ['-C', cwd, '-c', 'core.quotepath=false', ...args],
      { maxBuffer: 16 * 1024 * 1024 },
    )
    return { stdout, stderr, code: 0 }
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    const numericCode = typeof e.code === 'number' ? e.code : 1
    if (allowExitCodes.includes(numericCode)) {
      return {
        stdout: typeof e.stdout === 'string' ? e.stdout : '',
        stderr: typeof e.stderr === 'string' ? e.stderr : '',
        code: numericCode,
      }
    }
    throw new KbRepoError(
      500,
      'internal',
      `Git 命令失败 (git ${args[0] ?? ''}): ${(e.stderr || e.message || '').trim()}`,
    )
  }
}

function splitDiffByFile(fullDiff: string): Map<string, string> {
  const map = new Map<string, string>()
  if (!fullDiff.trim()) return map
  const chunks = fullDiff.split(/^diff --git /m)
  for (const chunk of chunks) {
    if (!chunk.trim()) continue
    const full = `diff --git ${chunk}`
    const firstLine = full.split('\n', 1)[0] ?? ''
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(firstLine)
    if (match) {
      map.set(match[2]!, full)
    }
  }
  return map
}

function mapGhFileStatus(rawStatus: string | undefined): KbChangeStatus {
  const upper = (rawStatus ?? '').toUpperCase()
  if (upper === 'ADDED') return 'A'
  if (upper === 'REMOVED' || upper === 'DELETED') return 'D'
  return 'M'
}

export function createKbPrService(opts: { repo: KbRepository; gh?: GhRunner }) {
  const { repo } = opts
  const runGh = opts.gh ?? defaultGhRunner

  async function checkGhStatus(rootDir: string): Promise<{
    ghAvailable: boolean
    ghAuthenticated: boolean
  }> {
    const ver = await runGh(rootDir, ['--version'])
    if (ver.code !== 0) {
      return { ghAvailable: false, ghAuthenticated: false }
    }
    const auth = await runGh(rootDir, ['auth', 'status'])
    return {
      ghAvailable: true,
      ghAuthenticated: auth.code === 0,
    }
  }

  async function listOpenPrs(rootDir: string): Promise<{
    ghAvailable: boolean
    ghAuthenticated: boolean
    prs: KbPullRequestSummary[]
    message?: string
  }> {
    const realRoot = await repo.ensureRepo(rootDir)
    const remoteInfo = await repo.getGitRemoteInfo(realRoot)
    const ghStatus = await checkGhStatus(realRoot)
    if (!remoteInfo.hasOrigin || !ghStatus.ghAvailable || !ghStatus.ghAuthenticated) {
      return {
        ...ghStatus,
        prs: [],
        message: !remoteInfo.hasOrigin
          ? '尚未绑定 GitHub origin 远端'
          : !ghStatus.ghAvailable
            ? '未检测到 gh CLI'
            : 'gh CLI 尚未登录（请执行 gh auth login）',
      }
    }

    const res = await runGh(realRoot, [
      'pr',
      'list',
      '--state',
      'open',
      '--json',
      'number,title,headRefName,baseRefName,author,url,updatedAt,additions,deletions,changedFiles',
    ])
    if (res.code !== 0) {
      return {
        ...ghStatus,
        prs: [],
        message: res.stderr.trim() || '获取 PR 列表失败',
      }
    }

    const rawList = JSON.parse(res.stdout || '[]') as Array<Record<string, any>>
    const prs: KbPullRequestSummary[] = rawList.map((item) => ({
      number: Number(item.number),
      title: String(item.title ?? ''),
      headRefName: String(item.headRefName ?? ''),
      baseRefName: String(item.baseRefName ?? 'main'),
      author: String(item.author?.login ?? item.author?.name ?? 'unknown'),
      url: String(item.url ?? ''),
      updatedAt: String(item.updatedAt ?? ''),
      additions: Number(item.additions ?? 0),
      deletions: Number(item.deletions ?? 0),
      changedFiles: Number(item.changedFiles ?? 0),
    }))
    return { ...ghStatus, prs }
  }

  async function getPrDetail(rootDir: string, prNumber: number): Promise<KbPullRequestDetail> {
    const realRoot = await repo.ensureRepo(rootDir)
    const viewRes = await runGh(realRoot, [
      'pr',
      'view',
      String(prNumber),
      '--json',
      'number,title,headRefName,baseRefName,author,url,updatedAt,additions,deletions,changedFiles,files',
    ])
    if (viewRes.code !== 0) {
      throw new KbRepoError(404, 'not_found', `读取 PR #${prNumber} 失败：${viewRes.stderr.trim()}`)
    }
    const rawPr = JSON.parse(viewRes.stdout || '{}') as Record<string, any>
    const pr: KbPullRequestSummary = {
      number: Number(rawPr.number ?? prNumber),
      title: String(rawPr.title ?? ''),
      headRefName: String(rawPr.headRefName ?? ''),
      baseRefName: String(rawPr.baseRefName ?? 'main'),
      author: String(rawPr.author?.login ?? rawPr.author?.name ?? 'unknown'),
      url: String(rawPr.url ?? ''),
      updatedAt: String(rawPr.updatedAt ?? ''),
      additions: Number(rawPr.additions ?? 0),
      deletions: Number(rawPr.deletions ?? 0),
      changedFiles: Number(rawPr.changedFiles ?? 0),
    }

    const diffRes = await runGh(realRoot, ['pr', 'diff', String(prNumber)])
    const diffByPath = splitDiffByFile(diffRes.code === 0 ? diffRes.stdout : '')

    // 拉取 PR 分支引用到内存/refs 以便直接读取各文件完整源码做精确门禁校验
    const prRef = `refs/kb-pr/${prNumber}`
    const fetched = await runGitCmd(
      realRoot,
      ['fetch', '-q', 'origin', `pull/${prNumber}/head:${prRef}`],
      [1, 128],
    )

    const rawFiles = Array.isArray(rawPr.files) ? (rawPr.files as Array<Record<string, any>>) : []
    const files: KbPullRequestFile[] = []
    const allLintIssues: Array<{ path: string; issues: KbLintIssue[] }> = []

    for (const f of rawFiles) {
      const filePath = String(f.path ?? '')
      if (!filePath) continue
      const status = mapGhFileStatus(typeof f.status === 'string' ? f.status : undefined)
      const diff = diffByPath.get(filePath) ?? ''
      const stats = countDiffStats(diff)
      const addedLines = Number(f.additions ?? stats.addedLines)
      const removedLines = Number(f.deletions ?? stats.removedLines)

      const isKbEntry =
        filePath.toLowerCase().endsWith('.md') && normalizeEntryPath(filePath).ok

      let raw: string | null = null
      if (status !== 'D' && fetched.code === 0) {
        const showRes = await runGitCmd(realRoot, ['show', `${prRef}:${filePath}`], [1, 128])
        if (showRes.code === 0) {
          raw = showRes.stdout
        }
      }

      if (!isKbEntry || status === 'D' || raw === null) {
        files.push({
          path: filePath,
          isKbEntry,
          kind: 'card',
          isIndex: isIndexPath(filePath),
          status,
          title: filePath,
          when: '',
          tags: [],
          lineCount: 0,
          addedLines,
          removedLines,
          diff,
          raw,
          lintIssues: [],
        })
        continue
      }

      const { parsed, issues } = lintEntry(filePath, raw)
      if (issues.length > 0) {
        allLintIssues.push({ path: filePath, issues })
      }
      files.push({
        path: filePath,
        isKbEntry: true,
        kind: parsed.kind,
        isIndex: isIndexPath(filePath),
        status,
        title: parsed.title || filePath,
        when: parsed.when,
        tags: parsed.tags,
        lineCount: parsed.lineCount,
        addedLines,
        removedLines,
        diff,
        raw: parsed.raw,
        lintIssues: issues,
      })
    }

    const wtCandidate = path.join(realRoot, '.kb-worktrees', `pr-${prNumber}`)
    return {
      pr,
      files,
      lintIssues: allLintIssues,
      worktreePath: existsSync(wtCandidate) ? wtCandidate : null,
    }
  }

  async function mergePr(
    rootDir: string,
    prNumber: number,
  ): Promise<{ ok: true; prNumber: number; headSha: string | null }> {
    const detail = await getPrDetail(rootDir, prNumber)
    if (detail.lintIssues.length > 0) {
      const first = detail.lintIssues[0]!
      throw new KbRepoError(
        422,
        'lint_failed',
        `PR #${prNumber} 中的文档 "${first.path}" 未通过门禁校验：${first.issues.map((i) => i.message).join('；')}`,
        first.issues,
      )
    }

    const realRoot = await repo.ensureRepo(rootDir)
    const mergeRes = await runGh(realRoot, [
      'pr',
      'merge',
      String(prNumber),
      '--squash',
      '--delete-branch',
    ])
    if (mergeRes.code !== 0) {
      throw new KbRepoError(
        409,
        'conflict',
        `合并 PR #${prNumber} 失败：${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`,
      )
    }

    await cleanupPrWorktree(realRoot, prNumber).catch(() => {})
    const pulled = await repo.pullMain(realRoot).catch(() => ({ headSha: null }))
    repo.invalidateCache()
    return {
      ok: true,
      prNumber,
      headSha: pulled.headSha ?? (await repo.getHeadSha(realRoot)),
    }
  }

  async function closePr(rootDir: string, prNumber: number): Promise<{ ok: true; prNumber: number }> {
    const realRoot = await repo.ensureRepo(rootDir)
    const res = await runGh(realRoot, ['pr', 'close', String(prNumber)])
    if (res.code !== 0) {
      throw new KbRepoError(
        400,
        'bad_request',
        `关闭 PR #${prNumber} 失败：${res.stderr.trim()}`,
      )
    }
    await cleanupPrWorktree(realRoot, prNumber).catch(() => {})
    return { ok: true, prNumber }
  }

  async function preparePrWorktree(
    rootDir: string,
    prNumber: number,
  ): Promise<{ worktreePath: string; branch: string }> {
    const realRoot = await repo.ensureRepo(rootDir)
    const detail = await getPrDetail(realRoot, prNumber)
    const branch = detail.pr.headRefName
    if (!branch) {
      throw new KbRepoError(400, 'bad_request', `PR #${prNumber} 缺少源分支信息`)
    }

    const wtRoot = path.join(realRoot, '.kb-worktrees')
    mkdirSync(wtRoot, { recursive: true })
    const wtPath = path.join(wtRoot, `pr-${prNumber}`)

    await runGitCmd(realRoot, ['fetch', '-q', 'origin', branch])
    if (!existsSync(wtPath)) {
      await runGitCmd(realRoot, [
        'worktree',
        'add',
        '-B',
        branch,
        wtPath,
        `origin/${branch}`,
      ])
    } else {
      await runGitCmd(wtPath, ['checkout', '-B', branch, `origin/${branch}`])
    }

    return { worktreePath: wtPath, branch }
  }

  async function cleanupPrWorktree(rootDir: string, prNumber: number): Promise<void> {
    const realRoot = await repo.ensureRepo(rootDir)
    const wtPath = path.join(realRoot, '.kb-worktrees', `pr-${prNumber}`)
    if (existsSync(wtPath)) {
      await runGitCmd(realRoot, ['worktree', 'remove', '--force', wtPath], [1, 128])
    }
  }

  return {
    checkGhStatus,
    listOpenPrs,
    getPrDetail,
    mergePr,
    closePr,
    preparePrWorktree,
    cleanupPrWorktree,
  }
}

export type KbPrService = ReturnType<typeof createKbPrService>
