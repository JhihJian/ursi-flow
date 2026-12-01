import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { countCardWords } from '../src/card-parser.ts'
import { createKbConfigStore } from '../src/config.ts'
import { KbRepository } from '../src/git-repo.ts'
import { createKbServer } from '../src/server.ts'

/** 构造稳定落在 180~240 字区间的自包含测试卡片正文 */
function makeValidBody(topic: string, extra = ''): string {
  const text = [
    `围绕「${topic}」的核心机制：在无状态 Agent 协同环境里，每一次决策都应当依赖显式传递的契约与确定性事实，而非隐式共享的上下文记忆。`,
    `当输入条件发生变化时，系统首先核验前置边界是否成立，再按照最小状态原则计算输出并留下可追溯凭据，避免局部副作用扩散到相邻模块导致难以复现的状态漂移。`,
    `因此调用方只需读取当前卡片即可完整复原背景假设、关键判据与失效回退方式，无需翻阅冗长历史日志或外部数据库。${extra}`,
  ].join('')
  const wc = countCardWords(text).total
  assert.ok(wc >= 150 && wc <= 350, `测试辅助正文应落在 150..350 字区间，实际为 ${wc}`)
  return text
}

async function withTestServer(
  fn: (ctx: {
    baseUrl: string
    kbDir: string
    stateDir: string
    request: (
      p: string,
      init?: RequestInit,
    ) => Promise<{ status: number; body: Record<string, any> }>
  }) => Promise<void>,
  opts?: { bootstrapBaseline?: boolean },
) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'kb-box-test-'))
  const kbDir = path.join(tmpRoot, 'kb')
  const stateDir = path.join(tmpRoot, 'state')

  const configStore = createKbConfigStore({ stateDir, defaultHomeInput: kbDir })
  const repo = new KbRepository({ stateDir })
  if (opts?.bootstrapBaseline) {
    await repo.ensureRepo(kbDir, { bootstrapBaseline: true })
  }

  const { server } = createKbServer({ configStore, repo, stateDir })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`

  const request = async (p: string, init?: RequestInit) => {
    const res = await fetch(`${baseUrl}${p}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    })
    const body = (await res.json()) as Record<string, any>
    return { status: res.status, body }
  }

  try {
    await fn({ baseUrl, kbDir, stateDir, request })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(tmpRoot, { recursive: true, force: true })
  }
}

test('空库容错与 Git HEAD 严格读写隔离：未入盒草稿不污染检索与森林视图', async () => {
  await withTestServer(async ({ request, kbDir }) => {
    const emptyHealth = await request('/api/health')
    assert.equal(emptyHealth.status, 200)
    assert.equal(emptyHealth.body.headSha, null)

    const emptySearch = await request('/api/search?q=FakeIP')
    assert.equal(emptySearch.status, 200)
    assert.equal(emptySearch.body.total, 0)
    assert.deepEqual(emptySearch.body.snippets, [])

    const emptyForest = await request('/api/forest')
    assert.equal(emptyForest.status, 200)
    assert.deepEqual(emptyForest.body.roots, [])
    assert.equal(emptyForest.body.nursery, null)

    // 提交第 1 张知识卡草稿（尚未 Approve）
    const created = await request('/api/drafts', {
      method: 'POST',
      body: JSON.stringify({
        action: 'create_knowledge',
        title: '虚拟地址映射反查',
        cues: ['FakeIP', '198.18.0.0/15'],
        refs: [],
        content: makeValidBody('FakeIP 虚拟地址双向映射与 DNS 劫持'),
        placements: [
          {
            structureId: 'S0',
            portName: '待归拢前沿卡片',
            reason: '首次记录控制面虚拟 IP 映射原理与缓存边界',
          },
        ],
      }),
    })
    assert.equal(created.status, 201)
    assert.equal(created.body.draft.lintIssues.length, 0)

    // Approve 前：搜索与森林依然完全为空（严格读写隔离）
    const searchBeforeApprove = await request('/api/search?q=FakeIP')
    assert.equal(searchBeforeApprove.body.total, 0)

    // Approve 入盒：自动初始化 AGENTS.md + S0 苗圃，并原子分配编号 #1
    const draftId = created.body.draft.draftId as string
    const approved = await request(`/api/drafts/${draftId}/approve`, { method: 'POST' })
    assert.equal(approved.status, 200)
    assert.equal(approved.body.primaryId, '1')
    assert.ok(existsSync(path.join(kbDir, 'AGENTS.md')))
    assert.ok(existsSync(path.join(kbDir, 'S0-未分化前沿苗圃.md')))
    assert.ok(existsSync(path.join(kbDir, '1-虚拟地址映射反查.md')))

    // Approve 后：BM25 立即检索命中 #1
    const searchAfter = await request('/api/search?q=FakeIP')
    assert.equal(searchAfter.body.total, 1)
    assert.equal(searchAfter.body.snippets[0].id, '1')
    assert.equal(searchAfter.body.snippets[0].placements[0].structureId, 'S0')
  })
})

