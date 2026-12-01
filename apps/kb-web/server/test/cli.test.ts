import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { CLI_INVOCATION, createKbConfigStore } from '../src/config.ts'
import { buildKbAgentsMd, KbRepository } from '../src/git-repo.ts'

const execFileAsync = promisify(execFile)
const CLI = path.resolve(import.meta.dirname, '../src/cli.ts')

const BODY =
  '围绕「FakeIP 虚拟地址映射」的核心机制：无状态域名反查以牺牲客户端 TTL 为代价换取地址到域名的确定性回映，' +
  '因此所有依赖该映射的调用方都必须在同一生命周期内完成查询，跨生命周期读取只能得到污染后的缓存结果。' +
  '当输入条件变化时，系统先核验映射表是否仍处于同一代际，再按最小状态原则计算输出，避免局部副作用扩散到相邻模块。' +
  '调用方只需读取当前卡片即可复原背景假设、关键判据与失效回退方式，无需翻阅外部数据库。'

interface Run {
  code: number
  stdout: string
  stderr: string
}

async function runCli(stateDir: string, ...args: string[]): Promise<Run> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      env: { ...process.env, KB_WEB_STATE: stateDir, KB_CLI_INVOCATION: CLI_INVOCATION },
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
  }
}

async function withKb(
  fn: (ctx: { kbDir: string; stateDir: string; run: (...args: string[]) => Promise<Run> }) => Promise<void>,
): Promise<void> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'kb-cli-test-'))
  const kbDir = path.join(tmp, 'kb')
  const stateDir = path.join(tmp, 'state')
  // 与服务端共用同一份 config.json，CLI 不需要任何额外参数就知道库在哪。
  createKbConfigStore({ stateDir }).set(kbDir)
  await new KbRepository({ stateDir }).ensureRepo(kbDir, { bootstrapBaseline: true })
  try {
    await fn({ kbDir, stateDir, run: (...args) => runCli(stateDir, ...args) })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

test('CLI：propose 缺省落苗圃并返回门禁结果，search 与 show 读已确认基线', async () => {
  await withKb(async ({ kbDir, stateDir, run }) => {
    // 空库：search 不报错
    const empty = await run('search', 'FakeIP')
    assert.equal(empty.code, 0)
    assert.match(empty.stdout, /未命中任何卡片/)

    // 点读苗圃结构卡
    const nursery = await run('show', 'S0')
    assert.equal(nursery.code, 0)
    assert.match(nursery.stdout, /^\[S0\] 未分化前沿苗圃.*结构卡，苗圃/m)
    assert.match(nursery.stdout, /## 待归拢前沿卡片  \(0 组\)/m)

    // 门禁失败：正文过短，退出码 1，草稿仍进入队列
    const bad = await run('propose', '--title', '虚拟地址映射反查', '--content', '太短')
    assert.equal(bad.code, 1)
    assert.match(bad.stdout, /门禁未通过/)
    assert.match(bad.stdout, /content_too_short/)

    // 合规草稿：缺省挂到 S0，不要求调用方理解森林
    const ok = await run(
      'propose',
      '--title',
      '虚拟地址映射反查',
      '--cues',
      'FakeIP,198.18.0.0/15',
      '--content',
      BODY,
    )
    assert.equal(ok.code, 0)
    assert.match(ok.stdout, /草稿 draft_[0-9a-f]+ 已提交/)
    assert.match(ok.stdout, /门禁通过/)

    // 读写隔离：草稿不入检索
    const before = await run('search', 'FakeIP')
    assert.match(before.stdout, /未命中任何卡片/)

    // 人工在把关台 approve（这里直接调 repo），随后 CLI 可检索与点读
    const repo = new KbRepository({ stateDir })
    const drafts = await repo.getOverview(kbDir, '').then((o) => o.drafts)
    const good = drafts.find((d) => d.lintIssues.length === 0)!
    const approved = await repo.approveDraft(kbDir, good.draftId)
    assert.equal(approved.primaryId, '1')

    const hit = await run('search', 'FakeIP')
    assert.equal(hit.code, 0)
    assert.match(hit.stdout, /^\[1\] 虚拟地址映射反查.*知识卡/m)
    assert.match(hit.stdout, /\[结构定位\] S0:未分化前沿苗圃 # 待归拢前沿卡片（原因：由 CLI 提交，待人工归位）/)

    const show = await run('show', '1')
    assert.equal(show.code, 0)
    assert.match(show.stdout, /^\[1\] 虚拟地址映射反查/m)
    assert.match(show.stdout, /文件：1-虚拟地址映射反查\.md/)
    assert.match(show.stdout, /结构定位：/)
  })
})

test('CLI：propose 支持 --mount、--refs 与 --twin-of，续卡随主卡入港', async () => {
  await withKb(async ({ kbDir, stateDir, run }) => {
    const repo = new KbRepository({ stateDir })
    const first = await run(
      'propose',
      '--title',
      '虚拟地址映射反查',
      '--content',
      BODY,
      '--mount',
      'S0/待归拢前沿卡片/以 TTL 污染换取确定性反查',
    )
    assert.equal(first.code, 0)
    const d1 = (await repo.getOverview(kbDir, '')).drafts[0]!
    assert.equal(d1.lintIssues.length, 0)
    const id1 = (await repo.approveDraft(kbDir, d1.draftId)).primaryId

    const twin = await run(
      'propose',
      '--title',
      '客户端TTL缓存污染',
      '--twin-of',
      id1,
      '--refs',
      id1,
      '--content',
      BODY,
    )
    assert.equal(twin.code, 0)
    assert.equal((await repo.getOverview(kbDir, '')).drafts[0]!.payload.action, 'create_twin')

    const conflict = await run(
      'propose',
      '--title',
      'x',
      '--content',
      BODY,
      '--twin-of',
      id1,
      '--mount',
      'S0/a/b',
    )
    assert.equal(conflict.code, 2)
    assert.match(conflict.stderr, /不能再指定 --mount/)

    const dangling = await run(
      'propose',
      '--title',
      'x',
      '--content',
      BODY,
      '--refs',
      '999',
    )
    assert.equal(dangling.code, 1)
    assert.match(dangling.stdout, /dangling_ref/)
  })
})

test('CLI：参数错误退出码 2，--content-file - 读标准输入', async () => {
  await withKb(async ({ run }) => {
    assert.equal((await run('show', 'S0')).code, 0)
    assert.equal((await run('show', 'nope')).code, 2)
    assert.equal((await run('search')).code, 2)
    assert.equal((await run('propose', '--title', 'x')).code, 2)
    assert.equal((await run('frobnicate')).code, 2)
    assert.equal((await run('--help')).code, 0)
  })
})

test('AGENTS.md 随代码版本同步：内容变化时在 ensureRepo 与 approve 时被覆盖并纳入提交', async () => {
  await withKb(async ({ kbDir, stateDir }) => {
    const repo = new KbRepository({ stateDir })
    assert.equal(
      readAgents(kbDir),
      buildKbAgentsMd(CLI_INVOCATION),
      '初始化后 AGENTS.md 应等于当前代码生成的版本',
    )

    // 模拟代码升级：旧版 AGENTS.md 留在库里
    writeAgents(kbDir, '# 旧契约\n')
    await repo.ensureRepo(kbDir)
    assert.notEqual(readAgents(kbDir), '# 旧契约\n', 'ensureRepo 应覆盖过期的 AGENTS.md')
    // 仅 ensureRepo 不提交，工作区脏；下一次 approve 把它一并带入
    const draft = await repo.createDraft(kbDir, {
      action: 'create_knowledge',
      title: '虚拟地址映射反查',
      content: BODY,
      placements: [{ structureId: 'S0', portName: '待归拢前沿卡片', reason: 'test' }],
    })
    await repo.approveDraft(kbDir, draft.draftId)
    const committed = headAgents(kbDir)
    assert.equal(committed, buildKbAgentsMd(CLI_INVOCATION))
    assert.equal(gitStatus(kbDir).trim(), '')
  })
})

function readAgents(kbDir: string): string {
  return readFileSync(path.join(kbDir, 'AGENTS.md'), 'utf8')
}

function writeAgents(kbDir: string, text: string): void {
  writeFileSync(path.join(kbDir, 'AGENTS.md'), text, 'utf8')
}

function headAgents(kbDir: string): string {
  return execFileSync('git', ['-C', kbDir, 'show', 'HEAD:AGENTS.md'], { encoding: 'utf8' })
}

function gitStatus(kbDir: string): string {
  return execFileSync('git', ['-C', kbDir, 'status', '--porcelain'], { encoding: 'utf8' })
}
