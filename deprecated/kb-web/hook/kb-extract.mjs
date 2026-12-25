#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const MAX_STEP_CHARS = 1500
const MAX_PROMPT_STEPS_CHARS = 12000

function truncate(text, maxChars) {
  const s = String(text ?? '')
  if (s.length <= maxChars) return s
  return s.slice(0, maxChars) + '…(truncated)'
}

export function summarizeSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return '(empty)'
  const lines = []
  let total = 0
  for (const step of steps) {
    const idx = step?.step_index ?? '?'
    const type = step?.type ?? 'UNKNOWN'
    const source = step?.source ? `/${step.source}` : ''
    const content = truncate(step?.content ?? '', MAX_STEP_CHARS)
    const toolCalls = Array.isArray(step?.tool_calls) && step.tool_calls.length > 0
      ? ` tool_calls=${JSON.stringify(step.tool_calls.map((t) => t?.name ?? t?.tool ?? t)).slice(0, 400)}`
      : ''
    const line = `[#${idx} ${type}${source}] ${content}${toolCalls}`.trim()
    if (total + line.length > MAX_PROMPT_STEPS_CHARS) {
      lines.push('...(remaining steps truncated)')
      break
    }
    lines.push(line)
    total += line.length + 1
  }
  return lines.join('\n')
}

export function buildExtractPrompt(slice, repoUri = '') {
  const stepsText = summarizeSteps(slice?.steps)
  return [
    '你是 kb 卡片盒知识库的后台记忆提炼助手。请阅读以下单回合交互增量切片，判断是否包含值得跨会话复用的原子知识（如故障根因、边界条件、架构取舍、隐含契约）。',
    '',
    '## 执行规则',
    '1. 若仅为纯寒暄、一次性指令或无复用价值的琐碎操作，不执行任何写入，直接输出单行：`skipped_noise`。',
    '2. 若有提炼价值，必须先使用 `kb_search`（或 `kb search`）检索既有卡片查重：',
    '   - 已被现有卡片完整覆盖：直接输出单行 `skipped_duplicate`。',
    '   - 属于同主题特例：以 `congener` 关系挂接。',
    '   - 属于紧邻延伸：以 `adjacent` 关系挂接。',
    '   - 原有结论错误或过期：以 `supersede` 关系取代旧卡。',
    '3. 写入前必须先调用 `kb_submit`（或 `kb submit --dry-run`）做试运行校验；仅当零 error 时才正式提交（`author` 设为 `"agent:hook"`）。',
    '4. 最终仅输出一行结果摘要：`skipped_noise`、`skipped_duplicate` 或 `committed: <card_ids>`。',
    '',
    '## 回合上下文',
    `- conversationId: ${slice?.conversationId ?? ''}`,
    `- turnId: ${slice?.turnId ?? ''}`,
    `- cwd: ${slice?.cwd ?? ''}`,
    ...(repoUri ? [`- repoUri: ${repoUri}`] : []),
    '',
    '## 交互增量切片',
    stepsText,
  ].join('\n')
}

function defaultSpawn(cmd, prompt, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', cmd], {
      env: { ...env, KB_HOOK_WORKER: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ code, stdout, stderr })
    })
    child.stdin.end(prompt)
  })
}

export async function runExtractor(slice, options = {}) {
  const env = options.env ?? process.env
  const spawnImpl = options.spawn ?? defaultSpawn
  const repoUri = env.KB_REPO_URI ?? ''
  const prompt = buildExtractPrompt(slice, repoUri)
  const agentCmd = (env.KB_HOOK_AGENT_CMD ?? '').trim() || 'agy -p'

  let res
  try {
    res = await spawnImpl(agentCmd, prompt, env)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { status: 'skipped_no_agent', ok: true }
    }
    throw err
  }

  if (res.code === 127 && !(env.KB_HOOK_AGENT_CMD ?? '').trim()) {
    return { status: 'skipped_no_agent', ok: true }
  }
  if (res.code !== 0) {
    throw new Error(`agent exited with code ${res.code}: ${(res.stderr || '').trim()}`)
  }

  const lines = String(res.stdout ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const lastLine = lines.at(-1) || 'committed'
  return { status: lastLine, ok: true }
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? JSON.parse(raw) : {}
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  try {
    const slice = await readStdin()
    const result = await runExtractor(slice)
    process.stdout.write(result.status + '\n')
  } catch (err) {
    process.stderr.write((err?.message || String(err)) + '\n')
    process.exitCode = 1
  }
}