test('五项门禁拦截：标题超9字、字数越界、多张SVG、缺失原因、悬挂refs与结构成环均返回 422', async () => {
  await withTestServer(
    async ({ request }) => {
      // 1. 标题超 9 字 + 正文过短 + 2 张 SVG + 悬挂 refs + 空思考原因
      const svg = `<svg viewBox="0 0 100 30"><text x="10" y="20">节点拓扑标签</text></svg>`
      const badDraft = await request('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({
          action: 'create_knowledge',
          title: '这是一个明显超过九个字上限的违规标题',
          refs: ['999'],
          content: `正文太短但塞了两张图 ${svg} ${svg}`,
          placements: [{ structureId: 'S0', portName: '待归拢前沿卡片', reason: '' }],
        }),
      })
      assert.equal(badDraft.status, 201)
      const codes = badDraft.body.draft.lintIssues.map((i: any) => i.code)
      assert.ok(codes.includes('title_too_long'))
      assert.ok(codes.includes('content_too_short'))
      assert.ok(codes.includes('too_many_svgs'))
      assert.ok(codes.includes('dangling_ref'))
      assert.ok(codes.includes('empty_port_reason'))

      const rejected = await request(`/api/drafts/${badDraft.body.draft.draftId}/approve`, {
        method: 'POST',
      })
      assert.equal(rejected.status, 422)
      assert.equal(rejected.body.error.code, 'lint_failed')

      // 2. 修正为合规正文 + 单张大型 SVG（验证大型 SVG 完全不挤占 350 字上限）
      const largeSvg = `<svg viewBox="0 0 600 200">${'<rect x="1" y="2" width="10" height="10"/>'.repeat(40)}<text x="20" y="30">专属SVG检索锚点词</text></svg>`
      const fixed = await request(`/api/drafts/${badDraft.body.draft.draftId}`, {
        method: 'PUT',
        body: JSON.stringify({
          action: 'create_knowledge',
          title: '透明代理嗅探边界',
          cues: ['Sniffing', 'TLS'],
          refs: [],
          content: `${makeValidBody('TLS ClientHello 域名嗅探与回退')}\n\n${largeSvg}`,
          placements: [
            {
              structureId: 'S0',
              portName: '待归拢前沿卡片',
              reason: '界定无握手明文场景下的嗅探盲区',
            },
          ],
        }),
      })
      assert.equal(fixed.body.draft.lintIssues.length, 0)

      const okApprove = await request(`/api/drafts/${badDraft.body.draft.draftId}/approve`, {
        method: 'POST',
      })
      assert.equal(okApprove.status, 200)
      assert.equal(okApprove.body.primaryId, '1')

      // 验证 SVG 内部 <text> 标签文本可被 BM25 检索命中
      const svgHit = await request('/api/search?q=专属SVG检索锚点词')
      assert.equal(svgHit.body.total, 1)
      assert.equal(svgHit.body.snippets[0].id, '1')

      // 3. 验证结构卡循环嵌套（S1 -> S2 -> S1）被 DAG 门禁拦截
      const cycleDraft = await request('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({
          action: 'evolve_structure',
          structures: [
            {
              id: 'NEW',
              tempRef: '$S1',
              title: '循环结构甲',
              content: makeValidBody('循环结构甲共性思考'),
              ports: [
                { name: '分叉一', entries: [{ targetId: '$S2', reason: '指向结构乙' }] },
                { name: '分叉二', entries: [{ targetId: '1', reason: '挂载卡片一' }] },
              ],
            },
            {
              id: 'NEW',
              tempRef: '$S2',
              title: '循环结构乙',
              content: makeValidBody('循环结构乙共性思考'),
              ports: [
                { name: '分叉A', entries: [{ targetId: '$S1', reason: '反向指回结构甲成环' }] },
                { name: '分叉B', entries: [{ targetId: '1', reason: '挂载卡片一' }] },
              ],
            },
          ],
        }),
      })
      const cycleCodes = cycleDraft.body.draft.lintIssues.map((i: any) => i.code)
      assert.ok(cycleCodes.includes('structure_cycle'))
    },
    { bootstrapBaseline: true },
  )
})

