import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import {
  buildCardFilename,
  buildInitialNurseryCard,
  NURSERY_FILENAME,
  serializeKnowledgeCard,
  serializeStructureCard,
} from '../src/card-parser.ts'
import { createKbConfigStore } from '../src/config.ts'
import { buildKbAgentsMd, KbRepository } from '../src/git-repo.ts'
import { createKbServer } from '../src/server.ts'

function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return 0
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  )
  return sortedValues[idx]!
}

const DOMAINS = [
  ['透明网关', 'FakeIP', 'TPROXY', '策略路由'],
  ['位置契约', 'URI规范', '设备映射', '路径边界'],
  ['无状态推进', '快照恢复', '执行回执', '确认门禁'],
  ['资源引擎', '多路复用', '二进制帧', '远端通道'],
  ['会话索引', '尾端流式', '按需解码', '窗口筛选'],
  ['卡片检索', '倒排索引', '引文溯源', '分叉判据'],
  ['沙箱编排', '镜像装配', '工作卷隔离', '网关端点'],
  ['代理分流', '域名嗅探', '连接回放', '上游缓存'],
  ['组合接线', '命令注入', '外壳选中', '控制面板'],
  ['待办跟踪', '周期统计', '看板流转', '工单闭环'],
] as const

/**
 * 构建真实 1,000 张卡片规模的本地 Git 版本库：
 * - 10 棵根结构卡（S1..S10）+ 69 张二级/三级子结构卡（S11..S79）+ S0 苗圃 = 80 张结构卡
 * - 820 张主知识卡（1..820）+ 100 张同源孪生续卡（1a..100a）= 920 张知识卡
 * - 合计 1,000 张合规独立 Markdown 卡片（含 SVG 矢量图与跨树 refs 引文网）
 */
