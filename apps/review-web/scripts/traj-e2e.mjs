// 轨迹页首屏 e2e：量「点侧栏 → 第一张卡进 DOM」的真实时间。
// 用 MutationObserver 在页面里记时间，不用 playwright 的 waitForSelector（它对上万像素高的元素做
// visible 检查很慢，量出来的是它自己的开销）。
//
// 用法：node scripts/traj-e2e.mjs <baseUrl> <sessionId> <行文本前缀> <cwd>
// 需要 review-web 服务端在跑，侧栏能看到这个会话（脚本会点「全部」展开日期筛选）。
import { chromium } from 'playwright'

const [baseUrl, sessionId, label, cwd] = process.argv.slice(2)
if (!baseUrl || !sessionId || !label) {
  console.error('用法：node scripts/traj-e2e.mjs <baseUrl> <sessionId> <行文本前缀> <cwd>')
  process.exit(1)
}

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
const ranges = []
page.on('request', (r) => {
  const u = r.url()
  if (u.includes('/trajectory/range')) ranges.push(Number(new URL(u).searchParams.get('start')))
})

await page.addInitScript(() => {
  window.__t = {}
  window.__mark = (k) => { if (window.__t[k] === undefined) window.__t[k] = performance.now() }
  const obs = new MutationObserver(() => {
    if (document.querySelector('.reading-turn:not(.reading-turn-placeholder)')) window.__mark('turn')
    if (document.querySelector('.reading-turn [role="listitem"]:not(.reading-card-placeholder)')) window.__mark('card')
  })
  document.addEventListener('DOMContentLoaded', () => obs.observe(document.body, { childList: true, subtree: true }))
})

await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
await page.waitForSelector('.sb-row', { timeout: 15000 })
await page.getByRole('button', { name: '全部', exact: true }).click()
await page.waitForTimeout(400)
if (cwd) {
  const group = page.locator(`.sb-row.session-group[title*="${cwd}"]`).first()
  if (await group.count()) await group.click()
  await page.waitForTimeout(400)
}
const row = page.locator('.sb-row', { hasText: label.slice(0, 20) }).first()
if (!(await row.count())) throw new Error(`侧栏里找不到「${label}」`)
await page.evaluate(() => { window.__t.nav = performance.now() })
await row.click()
await page.waitForFunction(() => window.__t.card !== undefined, null, { timeout: 30000 })
await page.waitForFunction(() => window.__traj?.file === 'done', null, { timeout: 60000 }).catch(() => {})
await page.waitForTimeout(300)

const t = await page.evaluate(() => window.__t)
const heading = (await page.locator('.view-heading [role="status"]').textContent().catch(() => '?'))?.trim()
const turns = await page.locator('.reading-turn').count()
const placeholders = await page.locator('.reading-turn-placeholder').count()
const rel = (k) => (t[k] === undefined ? '?' : Math.round(t[k] - t.nav))
console.log(
  `${label.slice(0, 16).padEnd(16)} 点击→首个turn ${String(rel('turn')).padStart(4)}ms → 首张卡 ${String(rel('card')).padStart(4)}ms` +
    `  | 最终 ${turns} 个 turn（${placeholders} 个懒占位） "${heading}"  范围请求 ${ranges.length} 次，最小 start ${Math.min(...ranges)}`,
)
await browser.close()
