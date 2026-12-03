import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { chromium } from '/data/dev/ursi-flow/node_modules/playwright/index.mjs'

const VITE_PORT = 4181

function sseResponse(res, { text, toolCalls }) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
  })

  if (text) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
  }
  if (toolCalls) {
    const deltas = toolCalls.map((tc, index) => ({
      index,
      id: tc.id,
      function: {
        name: tc.name,
        arguments: JSON.stringify(tc.args),
      },
    }))
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: deltas } }] })}\n\n`)
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

let llmTurn = 0
let lastSystemPrompt = ''

const mockLlmServer = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    })
    res.end()
    return
  }

  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const sys = body.messages?.find((m) => m.role === 'system')
      if (sys) lastSystemPrompt = sys.content

      llmTurn += 1
      if (llmTurn === 1) {
        return sseResponse(res, {
          toolCalls: [{ id: 't1', name: 'snapshot', args: { scope: 'main' } }],
        })
      }
      if (llmTurn === 2) {
        const lastTool = body.messages[body.messages.length - 1]
        const text = JSON.parse(lastTool.content).text
        const createBtnRef = text.match(/button "新建卡片" \[ref=(r\d+)\]/)?.[1]
        assert.ok(createBtnRef, `Expected 新建卡片 ref in:\n${text}`)
        return sseResponse(res, {
          toolCalls: [{ id: 't2', name: 'click', args: { ref: createBtnRef } }],
        })
      }
      if (llmTurn === 3) {
        return sseResponse(res, {
          toolCalls: [{ id: 't3', name: 'snapshot', args: { scope: 'dialog' } }],
        })
      }
      if (llmTurn === 4) {
        const lastTool = body.messages[body.messages.length - 1]
        const text = JSON.parse(lastTool.content).text
        const titleRef = text.match(/textbox "卡片标题" \[ref=(r\d+)\]/)?.[1]
        const bodyRef = text.match(/textbox "卡片正文" \[ref=(r\d+)\]/)?.[1]
        assert.ok(titleRef && bodyRef, `Expected form refs in:\n${text}`)
        return sseResponse(res, {
          toolCalls: [
            { id: 't4', name: 'fill', args: { ref: titleRef, value: '页表硬件预取' } },
            { id: 't5', name: 'fill', args: { ref: bodyRef, value: '通过预取降低 TLB miss 开销。' } },
            { id: 't6', name: 'dispatch', args: { action: 'kb.ping', args: { card: 'new' } } },
          ],
        })
      }
      return sseResponse(res, {
        text: '已为你预填好卡片标题和正文，请核对后点击「创建卡片」。',
      })
    })
    return
  }

  res.writeHead(404)
  res.end()
})

await new Promise((resolve) => mockLlmServer.listen(0, '127.0.0.1', resolve))
const MOCK_LLM_PORT = mockLlmServer.address().port

const vite = spawn('npx', ['vite', '--port', String(VITE_PORT), '--strictPort'], {
  cwd: '/data/dev/ursi-flow/apps/assistant-web/web',
  stdio: ['ignore', 'pipe', 'pipe'],
})

await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('vite start timeout')), 15000)
  vite.stdout.on('data', (chunk) => {
    if (chunk.toString().includes(String(VITE_PORT))) {
      clearTimeout(timer)
      resolve()
    }
  })
})

let browser
try {
  browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })

  await page.goto(`http://localhost:${VITE_PORT}/`)

  // 1. 验证已自动加载 kb-web 技能
  await page.getByText('已加载 kb-web (1 技能)').waitFor()

  // 2. 配置本地 Mock LLM 地址（无需服务端配置文件）
  await page.getByRole('button', { name: '模型设置' }).click()
  await page.getByLabel('接口地址').fill(`http://127.0.0.1:${MOCK_LLM_PORT}/v1`)
  await page.getByRole('button', { name: '保存配置' }).click()

  // 3. 发送对话指令，触发 Web Worker 内 Agent + 浏览器工具闭环
  await page.getByLabel('助理输入框').fill('帮我新建一张关于页表预取的知识卡')
  await page.getByRole('button', { name: '发送' }).click()

  // 4. 验证确认门禁弹窗出现，点击「允许执行」放行 dispatch
  await page.getByRole('alertdialog', { name: '确认执行操作' }).waitFor()
  await page.getByRole('button', { name: '允许执行' }).click()

  // 5. 验证助理回复完成，且页面表单已由 Worker 预填到位
  await page.getByText('已为你预填好卡片标题和正文，请核对后点击「创建卡片」。').waitFor()
  assert.equal(await page.getByLabel('卡片标题').inputValue(), '页表硬件预取')
  assert.equal(await page.getByLabel('卡片正文').inputValue(), '通过预取降低 TLB miss 开销。')
  assert.ok(lastSystemPrompt.includes('新建原子知识卡'), 'System prompt should include kb-web skill')

  // 6. 用户核对后点击「创建卡片」，验证 React 受控状态真实生效
  await page.getByRole('button', { name: '创建卡片' }).click()
  await page.getByRole('status').filter({ hasText: '已创建卡片：页表硬件预取 | 通过预取降低 TLB miss 开销。' }).waitFor()

  console.log('E2E PASSED: Web Worker Agent + kb-web skill + DOM fill + confirm gate + submit')
} finally {
  if (browser) await browser.close()
  vite.kill('SIGTERM')
  mockLlmServer.close()
}