function seedThousandCardRepo(kbDir: string): void {
  execFileSync('git', ['init', '-b', 'main', kbDir], { stdio: 'ignore' })
  execFileSync('git', ['-C', kbDir, 'config', 'user.name', 'perf-gate'], { stdio: 'ignore' })
  execFileSync('git', ['-C', kbDir, 'config', 'user.email', 'perf@ursi.local'], { stdio: 'ignore' })

  writeFileSync(path.join(kbDir, 'AGENTS.md'), buildKbAgentsMd('kb'), 'utf8')
  writeFileSync(path.join(kbDir, NURSERY_FILENAME), buildInitialNurseryCard('2026-12-01'), 'utf8')

  const svgBlock = `<svg viewBox="0 0 320 64" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="8" width="90" height="40" stroke="#171717" fill="none"/><text x="20" y="32">拓扑链路验证</text></svg>`

  // 1. 生成 820 张主知识卡 + 100 张孪生续卡（共 920 张知识卡）
  for (let i = 1; i <= 820; i += 1) {
    const dom = DOMAINS[i % DOMAINS.length]!
    const id = String(i)
    const title = `${dom[0]}机制${i}`
    const refs: string[] = []
    if (i > 1) refs.push(String(Math.max(1, i - 1)))
    if (i > 25) refs.push(String((i % 20) + 1))
    const uniqueRefs = [...new Set(refs)].filter((r) => r !== id)

    const content = [
      `在${dom[0]}场景的第 ${i} 号实证单元中，围绕 ${dom[1]} 与 ${dom[2]} 的协同边界，系统必须在冷启动条件下保持纯函数契约的确定性输出，避免隐式全局状态导致跨节点结果不一致。`,
      `当检测到关键指标偏离基线阈值时，调用方依据 ${dom[3]} 的回执判据立即执行局部降级与幂等重试，确保单次异常不会级联放大至整个上游链路，同时保留完备的输入快照供事后核验。`,
      `经过多轮压测验证，该原子策略在保持低开销的同时消除了竞态窗口，适合作为同类问题域下的标准参考判据。`,
      i % 5 === 0 ? svgBlock : '',
    ]
      .filter(Boolean)
      .join('\n\n')

    const filename = buildCardFilename(id, title)
    writeFileSync(
      path.join(kbDir, filename),
      serializeKnowledgeCard({
        id,
        title,
        cues: [dom[1], dom[2], `anchor_${i}`],
        refs: uniqueRefs,
        created: '2026-12-01',
        content,
      }),
      'utf8',
    )

    if (i <= 100) {
      const twinId = `${i}a`
      const twinTitle = `${dom[1]}续篇${i}`
      const twinContent = [
        `承接主卡关于${dom[0]}的核心论断，本续篇专门补充极端高并发抖动窗口下 ${dom[2]} 的尾延迟收敛表现与边界反例处理方案。`,
        `当瞬时突发请求击穿常规缓冲水位时，限流器优先丢弃已超时的陈旧上下文任务，把有限计算配额集中留给仍在有效期内的活跃请求，防止队列积压引发雪崩效应并保障核心路径稳定恢复。`,
        `生产回放表明，启用该边界保护后尾延迟毛刺在两个心跳周期内即可平复，无需人工介入重启进程。`,
      ].join('')
      writeFileSync(
        path.join(kbDir, buildCardFilename(twinId, twinTitle)),
        serializeKnowledgeCard({
          id: twinId,
          title: twinTitle,
          cues: [`twin_${i}`, dom[3]],
          refs: [id],
          created: '2026-12-01',
          content: twinContent,
        }),
        'utf8',
      )
    }
  }

  // 2. 生成 S1..S79 共 79 张常规结构卡（S1..S10 为根结构卡，统摄 S11..S79，S11..S79 完整挂载全部 820 张主知识卡）
  // 将 1..820 均匀挂入 S11..S79（共 69 张结构卡，每张包含 2 个分叉端口）
  const leafStructCount = 69 // S11 .. S79
  const buckets: Array<string[]> = Array.from({ length: leafStructCount }, () => [])
  for (let i = 1; i <= 820; i += 1) {
    buckets[(i - 1) % leafStructCount]!.push(String(i))
  }

  for (let idx = 0; idx < leafStructCount; idx += 1) {
    const sNum = 11 + idx
    const sId = `S${sNum}`
    const dom = DOMAINS[idx % DOMAINS.length]!
    const title = `${dom[0]}分流${sNum}`
    const assigned = buckets[idx]!
    const mid = Math.ceil(assigned.length / 2)
    const left = assigned.slice(0, mid)
    const right = assigned.slice(mid)

    const commonContent = [
      `本结构单元聚合${dom[0]}方向下围绕 ${dom[1]} 与 ${dom[2]} 的一组核心机制卡片，它们的共同前提是在不引入中心化状态服务的约束下实现可验证的资源定位与故障隔离。`,
      `尽管各卡片共享同一套契约边界，但在控制面路由计算与数据面执行路径上分化出两条互补的技术取舍路线，阅读时应根据瓶颈位于寻址开销还是吞吐损耗选择对应分叉深入。`,
      `当任一分叉下的独立知识组持续增长并浮现次级共性时，可继续向下抽枝分裂以维持浅层正交导航结构。`,
    ].join('')

    writeFileSync(
      path.join(kbDir, buildCardFilename(sId, title)),
      serializeStructureCard({
        id: sId,
        title,
        cues: [dom[0], dom[1]],
        created: '2026-12-01',
        content: commonContent,
        ports: [
          {
            name: `${dom[1]}控制面切面`,
            entries: left.map((cid) => ({
              targetId: cid,
              reason: `针对 ${dom[1]} 第 ${cid} 号边界提供无状态控制面判据`,
            })),
          },
          {
            name: `${dom[2]}数据面切面`,
            entries: right.map((cid) => ({
              targetId: cid,
              reason: `针对 ${dom[2]} 第 ${cid} 号场景消解高负载转发损耗`,
            })),
          },
        ],
      }),
      'utf8',
    )
  }

  // S1..S10 根结构卡统摄 S11..S79
  for (let r = 1; r <= 10; r += 1) {
    const sId = `S${r}`
    const dom = DOMAINS[r - 1]!
    const title = `${dom[0]}总纲${r}`
    const childIds: string[] = []
    for (let sNum = 11; sNum <= 79; sNum += 1) {
      if ((sNum - 11) % 10 === r - 1) {
        childIds.push(`S${sNum}`)
      }
    }
    const mid = Math.ceil(childIds.length / 2)
    const commonContent = [
      `${dom[0]}领域顶层共性思考：系统内涉及 ${dom[1]}、${dom[2]} 与 ${dom[3]} 的所有工程决策，均服务于单一职责边界与可回放状态演进这一核心公理。`,
      `本层按照架构职责的正交性，将下属子结构卡划分为静态契约建模与动态运行态调度两条主干方向，帮助冷启动 Agent 在两步之内锁定具体专题簇而不陷入细节海洋。`,
      `跨领域的横向演进依赖通过知识卡元信息中的有效参考链连接，从而保持顶层结构森林的干净与稳定。`,
    ].join('')

    writeFileSync(
      path.join(kbDir, buildCardFilename(sId, title)),
      serializeStructureCard({
        id: sId,
        title,
        cues: [dom[0], dom[3]],
        created: '2026-12-01',
        content: commonContent,
        ports: [
          {
            name: '静态契约与寻址分支',
            entries: childIds.slice(0, mid).map((cid) => ({
              targetId: cid,
              reason: `收敛 ${dom[0]} 在静态身份与协议边界上的子簇 ${cid}`,
            })),
          },
          {
            name: '动态运行与容错分支',
            entries: childIds.slice(mid).map((cid) => ({
              targetId: cid,
              reason: `收敛 ${dom[0]} 在运行期降级与吞吐调度上的子簇 ${cid}`,
            })),
          },
        ],
      }),
      'utf8',
    )
  }

  execFileSync('git', ['-C', kbDir, 'add', '-A'], { stdio: 'ignore' })
  execFileSync('git', ['-C', kbDir, 'commit', '-m', 'perf: seed 1000 valid cards'], {
    stdio: 'ignore',
  })
}

