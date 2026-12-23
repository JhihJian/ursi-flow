import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createGitClient, GitError, type Exec } from '../src/index.ts'
import { buildBranchTree, mapChanges, mapIgnored, numstatTotals, parseBranchLine, parseChanges, parseIgnored, splitStatus } from '../src/parse.ts'

const run = promisify(execFile)

/** 测试用 exec：位置是 `file://` 绝对路径，直接在本机起进程。 */
const exec: Exec = async (cwdUri, command, args = [], timeoutMs = 30_000) => {
  const cwd = cwdUri.replace(/^file:\/\//, '')
  try {
    const { stdout, stderr } = await run(command, args, { cwd, timeout: timeoutMs })
    return { exitCode: 0, stdout, stderr, timedOut: false }
  } catch (e) {
    const err = e as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean }
    return { exitCode: typeof err.code === 'number' ? err.code : -1, stdout: err.stdout ?? '', stderr: err.stderr ?? '', timedOut: Boolean(err.killed) }
  }
}

function tempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-git-'))
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.name', 't')
  g('config', 'user.email', 't@t')
  g('config', 'commit.gpgsign', 'false')
  return dir
}

test('splitStatus 拆出分支行与条目，拒绝含换行的条目', () => {
  const { branchLine, fields } = splitStatus('## main...origin/main [ahead 1]\0 M a.txt\0?? b.txt\0')
  assert.equal(branchLine, '## main...origin/main [ahead 1]')
  assert.deepEqual(fields, [' M a.txt', '?? b.txt'])
  assert.deepEqual(splitStatus('').fields, [])
  assert.throws(() => splitStatus('## main\0 M a\nb\0'), GitError)
})

test('parseBranchLine 各种形态', () => {
  assert.deepEqual(parseBranchLine('## main...origin/main [ahead 2, behind 3]'), { branch: 'main', upstream: 'origin/main', ahead: 2, behind: 3 })
  assert.deepEqual(parseBranchLine('## dev...origin/dev [behind 4]'), { branch: 'dev', upstream: 'origin/dev', ahead: 0, behind: 4 })
  assert.deepEqual(parseBranchLine('## main...origin/main'), { branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0 })
  assert.deepEqual(parseBranchLine('## feature'), { branch: 'feature', upstream: null, ahead: 0, behind: 0 })
  assert.equal(parseBranchLine('## HEAD (no branch)').branch, null)
  assert.equal(parseBranchLine('## No commits yet on main').branch, 'main')
})

test('parseChanges 处理重命名与未跟踪目录；mapChanges 去掉前缀并丢弃目录外条目', () => {
  const changes = parseChanges(['R  new.txt', 'old.txt', '?? dir/', ' M sub/a.txt', ' M other/b.txt'])
  assert.equal(changes.length, 4)
  assert.deepEqual(changes[1], { path: ['dir'], index: '?', worktree: '?', kind: 'dir' })
  const mapped = mapChanges('sub/', changes)
  assert.deepEqual(mapped.map((c) => c.path), [['a.txt']])
  assert.throws(() => parseChanges(['?? a/../b']), GitError)
})

test('numstatTotals 忽略二进制', () => {
  assert.deepEqual(numstatTotals('1\t2\ta\n-\t-\tbin\n3\t0\tc\n'), { additions: 4, deletions: 2 })
})

test('buildBranchTree 目录在前、分支在后并排序', () => {
  const r = (shortName: string, current = false) => ({ shortName, hash: 'h', upstream: '', current })
  const tree = buildBranchTree([r('b'), r('feat/x'), r('a', true), r('feat/y')])
  assert.deepEqual(tree.map((n) => [n.kind, n.name]), [['dir', 'feat'], ['branch', 'a'], ['branch', 'b']])
  assert.deepEqual(tree[0]!.children!.map((n) => n.name), ['x', 'y'])
})

test('非仓库目录：status 与 branches 返回空而不是报错', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-git-norepo-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  try {
    execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, stdio: 'ignore' })
    return // 父目录恰好在仓库里，用例没有意义
  } catch {}
  const git = createGitClient(exec)
  assert.equal((await git.status(`file://${dir}`)).isRepo, false)
  assert.equal((await git.branches(`file://${dir}`)).isRepo, false)
})

