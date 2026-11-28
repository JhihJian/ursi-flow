import assert from 'node:assert/strict'
import test from 'node:test'
import { performance } from 'node:perf_hooks'
import { extractSession, splitLines } from '../src/sessions/extract.ts'

const line = (row: unknown) => `${JSON.stringify(row)}\n`

const header = (id: string, extra: Record<string, unknown> = {}) =>
  line({ type: 'session', version: 3, id, timestamp: '2026-11-20T00:00:00.000Z', cwd: '/demo/alpha', ...extra })

const systemEntry = (id: string, parentId: string | null, skills: string) =>
  line({
    type: 'message',
    id,
    parentId,
    timestamp: '2026-11-20T00:00:01.000Z',
    message: { role: 'system', content: '', sections: { skills }, timestamp: 1 },
  })

const userEntry = (id: string, parentId: string | null, text: string, at = 1763902800000) =>
  line({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(at).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: at },
  })

const assistantEntry = (
  id: string,
  parentId: string | null,
  options: {
    text?: string
    toolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>
    usage?: Record<string, unknown> | null
    durationMs?: number
    at?: number
  } = {},
) => {
  const at = options.at ?? 1763902801000
  const content: Array<Record<string, unknown>> = []
  if (options.text) content.push({ type: 'text', text: options.text })
  for (const call of options.toolCalls ?? []) content.push({ type: 'toolCall', id: 'c', name: call.name, arguments: call.arguments })
  return line({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(at).toISOString(),
    message: {
      role: 'assistant',
      content,
      api: 'openai-completions',
      provider: 'p',
      model: 'm',
      usage: options.usage === null ? undefined : (options.usage ?? { input: 10, output: 5, cacheRead: 100, cacheWrite: 0, totalTokens: 115, cost: { total: 0.001 } }),
      stopReason: options.toolCalls ? 'toolUse' : 'stop',
      timestamp: at,
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    },
  })
}

const toolResultEntry = (id: string, parentId: string | null, text: string) =>
  line({
    type: 'message',
    id,
    parentId,
    timestamp: '2026-11-20T00:00:02.000Z',
    message: { role: 'toolResult', toolCallId: 'c', toolName: 'bash', content: [{ type: 'text', text }], timestamp: 2 },
  })

const SKILLS_SECTION =
  '<skills><available_skills>' +
  '<skill><name>alpha</name><description>a</description><location>/skills/alpha/SKILL.md</location></skill>' +
  '<skill><name>beta</name><description>b</description><location>/skills/beta/SKILL.md</location></skill>' +
  '</available_skills></skills>'

test('五项需求各取所需：时间、prompt、回复、skills、LLM 统计', () => {
  const buffer = Buffer.from(
    header('s1') +
      systemEntry('sys', null, SKILLS_SECTION) +
      userEntry('u1', 'sys', '第一个问题') +
      assistantEntry('a1', 'u1', { text: '先看看', toolCalls: [{ name: 'read', arguments: { path: '/skills/alpha/SKILL.md' } }], usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 0, totalTokens: 1020, cost: { total: 0.01 } }, durationMs: 500 }) +
      toolResultEntry('t1', 'a1', 'x'.repeat(100_000)) +
      assistantEntry('a2', 't1', { text: '答案', usage: { input: 300, output: 50, cacheRead: 1700, cacheWrite: 0, totalTokens: 2050, cost: { total: 0.02 } }, durationMs: 1500, at: 1763902805000 }) +
      userEntry('u2', 'a2', '第二个问题', 1763902806000) +
      assistantEntry('a3', 'u2', { toolCalls: [{ name: 'bash', arguments: { command: 'ls' } }], usage: null, durationMs: 700, at: 1763902807000 }),
  )
  const out = extractSession(buffer)
  assert.equal(out.cwd, '/demo/alpha')
  assert.equal(out.firstMessageAt, 1763902800000)
  assert.equal(out.lastMessageAt, 1763902807000)
  assert.deepEqual(out.prompts, ['第一个问题', '第二个问题'])
  assert.deepEqual(out.replies, ['先看看', '答案'])
  assert.deepEqual(out.skills.listed.map((s) => s.name), ['alpha', 'beta'])
  assert.deepEqual(out.skills.read, ['/skills/alpha/SKILL.md'])
  assert.deepEqual(out.llm, {
    requests: 3,
    sampled: 2,
    unsampled: 1,
    // 上下文长度 = input + cacheRead + cacheWrite，不含 output：(100+900 + 300+1700) / 2
    avgContextTokens: (1000 + 2000) / 2,
    avgDurationMs: (500 + 1500 + 700) / 3,
    totalTokens: 3070,
    totalCostUsd: 0.03,
  })
})

