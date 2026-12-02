import { GitError } from './error.ts'
import type { GitBranchNodeDto, GitChangeDto } from './types.ts'

/** 把 `git status --porcelain=v1 -z --branch` 的输出拆成（分支行, 条目记录）。 */
export function splitStatus(out: string): { branchLine: string | null; fields: string[] } {
  const parts = out.split('\0')
  const branchLine = parts[0]?.startsWith('## ') ? parts.shift()! : null
  if (parts.length && parts[parts.length - 1] === '') parts.pop()
  if (parts.some((p) => p.includes('\n'))) {
    throw new GitError('git_unavailable', 503, 'porcelain 输出含换行分隔，git 版本过旧')
  }
  return { branchLine, fields: parts }
}

export interface BranchLine { branch: string | null; upstream: string | null; ahead: number; behind: number }

/** 解析 `## main...origin/main [ahead 1, behind 2]` 这一行。 */
export function parseBranchLine(line: string): BranchLine {
  const body = line.startsWith('## ') ? line.slice(3) : line
  const none = { upstream: null, ahead: 0, behind: 0 }
  if (body === 'HEAD (no branch)') return { branch: null, ...none }
  const fresh = 'No commits yet on '
  if (body.startsWith(fresh)) return { branch: body.slice(fresh.length), ...none }
  const dots = body.indexOf('...')
  if (dots < 0) return { branch: body.split(/\s+/)[0] || null, ...none }
  const branch = body.slice(0, dots)
  const rest = body.slice(dots + 3)
  const idx = rest.indexOf(' [')
  const upstream = idx >= 0 ? rest.slice(0, idx) : rest
  let ahead = 0
  let behind = 0
  if (idx >= 0) {
    for (const part of rest.slice(idx + 2, -1).split(',')) {
      const p = part.trim()
      if (p.startsWith('ahead ')) ahead = Number.parseInt(p.slice(6), 10) || 0
      else if (p.startsWith('behind ')) behind = Number.parseInt(p.slice(7), 10) || 0
    }
  }
  return { branch, upstream, ahead, behind }
}

function repoSegments(path: string): string[] {
  const segs = path.split('/')
  for (const seg of segs) {
    if (seg === '' || seg === '.' || seg === '..' || /[\\\0]/.test(seg)) {
      throw new GitError('git_unavailable', 503, `git 返回了非法路径段：${JSON.stringify(seg)}`)
    }
  }
  return segs
}

/** 解析 porcelain 条目：`XY path`，重命名/拷贝多一条旧路径记录，`?? dir/` 是未跟踪目录。路径相对仓库根。 */
export function parseChanges(fields: string[]): GitChangeDto[] {
  const changes: GitChangeDto[] = []
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!
    if (field.length < 4 || field[2] !== ' ') continue
    const index = field[0]!
    const worktree = field[1]!
    const repoPath = field.slice(3)
    if (index === 'R' || index === 'C') i++
    const isDir = index === '?' && worktree === '?' && repoPath.endsWith('/')
    changes.push({
      path: repoSegments(isDir ? repoPath.slice(0, -1) : repoPath),
      index,
      worktree,
      kind: isDir ? 'dir' : 'file',
    })
  }
  return changes
}

/** 把仓库根下的路径换成工作目录下的段（`prefix` 是工作目录相对仓库根的路径，带尾部 `/`）；工作目录之外的变更丢弃。 */
export function mapChanges(prefix: string, changes: GitChangeDto[]): GitChangeDto[] {
  const mapped: GitChangeDto[] = []
  const base = prefix.split('/').filter(Boolean)
  for (const change of changes) {
    if (change.path.length <= base.length) continue
    if (!base.every((seg, i) => change.path[i] === seg)) continue
    mapped.push({ ...change, path: change.path.slice(base.length) })
  }
  return mapped
}

/** 每行 `增加\t删除\t路径`，二进制文件是 `-\t-` 不计。 */
export function numstatTotals(numstat: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of numstat.split('\n')) {
    const [a, d, p] = line.split('\t')
    if (a === undefined || d === undefined || p === undefined) continue
    additions += Number.parseInt(a, 10) || 0
    deletions += Number.parseInt(d, 10) || 0
  }
  return { additions, deletions }
}

export interface BranchRef { shortName: string; hash: string; upstream: string; current: boolean }

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/** 把 `a/b/c` 这样的分支名按 `/` 折叠成目录树，目录在前、分支在后，各自按名排序。 */
export function buildBranchTree(refs: BranchRef[]): GitBranchNodeDto[] {
  interface Bucket { dirs: Map<string, Bucket>; leaves: GitBranchNodeDto[] }
  const fresh = (): Bucket => ({ dirs: new Map(), leaves: [] })
  const root = fresh()
  for (const ref of refs) {
    const parts = ref.shortName.split('/')
    let bucket = root
    for (const dir of parts.slice(0, -1)) {
      let next = bucket.dirs.get(dir)
      if (!next) bucket.dirs.set(dir, (next = fresh()))
      bucket = next
    }
    bucket.leaves.push({
      name: parts[parts.length - 1]!,
      kind: 'branch',
      hash: ref.hash,
      current: ref.current,
      ...(ref.upstream ? { upstream: ref.upstream } : {}),
    })
  }
  const nodes = (bucket: Bucket): GitBranchNodeDto[] => [
    ...[...bucket.dirs.entries()]
      .map(([name, sub]): GitBranchNodeDto => ({ name, kind: 'dir', children: nodes(sub) }))
      .sort(byName),
    ...bucket.leaves.sort(byName),
  ]
  return nodes(root)
}

/** 解析 `for-each-ref --format=%(refname)|%(objectname:short)|%(upstream:short)|%(HEAD)` 的输出。 */
export function parseRefs(out: string): { locals: BranchRef[]; remotes: BranchRef[] } {
  const locals: BranchRef[] = []
  const remotes: BranchRef[] = []
  for (const line of out.split('\n')) {
    const [refname, hash = '', upstream = '', ...head] = line.split('|')
    if (!refname) continue
    const ref = (shortName: string): BranchRef => ({ shortName, hash, upstream, current: head.join('|').trim() === '*' })
    if (refname.startsWith('refs/heads/')) locals.push(ref(refname.slice('refs/heads/'.length)))
    else if (refname.startsWith('refs/remotes/')) {
      const short = refname.slice('refs/remotes/'.length)
      if (short !== 'HEAD' && !short.endsWith('/HEAD')) remotes.push(ref(short))
    }
  }
  return { locals, remotes }
}
