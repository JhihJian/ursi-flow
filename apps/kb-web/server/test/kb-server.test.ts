import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { createKbConfigStore } from '../src/config.ts'
import { MAX_ENTRY_LINES, serializeEntry } from '../src/frontmatter.ts'
import { KbRepository } from '../src/git-repo.ts'
import { createKbServer } from '../src/server.ts'

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'ursi-kb-web-test-'))
const kbDir = path.join(tmpRoot, 'kb-repo')
const stateDir = path.join(tmpRoot, 'kb-state')
const outsideFile = path.join(tmpRoot, 'secret.md')
writeFileSync(outsideFile, 'secret', 'utf8')

let baseUrl = ''
let closeServer: () => Promise<void>

before(async () => {
  const configStore = createKbConfigStore({
    stateDir,
    defaultHomeInput: kbDir,
  })
  const repo = new KbRepository()
  const { server } = createKbServer({ configStore, repo })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addr.port}`
  closeServer = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
})

after(async () => {
  await closeServer?.()
  rmSync(tmpRoot, { recursive: true, force: true })
})

async function requestJson(
  urlPath: string,
  init?: RequestInit,
): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  const body = (await res.json()) as Record<string, any>
  return { status: res.status, body }
}

test('空仓启动时 health 与 catalog 正常返回空快照，不报错', async () => {
  const health = await requestJson('/api/health')
  assert.equal(health.status, 200)
  assert.equal(health.body.ok, true)
  assert.equal(health.body.headSha, null)
  assert.ok(String(health.body.kbHome).startsWith('file://'))

  const catalog = await requestJson('/api/catalog')
  assert.equal(catalog.status, 200)
  assert.equal(catalog.body.headSha, null)
  assert.deepEqual(catalog.body.entries, [])
})

test('配置接口拒绝 ssh:// 远程路径与相对路径，原配置保持不变', async () => {
  const beforeCfg = await requestJson('/api/config')
  const sshRes = await requestJson('/api/config', {
    method: 'PUT',
    body: JSON.stringify({ kbHome: 'ssh://nm105/srv/kb' }),
  })
  assert.equal(sshRes.status, 400)
  assert.match(sshRes.body.error.message, /必须是本机目录/)

  const relRes = await requestJson('/api/config', {
    method: 'PUT',
    body: JSON.stringify({ kbHome: 'relative/kb' }),
  })
  assert.equal(relRes.status, 400)

  const afterCfg = await requestJson('/api/config')
  assert.equal(afterCfg.body.kbHome, beforeCfg.body.kbHome)
})

test('Git HEAD 读写隔离：工作区未提交词条对 /api/catalog 与 /api/docs 不可见，Approve 单文件入库不连带其它未审文件', async () => {
  const docA = serializeEntry({
    title: 'nm105 网关运维与 dae 热加载规程',
    when: '涉及 nm105 登录、dae 路由规则修改或热加载时必读',
    tags: ['project:ursi-flow', 'device:nm105', 'role:netops'],
    body: '## 关键路径\n- 配置：`/etc/dae/config.dae`\n- 禁区：严禁直接 kill -9 主进程。',
  })

  const docB = serializeEntry({
    title: 'todo-web 数据库备份规程',
    when: '涉及 SUMM-Todo SQLite 备份与迁移时必读',
    tags: ['project:ursi-flow', 'role:dba'],
    body: '## 标准步骤\n使用 `sqlite3 ~/.ursi/todo/todo.db ".backup ..."`。',
  })

  // 同时在工作区写入 A 和 B（模拟 Agent 产出的待审新知）
  const putA = await requestJson('/api/entry', {
    method: 'PUT',
    body: JSON.stringify({ path: 'devices/nm105.md', content: docA }),
  })
  assert.equal(putA.status, 200)
  assert.equal(putA.body.inHead, false)
  assert.equal(putA.body.working.status, 'A')
  assert.equal(putA.body.working.lintIssues.length, 0)

  const putB = await requestJson('/api/entry', {
    method: 'PUT',
    body: JSON.stringify({ path: 'roles/dba-backup.md', content: docB }),
  })
  assert.equal(putB.status, 200)

  // 未 Approve 前：Router 查询 catalog 与 docs 均看不到未提交内容
  const catBefore = await requestJson('/api/catalog')
  assert.equal(catBefore.body.total, 0)

  const docsBefore = await requestJson('/api/docs?paths=devices/nm105.md')
  assert.equal(docsBefore.body.docs.length, 0)
  assert.deepEqual(docsBefore.body.missing, ['devices/nm105.md'])

  // Overview 能看到 2 条待审变更
  const ovBefore = await requestJson('/api/overview')
  assert.equal(ovBefore.body.pendingChanges.length, 2)

  // 仅 Approve devices/nm105.md：roles/dba-backup.md 必须留在待审区，绝不能被连带 commit！
  const approveA = await requestJson('/api/changes/approve', {
    method: 'POST',
    body: JSON.stringify({ path: 'devices/nm105.md' }),
  })
  assert.equal(approveA.status, 200)
  assert.ok(approveA.body.headSha)

  const catAfterA = await requestJson('/api/catalog?tag=nm105&q=dae')
  assert.equal(catAfterA.body.total, 1)
  assert.equal(catAfterA.body.entries[0].path, 'devices/nm105.md')

  const docsAfterA = await requestJson(
    '/api/docs?paths=devices/nm105.md,roles/dba-backup.md',
  )
  assert.equal(docsAfterA.body.docs.length, 1)
  assert.equal(docsAfterA.body.docs[0].path, 'devices/nm105.md')
  assert.deepEqual(docsAfterA.body.missing, ['roles/dba-backup.md'])

  const ovAfterA = await requestJson('/api/overview')
  assert.equal(ovAfterA.body.headEntries.length, 1)
  assert.equal(ovAfterA.body.pendingChanges.length, 1)
  assert.equal(ovAfterA.body.pendingChanges[0].path, 'roles/dba-backup.md')
})

test('门禁校验器：缺必填字段或超过 150 行上限的词条禁止 Approve 入库', async () => {
  // 1. 缺 when 与 tags
  const badMeta = '---\ntitle: 残缺词条\n---\n正文内容\n'
  await requestJson('/api/entry', {
    method: 'PUT',
    body: JSON.stringify({ path: 'pitfalls/broken.md', content: badMeta }),
  })

  const res1 = await requestJson('/api/changes/approve', {
    method: 'POST',
    body: JSON.stringify({ path: 'pitfalls/broken.md' }),
  })
  assert.equal(res1.status, 422)
  assert.equal(res1.body.error.code, 'lint_failed')
  const codes1 = res1.body.error.issues.map((i: { code: string }) => i.code)
  assert.ok(codes1.includes('missing_when'))
  assert.ok(codes1.includes('missing_tags'))

  // 2. 超过 150 行上限
  const longBody = Array.from({ length: MAX_ENTRY_LINES + 5 }, (_, idx) => `- 第 ${idx + 1} 行`).join('\n')
  const tooLong = serializeEntry({
    title: '超长词条',
    when: '测试行数上限',
    tags: ['role:dev'],
    body: longBody,
  })
  await requestJson('/api/entry', {
    method: 'PUT',
    body: JSON.stringify({ path: 'pitfalls/broken.md', content: tooLong }),
  })

  const res2 = await requestJson('/api/changes/approve', {
    method: 'POST',
    body: JSON.stringify({ path: 'pitfalls/broken.md' }),
  })
  assert.equal(res2.status, 422)
  assert.equal(res2.body.error.issues[0].code, 'too_long')

  // Discard 丢弃未跟踪坏文件后应从工作区彻底清除
  const discard = await requestJson('/api/changes/discard', {
    method: 'POST',
    body: JSON.stringify({ path: 'pitfalls/broken.md' }),
  })
  assert.equal(discard.status, 200)

  const checkGone = await requestJson('/api/entry?path=pitfalls/broken.md')
  assert.equal(checkGone.status, 404)
})

test('修改已入库词条时：HEAD 保持旧版服务，Discard 可一键回退到 HEAD', async () => {
  const modified = serializeEntry({
    title: 'nm105 网关运维与 dae 热加载规程',
    when: '涉及 nm105 登录、dae 路由规则修改或热加载时必读',
    tags: ['project:ursi-flow', 'device:nm105', 'role:netops'],
    body: '## 关键路径\n- 未经审核的临时改动端口 9999',
  })

  const putMod = await requestJson('/api/entry', {
    method: 'PUT',
    body: JSON.stringify({ path: 'devices/nm105.md', content: modified }),
  })
  assert.equal(putMod.status, 200)
  assert.equal(putMod.body.working.status, 'M')
  assert.match(putMod.body.working.diff, /\+.*9999/)

  // Router 读取 /api/docs 仍拿到 HEAD 中的稳定旧版，不含 9999
  const headRead = await requestJson('/api/docs?paths=devices/nm105.md')
  assert.doesNotMatch(headRead.body.docs[0].body, /9999/)
  assert.match(headRead.body.docs[0].body, /config\.dae/)

  // Discard 后恢复干净状态
  const disc = await requestJson('/api/changes/discard', {
    method: 'POST',
    body: JSON.stringify({ path: 'devices/nm105.md' }),
  })
  assert.equal(disc.status, 200)

  const detailAfter = await requestJson('/api/entry?path=devices/nm105.md')
  assert.equal(detailAfter.body.working, null)
  assert.equal(detailAfter.body.commits.length, 1)
})

test('体系长文（article）支持突破 150 行上限、提取章节大纲并支持 #章节 精确切片读取', async () => {
  // 1. 没有 ## 标题的 article 会被门禁拦截（article_missing_sections）
  const noSectionArticle = serializeEntry({
    kind: 'article',
    title: '无分节长文',
    when: '测试无章节拦截',
    tags: ['project:ursi-flow'],
    body: '只有一段长文字，没有任何二级标题。',
  })
  await requestJson('/api/entry', {
    method: 'PUT',
    body: JSON.stringify({ path: 'netops/bad-article.md', content: noSectionArticle }),
  })
  const badApprove = await requestJson('/api/changes/approve', {
    method: 'POST',
    body: JSON.stringify({ path: 'netops/bad-article.md' }),
  })
  assert.equal(badApprove.status, 422)
  assert.equal(badApprove.body.error.issues[0].code, 'article_missing_sections')
  await requestJson('/api/changes/discard', {
    method: 'POST',
    body: JSON.stringify({ path: 'netops/bad-article.md' }),
  })

  // 2. 合法的 210 行体系长文（3 个 ## 章节，每节 65 行，且含代码块内伪标题干扰）可正常入库
  const makeLines = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => `- ${prefix} 要点 ${i + 1}`).join('\n')

  const validArticle = serializeEntry({
    kind: 'article',
    title: '网关流量分流原理与链路设计',
    when: '需要理解网关整体分流架构或评估规则改动影响时必读',
    tags: ['project:ursi-flow', 'role:netops'],
    body: [
      '本文定义网关分流的顶层设计边界与不可违背约束。',
      '',
      '## 核心设计取舍',
      makeLines('取舍', 65),
      '```bash',
      '## 代码块里的注释不应被误识为章节',
      'dae reload',
      '```',
      '',
      '## DNS 防污染机制',
      '### 上游分流策略',
      makeLines('DNS', 65),
      '',
      '## 常见架构反模式',
      makeLines('反模式', 65),
    ].join('\n'),
  })

  const indexDoc = serializeEntry({
    kind: 'article',
    title: '内网网关专题总纲',
    when: '网关体系入口导读',
    tags: ['project:ursi-flow', 'role:netops'],
    body: '## 专题全局导航\n- 原理见 `01-architecture.md`',
  })

  const putArt = await requestJson('/api/entry', {
    method: 'PUT',
    body: JSON.stringify({
      path: 'netops/01-architecture.md',
      content: validArticle,
      commit: true,
    }),
  })
  assert.equal(putArt.status, 200)
  assert.equal(putArt.body.head.kind, 'article')
  assert.ok(putArt.body.head.lineCount > 180)
  assert.deepEqual(
    putArt.body.head.sections.map((s: { heading: string }) => s.heading),
    ['核心设计取舍', 'DNS 防污染机制', '常见架构反模式'],
  )

  const putIdx = await requestJson('/api/entry', {
    method: 'PUT',
    body: JSON.stringify({
      path: 'netops/INDEX.md',
      content: indexDoc,
      commit: true,
    }),
  })
  assert.equal(putIdx.status, 200)
  assert.equal(putIdx.body.head.isIndex, true)

  // 3. /api/catalog 支持 kind=article 过滤、INDEX.md 优先排序，并暴露章节大纲
  const catArt = await requestJson('/api/catalog?kind=article&prefix=netops/')
  assert.equal(catArt.body.total, 2)
  assert.equal(catArt.body.entries[0].path, 'netops/INDEX.md')
  assert.equal(catArt.body.entries[0].isIndex, true)
  assert.deepEqual(
    catArt.body.entries[1].sections[1].subheadings,
    ['上游分流策略'],
  )

  // 4. /api/docs 支持 path.md#章节名 按节精确切片（带导言，不含其它无关章节）
  const slicedRes = await requestJson(
    `/api/docs?path=${encodeURIComponent('netops/01-architecture.md#DNS 防污染机制')}&path=${encodeURIComponent('netops/01-architecture.md#不存在的章节')}`,
  )
  assert.equal(slicedRes.status, 200)
  assert.equal(slicedRes.body.docs.length, 1)
  const slicedDoc = slicedRes.body.docs[0]
  assert.equal(slicedDoc.slicedSection, 'DNS 防污染机制')
  assert.match(slicedDoc.body, /顶层设计边界/)
  assert.match(slicedDoc.body, /## DNS 防污染机制/)
  assert.match(slicedDoc.body, /### 上游分流策略/)
  assert.doesNotMatch(slicedDoc.body, /## 常见架构反模式/)
  assert.deepEqual(slicedRes.body.missing, ['netops/01-architecture.md#不存在的章节'])
  // 5. /api/search 极简单一检索接口抽象：无需固定三维标签，传入自由 query 自动召回长文对应章节切片或词条全文
  const searchRes = await requestJson(`/api/search?q=${encodeURIComponent('nm105 DNS 上游分流')}&limit=5`)
  assert.equal(searchRes.status, 200)
  assert.ok(searchRes.body.total >= 2)
  const refs = searchRes.body.snippets.map((s: { ref: string }) => s.ref)
  assert.ok(refs.includes('devices/nm105.md'))
  assert.ok(refs.includes('netops/01-architecture.md#DNS 防污染机制'))
  const dnsSnippet = searchRes.body.snippets.find(
    (s: { ref: string }) => s.ref === 'netops/01-architecture.md#DNS 防污染机制',
  )
  assert.equal(dnsSnippet.slicedSection, 'DNS 防污染机制')
  assert.match(dnsSnippet.content, /### 上游分流策略/)
  assert.doesNotMatch(dnsSnippet.content, /## 常见架构反模式/)
})

test('路径安全防护：拒绝 .. 越界、.git 访问与符号链接逃逸', async () => {
  const traversal = await requestJson('/api/entry', {
    method: 'PUT',
    body: JSON.stringify({ path: '../escape.md', content: 'bad' }),
  })
  assert.equal(traversal.status, 400)

  const gitInternal = await requestJson('/api/entry?path=.git/config.md')
  assert.equal(gitInternal.status, 400)

  const linkPath = path.join(kbDir, 'symlink-outside.md')
  symlinkSync(outsideFile, linkPath)
  const symlinkRead = await requestJson('/api/entry?path=symlink-outside.md')
  assert.equal(symlinkRead.status, 400)
  rmSync(linkPath, { force: true })
})

test('知识库根目录自动生成 AGENTS.md 维护规范，且不进入待审列表或条目接口', async () => {
  const agentsPath = path.join(kbDir, 'AGENTS.md')
  assert.equal(existsSync(agentsPath), true)
  const content = readFileSync(agentsPath, 'utf8')
  assert.match(content, /严禁执行 `git add` 或 `git commit`/)
  assert.match(content, /kind: card/)
  assert.match(content, /kind: article/)

  const overview = await requestJson('/api/overview')
  assert.equal(overview.status, 200)
  assert.equal(
    overview.body.pendingChanges.some((c: { path: string }) => c.path.toUpperCase() === 'AGENTS.MD'),
    false,
  )
  assert.equal(
    overview.body.headEntries.some((c: { path: string }) => c.path.toUpperCase() === 'AGENTS.MD'),
    false,
  )

  const entryRead = await requestJson('/api/entry?path=AGENTS.md')
  assert.equal(entryRead.status, 400)

  // 根目录 README.md 与 .github 等隐藏目录也应作为仓库元文件排除，不进入待审或条目接口
  writeFileSync(path.join(kbDir, 'README.md'), '# My KB Repo\n', 'utf8')
  mkdirSync(path.join(kbDir, '.github', 'workflows'), { recursive: true })
  writeFileSync(path.join(kbDir, '.github', 'workflows', 'notes.md'), '# CI\n', 'utf8')

  const overviewAfterMeta = await requestJson('/api/overview')
  assert.equal(overviewAfterMeta.status, 200)
  assert.equal(
    overviewAfterMeta.body.pendingChanges.some(
      (c: { path: string }) => c.path.toUpperCase() === 'README.MD' || c.path.startsWith('.github/'),
    ),
    false,
  )

  const readmeRead = await requestJson('/api/entry?path=README.md')
  assert.equal(readmeRead.status, 400)
  const hiddenRead = await requestJson('/api/entry?path=.github/workflows/notes.md')
  assert.equal(hiddenRead.status, 400)
})