test('usage 全零的代理：上下文与 token 只在非零请求上平均，延迟在全部请求上平均', () => {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }
  const buffer = Buffer.from(
    header('s') + userEntry('u', null, 'q') + assistantEntry('a', 'u', { text: 'a', usage: zero, durationMs: 100 }) + assistantEntry('b', 'a', { text: 'b', durationMs: 300 }),
  )
  const llm = extractSession(buffer).llm
  assert.equal(llm.requests, 2)
  assert.equal(llm.sampled, 1)
  assert.equal(llm.unsampled, 1)
  // 非零那条的上下文是 input 10 + cacheRead 100 = 110
  assert.equal(llm.avgContextTokens, 110)
  assert.equal(llm.avgDurationMs, 200)
  assert.equal(llm.totalTokens, 115)
})

test('分支：被放弃的分叉不进结果，无 id 的行保留', () => {
  const buffer = Buffer.from(
    header('s') +
      userEntry('u1', null, '主线问题') +
      assistantEntry('a1', 'u1', { text: '主线回复' }) +
      userEntry('x1', 'u1', '分叉问题') +
      assistantEntry('x2', 'x1', { text: '分叉回复' }) +
      userEntry('u2', 'a1', '主线继续') +
      assistantEntry('a2', 'u2', { text: '主线结束' }),
  )
  const out = extractSession(buffer)
  assert.deepEqual(out.prompts, ['主线问题', '主线继续'])
  assert.deepEqual(out.replies, ['主线回复', '主线结束'])
  assert.equal(out.llm.requests, 2)
})

test('compaction 快照覆盖 skills 清单，firstKeptEntryId 之后的行照常提取', () => {
  const afterCompaction = '<skills><available_skills><skill><name>gamma</name><location>/g/SKILL.md</location></skill></available_skills></skills>'
  const buffer = Buffer.from(
    header('s') +
      systemEntry('sys', null, SKILLS_SECTION) +
      userEntry('u1', 'sys', '旧问题') +
      assistantEntry('a1', 'u1', { text: '旧回复' }) +
      line({ type: 'compaction', id: 'k', parentId: 'a1', timestamp: '2026-11-20T00:00:03.000Z', summary: '很长的摘要'.repeat(2000), firstKeptEntryId: 'a1', systemMessage: { role: 'system', content: '', sections: { skills: afterCompaction } } }) +
      userEntry('u2', 'k', '新问题') +
      assistantEntry('a2', 'u2', { text: '新回复' }),
  )
  const out = extractSession(buffer)
  assert.deepEqual(out.skills.listed.map((s) => s.name), ['gamma'])
  assert.deepEqual(out.prompts, ['旧问题', '新问题'])
})

test('custom_message 与 compaction 的 id 不在行首，分支仍能回溯', () => {
  const longContent = '请继续'.repeat(100)
  const buffer = Buffer.from(
    header('s') +
      userEntry('u1', null, '问题') +
      assistantEntry('a1', 'u1', { text: '回复一' }) +
      line({ type: 'custom_message', customType: 'compact-context-continuation', content: longContent, display: false, id: 'cm', parentId: 'a1', timestamp: '2026-11-20T00:00:03.000Z' }) +
      assistantEntry('a2', 'cm', { text: '回复二' }),
  )
  const out = extractSession(buffer)
  assert.deepEqual(out.replies, ['回复一', '回复二'])
})

test('fork 出来的会话带 parentSession，坏行跳过不抛错', () => {
  const buffer = Buffer.from(
    header('s2', { parentSession: 's1' }) +
      '{not json}\n' +
      userEntry('u1', null, '问题') +
      assistantEntry('a1', 'u1', { text: '回复' }),
  )
  const out = extractSession(buffer)
  assert.equal(out.parentSession, 's1')
  assert.deepEqual(out.prompts, ['问题'])
})