test('暂存、提交、取消暂存的完整往返', async (t) => {
  const dir = tempRepo()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const uri = `file://${dir}`
  const git = createGitClient(exec)
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n')

  let st = await git.status(uri)
  assert.equal(st.isRepo, true)
  assert.equal(st.branch, 'main')
  assert.equal(st.changes.length, 1)

  await git.stage(uri, ['a.txt'])
  st = await git.status(uri)
  assert.equal(st.changes[0]!.index, 'A')
  assert.match((await git.diff(uri, [], 'staged')).patch, /\+hello/)

  await git.commit(uri, 'first')
  st = await git.status(uri)
  assert.deepEqual(st.changes, [])
  assert.equal(st.latestCommitTitle, 'first')
  const br = await git.branches(uri)
  assert.equal(br.branch, 'main')
  assert.equal(br.locals[0]!.name, 'main')

  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\nworld\n')
  await git.stage(uri, ['a.txt'])
  assert.equal((await git.status(uri)).changes[0]!.index, 'M')
  await git.unstage(uri, ['a.txt'])
  const after = (await git.status(uri)).changes[0]!
  assert.deepEqual([after.index, after.worktree], [' ', 'M'])
})

test('工作目录是仓库子目录时，变更路径相对工作目录', async (t) => {
  const dir = tempRepo()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = createGitClient(exec)
  fs.mkdirSync(path.join(dir, 'sub'))
  fs.writeFileSync(path.join(dir, 'sub', 'seed.txt'), 's')
  await git.stage(`file://${dir}`, [])
  await git.commit(`file://${dir}`, 'seed')
  fs.writeFileSync(path.join(dir, 'sub', 'a.txt'), 'x')
  fs.writeFileSync(path.join(dir, 'top.txt'), 'y')
  const st = await git.status(`file://${dir}/sub`)
  assert.deepEqual(st.changes.map((c) => c.path), [['a.txt']])
})

test('提交信息为空返回 bad_request；越界路径段被拒绝', async (t) => {
  const dir = tempRepo()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = createGitClient(exec)
  await assert.rejects(git.commit(`file://${dir}`, '  '), (e: GitError) => e.code === 'bad_request')
  await assert.rejects(git.stage(`file://${dir}`, ['..', 'x']), (e: GitError) => e.code === 'bad_request')
  await assert.rejects(git.diff(`file://${dir}`, ['a/b']), (e: GitError) => e.code === 'bad_request')
})

test('没有上游时 push 快速失败为 git_unavailable', async (t) => {
  const dir = tempRepo()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x')
  const git = createGitClient(exec)
  await git.stage(`file://${dir}`, [])
  await git.commit(`file://${dir}`, 'c')
  await assert.rejects(git.push(`file://${dir}`), (e: GitError) => e.code === 'git_unavailable')
})

test('parseIgnored 与 status 分离返回被忽略条目，不计入 changes', async (t) => {
  const fields = [' M a.txt', '!! dist/', '!! sub/secret.env', 'R  new.txt', 'old.txt']
  assert.deepEqual(parseChanges(fields).map((c) => c.path), [['a.txt'], ['new.txt']])
  assert.deepEqual(parseIgnored(fields), [['dist'], ['sub', 'secret.env']])
  assert.deepEqual(mapIgnored('sub/', parseIgnored(fields)), [['secret.env']])

  const dir = tempRepo()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, '.gitignore'), 'dist/\n*.log\n')
  fs.mkdirSync(path.join(dir, 'dist'))
  fs.writeFileSync(path.join(dir, 'dist', 'bundle.js'), 'js')
  fs.writeFileSync(path.join(dir, 'debug.log'), 'log')
  const git = createGitClient(exec)
  await git.stage(`file://${dir}`, ['.gitignore'])
  await git.commit(`file://${dir}`, 'init')

  const st = await git.status(`file://${dir}`)
  assert.deepEqual(st.changes, [])
  assert.deepEqual(st.ignored.sort((a, b) => a[0]!.localeCompare(b[0]!)), [['debug.log'], ['dist']])
})

