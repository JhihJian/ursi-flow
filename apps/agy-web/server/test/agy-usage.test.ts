import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyAgyUsageFailure,
  parseAgyUsageStdout,
  parseAgyVersion,
  readAgyUsage,
  stderrShowsInteractiveSignIn,
  stdoutRanModelTurn,
  type AgyUsage,
  type RunCommand,
  type RunResult,
} from '../src/agy-usage.ts'

// agy 1.5.20 的真实输出结构，Claude and GPT 组是从未使用过的桶。
const AGY_BIN = '/fake/agy'
const NOW = Date.parse('2026-11-30T12:00:00Z')

const sampleEnvelope = {
  conversation_id: '',
  status: 'SUCCESS',
  duration_seconds: 9,
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.905,
              reset_time: '2026-12-07T10:50:49Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.6555,
              reset_time: '2026-11-30T15:50:49Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
}

function envelope(data: unknown, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ status: 'SUCCESS', num_turns: 0, ...extra, command: { name: 'usage', data } })}\n`
}

type Handler = () => Promise<RunResult>

function fakeAgy(handlers: Record<string, Handler>) {
  const calls: string[][] = []
  const runCommand: RunCommand = async (args: string[]) => {
    calls.push(args)
    const key = args.includes('--version') ? '--version' : 'usage'
    const handler = handlers[key]
    if (!handler) throw new Error(`unexpected call: ${args.join(' ')}`)
    return handler()
  }
  return { runCommand, calls }
}

test('parseAgyUsageStdout 解析真实信封：百分比、窗口、1970 重置时间归 null', () => {
  const buckets = parseAgyUsageStdout(JSON.stringify(sampleEnvelope))
  assert.deepEqual(buckets, [
    { group: 'Gemini Models', window: 'weekly', usedPercent: 9, resetsAt: Date.parse('2026-12-07T10:50:49Z') },
    { group: 'Gemini Models', window: '5h', usedPercent: 34, resetsAt: Date.parse('2026-11-30T15:50:49Z') },
    { group: 'Claude and GPT models', window: 'weekly', usedPercent: 0, resetsAt: null },
    { group: 'Claude and GPT models', window: '5h', usedPercent: 0, resetsAt: null },
  ])
})

test('parseAgyUsageStdout 容忍日志噪音，丢弃 disabled 桶，忽略非 usage 回复', () => {
  const noisy = `agy 1.5.20\n[debug] loading config\n${JSON.stringify(sampleEnvelope)}\nbye\n`
  assert.equal(parseAgyUsageStdout(noisy)?.length, 4)

  const withDisabled = envelope({
    groups: [
      {
        name: 'Gemini Models',
        buckets: [
          { id: 'a', window: 'weekly', remaining_fraction: 0.5, disabled: true },
          { id: 'b', window: '5h', remaining_fraction: 0.25 },
          { id: '', window: '5h', remaining_fraction: 0.25 },
          { id: 'c', window: '5h', remaining_fraction: 'x' },
        ],
      },
    ],
  })
  assert.deepEqual(parseAgyUsageStdout(withDisabled), [
    { group: 'Gemini Models', window: '5h', usedPercent: 75, resetsAt: null },
  ])

  const billed = JSON.stringify({
    status: 'SUCCESS',
    num_turns: 1,
    response: 'Your usage is...',
    command: { name: 'prompt', data: {} },
  })
  assert.equal(parseAgyUsageStdout(billed), null)
  assert.equal(parseAgyUsageStdout('not json'), null)
})

test('stdoutRanModelTurn 识别 /usage 被当成 prompt 的情况', () => {
  assert.equal(stdoutRanModelTurn(JSON.stringify(sampleEnvelope)), false)
  assert.equal(stdoutRanModelTurn('{"conversation_id":"abc","status":"SUCCESS"}'), true)
  assert.equal(stdoutRanModelTurn('{"num_turns":2,"status":"SUCCESS"}'), true)
  assert.equal(stdoutRanModelTurn('{"num_turns":0}'), false)
})

test('classifyAgyUsageFailure 结构化错误优先，其次匹配未登录短语', () => {
  assert.deepEqual(classifyAgyUsageFailure('x\nAGY_ERROR: {"status":"UNAUTHENTICATED"}'), {
    kind: 'missing-credentials',
    signedOut: true,
  })
  assert.deepEqual(classifyAgyUsageFailure('AGY_ERROR: {"error_code":403}'), {
    kind: 'no-subscription',
    signedOut: false,
  })
  assert.deepEqual(classifyAgyUsageFailure('AGY_ERROR: {"error_code":429}'), {
    kind: 'rate-limited',
    signedOut: false,
  })
  assert.deepEqual(classifyAgyUsageFailure('AGY_ERROR: {"error_code":503}'), {
    kind: 'server',
    signedOut: false,
  })
  assert.deepEqual(classifyAgyUsageFailure('AGY_ERROR: not json\nPlease sign in to continue'), {
    kind: 'missing-credentials',
    signedOut: true,
  })
  assert.equal(classifyAgyUsageFailure('something went wrong'), null)
  assert.equal(stderrShowsInteractiveSignIn('Authentication required. Please visit the URL below'), true)
})

test('parseAgyVersion 从 --version 输出提取版本号', () => {
  assert.equal(parseAgyVersion('agy version 1.5.20\n'), '1.5.20')
  assert.equal(parseAgyVersion('1.2.0'), '1.2.0')
  assert.equal(parseAgyVersion('unknown'), null)
})

test('readAgyUsage 成功时按窗口取最受限的桶并脱敏错误', async () => {
  const ok = fakeAgy({
    '--version': async () => ({ stdout: 'agy version 1.5.20\n', stderr: '', exitCode: 0 }),
    usage: async () => ({ stdout: JSON.stringify(sampleEnvelope), stderr: '', exitCode: 0 }),
  })
  const usage = await readAgyUsage({ agyBin: AGY_BIN, runCommand: ok.runCommand, now: () => NOW })
  assert.equal(usage.status, 'ok')
  assert.equal(usage.error, null)
  assert.equal(usage.kind, null)
  assert.deepEqual(usage.weekly, {
    group: 'Gemini Models',
    window: 'weekly',
    usedPercent: 9,
    resetsAt: Date.parse('2026-12-07T10:50:49Z'),
  })
  assert.deepEqual(usage.session, {
    group: 'Gemini Models',
    window: '5h',
    usedPercent: 34,
    resetsAt: Date.parse('2026-11-30T15:50:49Z'),
  })
  assert.deepEqual(ok.calls, [['--version'], ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s']])
})

test('readAgyUsage 版本过低时拒绝读取且不调用 /usage', async () => {
  const old = fakeAgy({
    '--version': async () => ({ stdout: '1.1.10', stderr: '', exitCode: 0 }),
    usage: async () => {
      throw new Error('must not be called')
    },
  })
  const usage = await readAgyUsage({ agyBin: AGY_BIN, runCommand: old.runCommand, now: () => NOW })
  assert.equal(usage.status, 'unavailable')
  assert.equal(usage.kind, 'cli-unavailable')
  assert.match(usage.error ?? '', /1\.1\.11/)
  assert.equal(old.calls.length, 1)
})

test('readAgyUsage 版本读不到时拒绝读取', async () => {
  const none = fakeAgy({
    '--version': async () => ({ stdout: '', stderr: 'command not found', exitCode: 127 }),
  })
  const usage = await readAgyUsage({ agyBin: AGY_BIN, runCommand: none.runCommand, now: () => NOW })
  assert.equal(usage.status, 'unavailable')
  assert.equal(usage.kind, 'cli-unavailable')
  assert.match(usage.error ?? '', /无法读取 agy 版本/)
})

test('readAgyUsage 弹出浏览器登录时暂停自动查询', async () => {
  const signIn = fakeAgy({
    '--version': async () => ({ stdout: '1.5.20', stderr: '', exitCode: 0 }),
    usage: async () => ({
      stdout: '',
      stderr: 'Authentication required. Please visit the URL: https://accounts.google.com/o/oauth2/auth?client_id=abc',
      exitCode: 1,
    }),
  })
  const usage = await readAgyUsage({ agyBin: AGY_BIN, runCommand: signIn.runCommand, now: () => NOW })
  assert.equal(usage.status, 'unavailable')
  assert.equal(usage.kind, 'missing-credentials')
  assert.equal(usage.retryAtMs, Number.MAX_SAFE_INTEGER)
  assert.match(usage.error ?? '', /登录/)
})

test('readAgyUsage /usage 被当成 prompt 时拉黑该 agy，后续不再调用', async () => {
  let usageCalls = 0
  const billed = fakeAgy({
    '--version': async () => ({ stdout: '1.5.20', stderr: '', exitCode: 0 }),
    usage: async () => {
      usageCalls += 1
      return {
        stdout: JSON.stringify({ conversation_id: 'c1', status: 'SUCCESS', num_turns: 1, response: 'sure' }),
        stderr: '',
        exitCode: 0,
      }
    },
  })
  const first = await readAgyUsage({ agyBin: '/fake/agy-billed', runCommand: billed.runCommand, now: () => NOW })
  assert.equal(first.status, 'unavailable')
  assert.equal(first.kind, 'cli-unavailable')
  const second = await readAgyUsage({ agyBin: '/fake/agy-billed', runCommand: billed.runCommand, now: () => NOW })
  assert.equal(second.status, 'unavailable')
  assert.equal(usageCalls, 1)
  assert.equal(billed.calls.length, 2)
})

test('readAgyUsage 未登录、无订阅、服务端错误与未知失败的分类', async () => {
  const version = async () => ({ stdout: '1.5.20', stderr: '', exitCode: 0 })
  const cases: Array<{ stderr?: string; stdout?: string; exitCode: number; status: AgyUsage['status']; kind: AgyUsage['kind'] }> = [
    { stderr: 'AGY_ERROR: {"status":"UNAUTHENTICATED"}', exitCode: 1, status: 'unavailable', kind: 'missing-credentials' },
    { stderr: 'You are not logged in. Run agy login.', exitCode: 1, status: 'unavailable', kind: 'missing-credentials' },
    { stderr: 'AGY_ERROR: {"status":"PERMISSION_DENIED"}', exitCode: 1, status: 'error', kind: 'no-subscription' },
    { stderr: 'AGY_ERROR: {"error_code":500}', exitCode: 1, status: 'error', kind: 'server' },
    {
      stdout: JSON.stringify({ status: 'ERROR', error: `boom ${'x'.repeat(200)} user@example.com` }),
      exitCode: 1,
      status: 'error',
      kind: 'parse',
    },
    { stderr: 'weird failure', exitCode: 3, status: 'error', kind: 'parse' },
  ]
  for (const [index, entry] of cases.entries()) {
    const fake = fakeAgy({
      '--version': version,
      usage: async () => ({ stdout: entry.stdout ?? '', stderr: entry.stderr ?? '', exitCode: entry.exitCode }),
    })
    const usage = await readAgyUsage({ agyBin: `/fake/agy-case-${index}`, runCommand: fake.runCommand, now: () => NOW })
    const label = `case ${index}: ${entry.stderr ?? entry.stdout ?? ''}`
    assert.equal(usage.status, entry.status, label)
    assert.equal(usage.kind, entry.kind, label)
    assert.equal(usage.weekly, null)
    assert.equal(usage.session, null)
    if (entry.stdout) {
      assert.doesNotMatch(usage.error ?? '', /user@example\.com/)
      assert.ok((usage.error ?? '').length <= 200)
    }
  }
})

test('readAgyUsage groups 为空时报告无额度，agy 无法启动时报 cli-unavailable', async () => {
  const empty = fakeAgy({
    '--version': async () => ({ stdout: '1.5.20', stderr: '', exitCode: 0 }),
    usage: async () => ({ stdout: envelope({ groups: [] }), stderr: '', exitCode: 0 }),
  })
  const usage = await readAgyUsage({ agyBin: AGY_BIN, runCommand: empty.runCommand, now: () => NOW })
  assert.equal(usage.status, 'unavailable')
  assert.equal(usage.kind, 'usage-unavailable')

  const broken = fakeAgy({
    '--version': async () => {
      throw new Error('spawn agy ENOENT')
    },
  })
  const missing = await readAgyUsage({ agyBin: AGY_BIN, runCommand: broken.runCommand, now: () => NOW })
  assert.equal(missing.status, 'unavailable')
  assert.equal(missing.kind, 'cli-unavailable')
})

test('readAgyUsage 子进程被信号杀死时 stdout/stderr 缺失也不崩溃', async () => {
  // execFile 在进程被信号终止时回调的 stdout/stderr 可能是 undefined。
  const killed: RunCommand = async (args) =>
    args.includes('--version')
      ? { stdout: '1.5.20', stderr: '', exitCode: 0 }
      : ({ stdout: undefined, stderr: undefined, exitCode: null } as unknown as RunResult)
  const usage = await readAgyUsage({ agyBin: '/fake/agy-killed', runCommand: killed, now: () => NOW })
  assert.equal(usage.status, 'error')
  assert.equal(usage.kind, 'parse')
  assert.match(usage.error ?? '', /未返回额度信息/)
})