test('千卡规模（1,000 张卡片）关键功能性能门禁校验', async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'kb-perf-gate-'))
  const kbDir = path.join(tmpRoot, 'kb')
  const stateDir = path.join(tmpRoot, 'state')

  try {
    seedThousandCardRepo(kbDir)
    const configStore = createKbConfigStore({ stateDir, defaultHomeInput: kbDir })
    const repo = new KbRepository({ stateDir })

    // 门禁 1：1,000 张卡片 Git HEAD 冷加载 + 图关系构建 + 倒排 BM25 建索引 <= 500ms
    const tColdStart = performance.now()
    const overview = await repo.getOverview(kbDir, `file://${kbDir}`)
    const coldMs = performance.now() - tColdStart

    assert.equal(overview.cards.length, 1000, '基线应精确加载全部 1,000 张卡片')
    assert.equal(overview.stats.knowledgeMainCount, 820)
    assert.equal(overview.stats.knowledgeTwinCount, 100)
    assert.equal(overview.stats.structureCount, 79) // S1..S79（不含 S0）
    assert.ok(
      coldMs <= 500,
      `[性能门禁失败] 1,000 卡冷启动建索引耗时 ${coldMs.toFixed(2)}ms，超出 500ms 上限`,
    )

    // 门禁 2：热基线缓存命中读取概览与结构森林 P95 <= 15ms
    const warmSamples: number[] = []
    for (let i = 0; i < 30; i += 1) {
      const t0 = performance.now()
      await repo.getForest(kbDir)
      warmSamples.push(performance.now() - t0)
    }
    warmSamples.sort((a, b) => a - b)
    const warmP95 = percentile(warmSamples, 95)
    assert.ok(
      warmP95 <= 15,
      `[性能门禁失败] 热基线森林读取 P95 为 ${warmP95.toFixed(2)}ms，超出 15ms 上限`,
    )

    // 门禁 3：1,000 卡多域加权 BM25 + 孪生/结构/引文脉络组装（100 次查询 P95 <= 15ms，均值 <= 5ms）
    const queries = [
      'FakeIP 策略路由 无状态',
      'anchor_512 容错降级',
      '拓扑链路验证 TPROXY',
      '二进制帧 远端通道 多路复用',
      'twin_42 尾延迟收敛 雪崩',
      '位置契约 URI规范 路径边界',
      '快照恢复 确认门禁 执行回执',
      '倒排索引 引文溯源 分叉判据',
      '沙箱编排 工作卷隔离 网关端点',
      '域名嗅探 连接回放 上游缓存',
    ]
    const searchSamples: number[] = []
    for (let i = 0; i < 100; i += 1) {
      const q = queries[i % queries.length]!
      const t0 = performance.now()
      const res = await repo.search(kbDir, q, 6)
      searchSamples.push(performance.now() - t0)
      assert.ok(res.snippets.length > 0, `查询 "${q}" 应命中相关卡片`)
    }
    searchSamples.sort((a, b) => a - b)
    const searchP95 = percentile(searchSamples, 95)
    const searchAvg = searchSamples.reduce((a, b) => a + b, 0) / searchSamples.length
    assert.ok(
      searchP95 <= 15,
      `[性能门禁失败] 1,000 卡 BM25 检索 P95 为 ${searchP95.toFixed(2)}ms，超出 15ms 上限`,
    )
    assert.ok(
      searchAvg <= 5,
      `[性能门禁失败] 1,000 卡 BM25 检索均值 ${searchAvg.toFixed(2)}ms，超出 5ms 上限`,
    )

    // 门禁 4：1,000 卡规模下单次新草稿提交 + 全库五项不变量门禁校验（含 DAG 环检测与覆盖率扫描）<= 50ms
    const tLint0 = performance.now()
    const draft = await repo.createDraft(kbDir, {
      action: 'create_knowledge',
      title: '压测新增探针卡',
      cues: ['PerfGate'],
      refs: ['1', '42a'],
      content: [
        '在千卡规模基准仓库上验证单次草稿模拟与全库五项门禁校验的确定性延迟边界，确保随着卡片累积系统不会出现线性劣化阻塞把关体验。',
        '门禁在内存快照副本上一次遍历完成编号冲突检查、字数与单图统计、结构有向无环图检测以及主知识卡全覆盖不变量核验，避免重复磁盘读写。',
        '只有全部约束零误差满足时才允许生成正式提交，从而兼顾高频起草响应速度与已确认基线的结构完整性。',
      ].join(''),
      placements: [
        {
          structureId: 'S11',
          portName: 'FakeIP控制面切面',
          reason: '补充千卡规模下门禁校验的时间复杂度实证',
        },
      ],
    })
    const lintMs = performance.now() - tLint0
    assert.equal(draft.lintIssues.length, 0, `草稿应零误差通过门禁：${JSON.stringify(draft.lintIssues)}`)
    assert.ok(
      lintMs <= 50,
      `[性能门禁失败] 1,000 卡全量门禁模拟校验耗时 ${lintMs.toFixed(2)}ms，超出 50ms 上限`,
    )

    // 门禁 5：真实 HTTP Loopback 端到端 /api/search 与 /api/cards/:id 延迟（40 次请求 P95 <= 35ms）
    const { server } = createKbServer({ configStore, repo, stateDir })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      const httpSamples: number[] = []
      for (let i = 0; i < 40; i += 1) {
        const endpoint =
          i % 2 === 0
            ? `/api/search?q=${encodeURIComponent(queries[i % queries.length]!)}&limit=6`
            : `/api/cards/${(i * 17) % 800 + 1}`
        const t0 = performance.now()
        const res = await fetch(`${baseUrl}${endpoint}`)
        await res.json()
        httpSamples.push(performance.now() - t0)
        assert.equal(res.status, 200)
      }
      httpSamples.sort((a, b) => a - b)
      const httpP95 = percentile(httpSamples, 95)
      assert.ok(
        httpP95 <= 35,
        `[性能门禁失败] HTTP 端到端检索/读卡 P95 为 ${httpP95.toFixed(2)}ms，超出 35ms 上限`,
      )

      console.log(
        `[perf-gate 通过] 1,000 卡冷启动=${coldMs.toFixed(1)}ms | 热森林P95=${warmP95.toFixed(2)}ms | BM25检索均值=${searchAvg.toFixed(2)}ms (P95=${searchP95.toFixed(2)}ms) | 全库门禁校验=${lintMs.toFixed(2)}ms | HTTP端到端P95=${httpP95.toFixed(2)}ms`,
      )
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})
