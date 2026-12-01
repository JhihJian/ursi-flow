import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createKbConfigStore } from '../src/config.ts'
import { KbRepository } from '../src/git-repo.ts'
import { createKbServer } from '../src/server.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIST = path.resolve(HERE, '../../web/dist')

function findBrowserExecutable(): string | undefined {
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

const VALID_PROSE_1 =
  '在透明代理网关架构中，客户端发起 DNS 请求时若直接等待远端上游解析，往往会引入显著的首包延迟并暴露明文域名特征。控制面通过立即返回 198.18.0.0/15 保留地址池内的虚拟地址并维护双向内存映射表，使后续连接建链无需再次等待解析即可还原原始目标域名，将寻址与转发解耦为两个独立可控阶段。该机制消除了跨国链路上的二次往返开销，同时天然阻断了本地递归解析器的抢答污染，是无侵入透明分流体系的常见入口方案。'

const VALID_PROSE_1A =
  '承接主卡关于虚拟地址映射的讨论，当网关进程发生热重启或映射表按 LRU 淘汰时，操作系统或浏览器本地如果缓存了较长生命周期的旧虚拟地址，会导致后续数据包命中错误的域名映射甚至连接悬空。工程实践中必须强制将虚拟地址响应的 DNS TTL 压低至 1 到 5 秒，并在 TCP 或 TLS 握手建立瞬间结合报文载荷中的域名嗅探结果做二次交叉核验，一旦发现虚拟映射缺失即退回嗅探域名直连转发以保障高可用恢复。'

const VALID_PROSE_2 =
  '在 Linux 内核态数据面中，传统的端口重定向转发会强制改写数据包目的地址，不仅在连接跟踪表中产生高昂的 NAT 状态开销，而且难以原生承载无连接的 UDP 流量。采用策略路由配合 IP_TRANSPARENT 透明套接字，可在完全不篡改原始源目五元组的前提下在用户态直接接收与回源转发 TCP 及 UDP 报文，显著降低网关在高并发场景下的内核内存占用，同时让上层审计组件能够直接读取真实目标地址与端口。'

const VALID_STRUCT_PROSE =
  '透明代理流量拦截与还原体系的核心共性，是在零客户端显式代理配置的前提下无感接管网络报文，并在用户态准确无损地恢复应用层真实访问目标。围绕这一共同目标，系统在架构设计上分化出控制面地址欺骗映射与数据面内核态透明劫持两条互补路径：前者在解析阶段提前介入以换取零等待寻址，后者在传输阶段保留原始五元组以换取全协议透明穿透，实际部署时需权衡客户端缓存副作用与内核策略路由维护成本。'

test('浏览器界面端到端用户闭环：起草拦截→修好入盒→SVG豁免→孪生续卡→refs引文→苗圃提炼S1→BM25检索跳转', async (t) => {
  if (!existsSync(path.join(WEB_DIST, 'index.html'))) {
    t.skip('web/dist 尚未构建，跳过浏览器 E2E 测试')
    return
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'kb-ui-e2e-'))
  const kbDir = path.join(tmpRoot, 'kb')
  const stateDir = path.join(tmpRoot, 'state')
  const screenshotDir = process.env.KB_E2E_SCREENSHOT_DIR

  const configStore = createKbConfigStore({ stateDir, defaultHomeInput: kbDir })
  const repo = new KbRepository({ stateDir })
  await repo.ensureRepo(kbDir, { bootstrapBaseline: true })

  const { server } = createKbServer({
    configStore,
    repo,
    stateDir,
    staticDir: WEB_DIST,
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`

  const executablePath = findBrowserExecutable()
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-gpu'],
  })

  const pageErrors: string[] = []
  const consoleErrors: string[] = []

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await context.newPage()
    page.on('pageerror', (err) => pageErrors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })

    // 1. 打开应用首页，验证自动加载冷启动苗圃 S0
    await page.goto(baseUrl, { waitUntil: 'networkidle' })
    await page.getByTestId('kb-card-view-S0').waitFor({ timeout: 5000 })

    // 2. 点击「+卡」起草第 1 张知识卡：先故意填违规内容验证前端字数计与服务端门禁拦截
    await page.getByTestId('kb-new-knowledge-btn').click()
    await page.getByTestId('kb-draft-title-input').fill('这个标题明显超过了九个字的硬性上限')
    await page.getByTestId('kb-draft-content-textarea').fill('正文只有十几个字太短了')
    await page.getByTestId('kb-save-draft-btn').click()

    await page.getByTestId('kb-lint-status-box').waitFor()
    const lintText = await page.getByTestId('kb-lint-status-box').innerText()
    assert.ok(lintText.includes('title_too_long'), '界面应展示标题超 9 字门禁错误')
    assert.ok(lintText.includes('content_too_short'), '界面应展示正文不足 150 字门禁错误')
    assert.ok(lintText.includes('empty_port_reason'), '界面应展示缺少单行思考原因错误')
    assert.equal(
      await page.getByTestId('kb-approve-draft-btn').isDisabled(),
      true,
      '门禁未通过时 Approve 按钮必须处于禁用锁定状态',
    )

    // 3. 在同一草稿台修正标题、补齐 150-350 字正文、插入 1 张 SVG 示意图、填写单行原因，保存并 Approve 入盒
    await page.getByTestId('kb-draft-title-input').fill('虚拟地址映射反查')
    await page.getByTestId('kb-draft-cues-input').fill('FakeIP, 198.18.0.0/15')
    await page.getByTestId('kb-placement-0-reason').fill('用虚拟地址换无状态反查并加速首包建链')
    await page.getByTestId('kb-draft-content-textarea').fill(VALID_PROSE_1)
    await page.getByTestId('kb-insert-svg-btn').click()

    const wordCounterText = await page.getByTestId('kb-content-word-counter').innerText()
    assert.ok(wordCounterText.includes('SVG 1/1'), '实时字数计应识别 1 张豁免 SVG')

    await page.getByTestId('kb-save-draft-btn').click()
    await page
      .getByTestId('kb-lint-status-box')
      .filter({ hasText: '五项门禁校验全部通过' })
      .waitFor()
    assert.equal(await page.getByTestId('kb-approve-draft-btn').isDisabled(), false)

    await page.getByTestId('kb-approve-draft-btn').click()
    await page.getByTestId('kb-card-view-1').waitFor()
    assert.equal(await page.getByTestId('kb-svg-figure').count(), 1, '入盒卡片详情应渲染内联 SVG 矢量图')

    // 4. 在 #1 详情页点击「+ 同源孪生续卡」，创建 #1a 并验证不增加结构卡逻辑单元计数
    await page.getByTestId('kb-new-twin-btn').click()
    await page.getByTestId('kb-draft-title-input').fill('客户端缓存污染')
    await page.getByTestId('kb-draft-cues-input').fill('TTL, FakeIP缓存')
    await page.getByTestId('kb-draft-content-textarea').fill(VALID_PROSE_1A)
    await page.getByTestId('kb-save-draft-btn').click()
    await page.getByTestId('kb-approve-draft-btn').click()
    await page.getByTestId('kb-card-view-1a').waitFor()
    await page.getByTestId('kb-twins-bar').waitFor()

    // 5. 新建第 2 张主知识卡 #2，通过点击 refs 快捷胶囊有效参考 #1 与 #1a
    await page.getByTestId('kb-new-knowledge-btn').click()
    await page.getByTestId('kb-draft-title-input').fill('内核透明套接字')
    await page.getByTestId('kb-draft-cues-input').fill('TPROXY, IP_TRANSPARENT')
    await page.getByTestId('kb-ref-chip-1').click()
    await page.getByTestId('kb-ref-chip-1a').click()
    await page.getByTestId('kb-placement-0-reason').fill('数据面免 NAT 透明劫持保留原始五元组')
    await page.getByTestId('kb-draft-content-textarea').fill(VALID_PROSE_2)
    await page.getByTestId('kb-save-draft-btn').click()
    await page.getByTestId('kb-approve-draft-btn').click()
    await page.getByTestId('kb-card-view-2').waitFor()

    // 6. 跳回苗圃结构卡 S0：验证 #1(+1a) 与 #2 合计为 2 组逻辑单元（1a 未导致虚增），并点击「提炼新结构卡」演化出 S1
    await page.getByTestId('kb-placement-jump-S0').click()
    await page.getByTestId('kb-card-view-S0').waitFor()
    const unitText = await page.getByTestId('kb-structure-unit-count').innerText()
    assert.ok(unitText.includes('2 组'), `孪生卡应合并计数为 2 组逻辑单元，实际显示: ${unitText}`)

    await page.getByTestId('kb-split-port-btn-0').click()
    await page.getByTestId('kb-struct-title-0').fill('透明代理流量拦截')
    await page.getByTestId('kb-struct-content-0').fill(VALID_STRUCT_PROSE)
    await page.getByTestId('kb-struct-0-port-0-name').fill('控制面地址映射欺骗')
    await page.getByTestId('kb-struct-0-port-1-name').fill('数据面内核态透明劫持')
    await page.getByTestId('kb-save-draft-btn').click()
    await page
      .getByTestId('kb-lint-status-box')
      .filter({ hasText: '五项门禁校验全部通过' })
      .waitFor()
    await page.getByTestId('kb-approve-draft-btn').click()
    await page.getByTestId('kb-card-view-S1').waitFor()

    if (screenshotDir) {
      mkdirSync(screenshotDir, { recursive: true })
      await page.screenshot({ path: path.join(screenshotDir, '01-structure-card-s1.png') })
    }

    // 7. 通过顶部 BM25 搜索框检索 "TPROXY 五元组"，点击搜索结果跳到 #2，再通过 refs 跳到 #1，验证 citedBy 反向链路
    await page.getByTestId('kb-search-input').fill('TPROXY 五元组')
    await page.getByTestId('kb-search-hit-2').waitFor()
    await page.getByTestId('kb-search-hit-2').click()
    await page.getByTestId('kb-card-view-2').waitFor()

    await page.getByTestId('kb-ref-link-1').click()
    await page.getByTestId('kb-card-view-1').waitFor()
    await page.getByTestId('kb-citedby-link-2').waitFor()

    if (screenshotDir) {
      await page.screenshot({ path: path.join(screenshotDir, '02-knowledge-card-1.png') })
    }

    // 8. 验证磁盘物理文件名严格遵循 {编号}-{标题}.md 平铺契约
    const filesOnDisk = readdirSync(kbDir)
    assert.ok(filesOnDisk.includes('1-虚拟地址映射反查.md'))
    assert.ok(filesOnDisk.includes('1a-客户端缓存污染.md'))
    assert.ok(filesOnDisk.includes('2-内核透明套接字.md'))
    assert.ok(filesOnDisk.includes('S1-透明代理流量拦截.md'))

    assert.deepEqual(pageErrors, [], `页面不应存在未捕获异常: ${pageErrors.join('; ')}`)
    assert.deepEqual(consoleErrors, [], `浏览器控制台不应存在错误: ${consoleErrors.join('; ')}`)
  } finally {
    await browser.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})