test('git.log 返回提交历史与完整提交信息，空仓库与非仓库各自归一', async (t) => {
  const dir = tempRepo()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = createGitClient(exec)
  const uri = `file://${dir}`

  const empty = await git.log(uri)
  assert.deepEqual(empty, { isRepo: true, commits: [] })

  fs.writeFileSync(path.join(dir, 'a.txt'), '1')
  await git.stage(uri, [])
  await git.commit(uri, 'feat: 第一条提交\n\n详细说明第一行\n详细说明第二行')

  fs.writeFileSync(path.join(dir, 'a.txt'), '2')
  await git.stage(uri, [])
  await git.commit(uri, 'fix: 第二条提交')

  const res = await git.log(uri, 10)
  assert.equal(res.isRepo, true)
  assert.equal(res.commits.length, 2)
  assert.equal(res.commits[0]!.subject, 'fix: 第二条提交')
  assert.equal(res.commits[0]!.body, '')
  assert.equal(res.commits[1]!.subject, 'feat: 第一条提交')
  assert.equal(res.commits[1]!.body, '详细说明第一行\n详细说明第二行')
  assert.ok(res.commits[0]!.hash.length >= 7)
  assert.ok(res.commits[0]!.shortHash.length >= 7)
  assert.ok(res.commits[0]!.author.length > 0)
  assert.ok(res.commits[0]!.date.length > 0)

  const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-nonrepo-'))
  t.after(() => fs.rmSync(nonRepo, { recursive: true, force: true }))
  assert.deepEqual(await git.log(`file://${nonRepo}`), { isRepo: false, commits: [] })
})

test('git.diff last-commit 返回文件最近一次提交的元信息与 patch', async (t) => {
  const dir = tempRepo()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = createGitClient(exec)
  const uri = `file://${dir}`

  // 空仓库不报错
  const empty = await git.diff(uri, ['a.txt'], 'last-commit')
  assert.deepEqual(empty, { supported: true, status: 'last-commit', patch: '' })

  // 首次提交
  fs.writeFileSync(path.join(dir, 'a.txt'), 'line1\n')
  await git.stage(uri, ['a.txt'])
  await git.commit(uri, 'feat: add a')

  // 第二次提交只改 b.txt，查 a.txt 仍应命中第一次提交
  fs.writeFileSync(path.join(dir, 'b.txt'), 'other\n')
  await git.stage(uri, ['b.txt'])
  await git.commit(uri, 'feat: add b')

  const lastA = await git.diff(uri, ['a.txt'], 'last-commit')
  assert.equal(lastA.status, 'last-commit')
  assert.equal(lastA.commit?.subject, 'feat: add a')
  assert.match(lastA.patch, /\+line1/)

  // 再改 a.txt 并提交
  fs.writeFileSync(path.join(dir, 'a.txt'), 'line1\nline2\n')
  await git.stage(uri, ['a.txt'])
  await git.commit(uri, 'feat: update a')

  const updatedA = await git.diff(uri, ['a.txt'], 'last-commit')
  assert.equal(updatedA.commit?.subject, 'feat: update a')
  assert.match(updatedA.patch, /\+line2/)

  // 未跟踪文件无提交记录
  fs.writeFileSync(path.join(dir, 'new.txt'), 'draft\n')
  const untracked = await git.diff(uri, ['new.txt'], 'last-commit')
  assert.deepEqual(untracked, { supported: true, status: 'last-commit', patch: '' })
})

test('git.discard 放弃已跟踪修改、删除与未跟踪文件，并拒绝空路径', async (t) => {
  const dir = tempRepo()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = createGitClient(exec)
  const uri = `file://${dir}`

  await assert.rejects(git.discard(uri, []), (e: GitError) => e.code === 'bad_request')
  await assert.rejects(git.discard(uri, ['..', 'a.txt']), (e: GitError) => e.code === 'bad_request')

  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n')
  fs.writeFileSync(path.join(dir, 'b.txt'), 'keep\n')
  await git.stage(uri, [])
  await git.commit(uri, 'init')

  // 已跟踪文件修改 + 暂存后再修改，discard 应恢复到暂存版本
  fs.writeFileSync(path.join(dir, 'a.txt'), 'staged\n')
  await git.stage(uri, ['a.txt'])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'dirty\n')
  await git.discard(uri, ['a.txt'])
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'staged\n')

  // 已跟踪文件删除，discard 应恢复文件
  fs.unlinkSync(path.join(dir, 'b.txt'))
  await git.discard(uri, ['b.txt'])
  assert.equal(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'keep\n')

  // 未跟踪文件，discard 应删除文件
  fs.writeFileSync(path.join(dir, 'u.txt'), 'temp\n')
  await git.discard(uri, ['u.txt'])
  assert.equal(fs.existsSync(path.join(dir, 'u.txt')), false)
})