test('孪生续卡、refs/citedBy 血缘链、结构抽枝演化与改标题重命名零断链闭环', async () => {
  await withTestServer(
    async ({ request, kbDir }) => {
      // 入盒知识卡 #1 与 #2（其中 #2 的 refs 有效参考 #1）
      const d1 = await request('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({
          action: 'create_knowledge',
          title: '虚拟地址映射反查',
          cues: ['FakeIP'],
          refs: [],
          content: makeValidBody('控制面虚拟地址池分配与反查核心机制'),
          placements: [{ structureId: 'S0', portName: '待归拢前沿卡片', reason: '控制面地址欺骗方案' }],
        }),
      })
      await request(`/api/drafts/${d1.body.draft.draftId}/approve`, { method: 'POST' })

      // 为 #1 添加同源孪生续卡 -> 自动分配 #1a，且 S0 逻辑单元数仍为 1！
      const d1Twin = await request('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({
          action: 'create_twin',
          mainId: '1',
          title: '客户端缓存污染',
          cues: ['TTL'],
          refs: ['1'],
          content: makeValidBody('FakeIP 在进程重启后引发客户端旧虚拟地址错配的恢复机制'),
        }),
      })
      const twinApprove = await request(`/api/drafts/${d1Twin.body.draft.draftId}/approve`, {
        method: 'POST',
      })
      assert.equal(twinApprove.status, 200)
      assert.equal(twinApprove.body.primaryId, '1a')

      const s0Before = await request('/api/cards/S0')
      assert.equal(
        s0Before.body.card.ports[0].unitCount,
        1,
        '孪生续卡 1a 不得增加结构卡端口的独立逻辑单元数',
      )

      // 入盒知识卡 #2，有效参考 1 与 1a
      const d2 = await request('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({
          action: 'create_knowledge',
          title: '内核透明套接字',
          cues: ['TPROXY'],
          refs: ['1', '1a'],
          content: makeValidBody('数据面利用 IP_TRANSPARENT 免除 NAT 地址改写的转发路径'),
          placements: [{ structureId: 'S0', portName: '待归拢前沿卡片', reason: '数据面透明拦截方案' }],
        }),
      })
      await request(`/api/drafts/${d2.body.draft.draftId}/approve`, { method: 'POST' })

      // 从 S0 苗圃收编提炼正式结构卡 S1（2 路差异分叉），清空 S0
      const evolve = await request('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({
          action: 'evolve_structure',
          note: '从苗圃提炼透明代理结构卡 S1',
          structures: [
            {
              id: 'NEW',
              tempRef: '$NEW_1',
              title: '透明代理流量拦截',
              cues: ['Gateway'],
              content: makeValidBody('透明代理拦截体系共性思考：在不侵入客户端代理配置的前提下接管流量并还原目标身份'),
              ports: [
                {
                  name: '控制面地址映射欺骗',
                  entries: [{ targetId: '1', reason: '以虚拟 IP 换取无状态反查，容忍短 TTL 约束' }],
                },
                {
                  name: '数据面内核态透明劫持',
                  entries: [{ targetId: '2', reason: '用策略路由与透明套接字保留原始五元组' }],
                },
              ],
            },
            {
              id: 'S0',
              title: '未分化前沿苗圃',
              content: '承接尚未分化出稳定共性与差异维度的前沿知识卡片。',
              ports: [{ name: '待归拢前沿卡片', entries: [] }],
            },
          ],
        }),
      })
      assert.equal(evolve.body.draft.lintIssues.length, 0)
      const evolveApprove = await request(`/api/drafts/${evolve.body.draft.draftId}/approve`, {
        method: 'POST',
      })
      assert.equal(evolveApprove.status, 200)
      assert.equal(evolveApprove.body.primaryId, 'S1')

      // 修改 #1 的标题，验证文件自动重命名且 S1 与 #2 的引用不断链
      const renameDraft = await request('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({
          action: 'update_card',
          targetId: '1',
          title: 'FakeIP映射反查',
        }),
      })
      const renameRes = await request(`/api/drafts/${renameDraft.body.draft.draftId}/approve`, {
        method: 'POST',
      })
      assert.equal(renameRes.status, 200)
      const diskFiles = readdirSync(kbDir)
      assert.ok(diskFiles.includes('1-FakeIP映射反查.md'))
      assert.ok(!diskFiles.includes('1-虚拟地址映射反查.md'))

      // 检查 #1 的详情：twins 含 1 与 1a，citedBy 含 1a 与 2，placements 指向 S1
      const c1 = await request('/api/cards/1')
      assert.equal(c1.body.card.title, 'FakeIP映射反查')
      assert.deepEqual(
        c1.body.card.twins.map((t: any) => t.id),
        ['1', '1a'],
      )
      assert.deepEqual(
        c1.body.card.citedBy.map((c: any) => c.id),
        ['1a', '2'],
      )
      assert.equal(c1.body.card.placements[0].structureId, 'S1')

      // 验证被引用的卡片 #1 禁止直接删除
      const delBlocked = await request('/api/cards/1', { method: 'DELETE' })
      assert.equal(delBlocked.status, 422)

      // 验证 @ursi/entity 查询留痕契约
      const entityQuery = await request('/api/entity/query', {
        method: 'POST',
        body: JSON.stringify({
          caller: 'entity://router/object/ticket/t_001',
          query: 'TPROXY 透明套接字',
          limit: 4,
        }),
      })
      assert.equal(entityQuery.status, 200)
      assert.equal(entityQuery.body.entityType, 'item')
      assert.equal(entityQuery.body.data.snippets[0].id, '2')

      const resolved = await request('/api/entity/resolve', {
        method: 'POST',
        body: JSON.stringify({ uris: [entityQuery.body.entity] }),
      })
      assert.equal(resolved.body.cards.length, 1)
    },
    { bootstrapBaseline: true },
  )
})