test('assistant 文本里含 "role":" 与 "usage":{ 字样不会被误判', () => {
  const tricky = '这行 JSON 讲的是 {"role":"user","message":{"usage":{"input":1}}} 的形状'
  const buffer = Buffer.from(
    header('s') +
      userEntry('u1', null, '解释一下') +
      assistantEntry('a1', 'u1', { text: tricky }) +
      toolResultEntry('t1', 'a1', '{"role":"assistant","message":{"usage":{"totalTokens":9}}}') +
      assistantEntry('a2', 't1', { text: '好' }),
  )
  const out = extractSession(buffer)
  assert.deepEqual(out.replies, [tricky, '好'])
  assert.equal(out.llm.requests, 2)
  assert.equal(out.llm.totalTokens, 230)
})

test('splitLines：末尾无换行、空行、CRLF 都能切', () => {
  const buffer = Buffer.from('a\nbb\n\nccc\r\nd')
  assert.deepEqual(splitLines(buffer).map(([s, e]) => buffer.toString('utf8', s, e)), ['a', 'bb', '', 'ccc\r', 'd'])
})

/** 合成会话：每轮一条 user、一条 assistant（带一个 toolCall）、一条 toolResult。 */
function synthesize({ turns, userBytes, toolBytes }: { turns: number; userBytes: number; toolBytes: number }): Buffer {
  const parts = [header('syn')]
  parts.push(systemEntry('sys', null, SKILLS_SECTION))
  let prev = 'sys'
  for (let i = 0; i < turns; i += 1) {
    const u = `u${i}`
    const a = `a${i}`
    const t = `t${i}`
    parts.push(userEntry(u, prev, 'q'.repeat(userBytes), 1763902800000 + i * 3))
    parts.push(assistantEntry(a, u, { toolCalls: [{ name: 'bash', arguments: { command: 'ls' } }], durationMs: 50, at: 1763902800001 + i * 3 }))
    parts.push(toolResultEntry(t, a, 'r'.repeat(toolBytes)))
    prev = t
  }
  return Buffer.from(parts.join(''))
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
function measure(fn: () => void, times = 7): number {
  for (let i = 0; i < 2; i += 1) fn()
  const samples: number[] = []
  for (let i = 0; i < times; i += 1) {
    const start = performance.now()
    fn()
    samples.push(performance.now() - start)
  }
  return median(samples)
}

test('基准：toolResult 单行变大时提取耗时几乎不变，行数变多时线性', () => {
  // 梯度 B：100 轮固定，toolResult 从 10KB 到 1MB，文件涨 100 倍。
  const small = synthesize({ turns: 100, userBytes: 1000, toolBytes: 10 * 1024 })
  const large = synthesize({ turns: 100, userBytes: 1000, toolBytes: 1024 * 1024 })
  const smallMs = measure(() => extractSession(small))
  const largeMs = measure(() => extractSession(large))
  const growthB = largeMs / smallMs
  // 文件涨 90 倍，耗时涨 6 倍以内就算「不随文件大小增长」：toolResult 不解码，涨的只是切行与行首解码。
  // 本机实测 3.8 倍，留出 CI 机器抖动的余量。
  assert.ok(growthB < 6, `toolResult 膨胀 90 倍时提取耗时涨了 ${growthB.toFixed(1)} 倍`)

  // 梯度 A：单行固定，行数从 2000 到 20000，耗时增长不超过行数增长的 1.5 倍。
  const few = synthesize({ turns: 2000, userBytes: 1000, toolBytes: 1000 })
  const many = synthesize({ turns: 20000, userBytes: 1000, toolBytes: 1000 })
  const fewMs = measure(() => extractSession(few))
  const manyMs = measure(() => extractSession(many))
  const growthA = manyMs / fewMs
  assert.ok(growthA < 15, `行数涨 10 倍时提取耗时涨了 ${growthA.toFixed(1)} 倍`)

  // 把数字打出来，基准的意义在于记录，不只是过线。
  console.log(
    `[extract bench] B: ${(small.length / 1048576).toFixed(1)}MB ${smallMs.toFixed(2)}ms -> ${(large.length / 1048576).toFixed(1)}MB ${largeMs.toFixed(2)}ms (x${growthB.toFixed(1)}) | ` +
      `A: ${(few.length / 1048576).toFixed(1)}MB ${fewMs.toFixed(1)}ms -> ${(many.length / 1048576).toFixed(1)}MB ${manyMs.toFixed(1)}ms (x${growthA.toFixed(1)})`,
  )
})
