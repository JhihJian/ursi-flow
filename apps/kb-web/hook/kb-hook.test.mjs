import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runHook, sha256Hex } from './kb-hook.mjs'
import { buildExtractPrompt, runExtractor } from './kb-extract.mjs'

test('KB_HOOK_WORKER=1 bypasses all hook calls to prevent recursion', async () => {
  let called = false
  const fakeFetch = async () => {
    called = true
    return new Response('{}', { status: 200 })
  }

  const preOut = await runHook(
    { hookEventName: 'PreInvocation', conversationId: 'c1', cwd: '/tmp' },
    { env: { KB_HOOK_WORKER: '1' }, fetch: fakeFetch },
  )
  assert.deepEqual(preOut, {})

  const stopOut = await runHook(
    { hookEventName: 'Stop', conversationId: 'c1', cwd: '/tmp', terminationReason: 'NO_TOOL_CALL' },
    { env: { KB_HOOK_WORKER: '1' }, fetch: fakeFetch },
  )
  assert.deepEqual(stopOut, { decision: 'stop' })
  assert.equal(called, false)
})

test('PreInvocation parses transcript.jsonl and injects reminder when server requests', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-hook-test-'))
  try {
    const transcriptPath = join(dir, 'transcript.jsonl')
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 4,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          content: '检查路由端口配置',
        }),
        JSON.stringify({
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          content: '正在查看',
        }),
      ].join('\n'),
      'utf8',
    )

    const requests = []
    const fakeFetch = async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ recorded: true, injectReminder: true }), { status: 200 })
    }

    const out = await runHook(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-abc',
        transcriptPath,
        lastUserInput: '检查路由端口配置',
        cwd: '/repo',
      },
      { env: {}, baseUrl: 'http://127.0.0.1:8098/api', fetch: fakeFetch },
    )

    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'http://127.0.0.1:8098/api/hooks/turn-start')
    assert.equal(requests[0].body.stepIndex, 4)
    assert.equal(requests[0].body.promptDigest, sha256Hex('检查路由端口配置'))
    assert.equal(out.injectSteps?.length, 1)
    assert.match(out.injectSteps[0].systemMessage.systemMessage, /kb_search/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Stop filters non-NO_TOOL_CALL / continuationActive and fails open when server is unreachable', async () => {
  let called = 0
  const failingFetch = async () => {
    called += 1
    throw new Error('ECONNREFUSED')
  }

  // Canceled turn should not notify server
  const canceled = await runHook(
    {
      hookEventName: 'Stop',
      conversationId: 'conv-1',
      transcriptPath: '/tmp/t.jsonl',
      cwd: '/repo',
      terminationReason: 'USER_CANCELED',
    },
    { env: {}, fetch: failingFetch },
  )
  assert.deepEqual(canceled, { decision: 'stop' })
  assert.equal(called, 0)

  // continuationActive should not notify server
  const continued = await runHook(
    {
      hookEventName: 'Stop',
      conversationId: 'conv-1',
      transcriptPath: '/tmp/t.jsonl',
      cwd: '/repo',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: true,
    },
    { env: {}, fetch: failingFetch },
  )
  assert.deepEqual(continued, { decision: 'stop' })
  assert.equal(called, 0)

  // Normal stop sends request and fails open even if server is down
  const normal = await runHook(
    {
      hookEventName: 'Stop',
      conversationId: 'conv-1',
      transcriptPath: '/tmp/t.jsonl',
      cwd: '/repo',
      terminationReason: 'NO_TOOL_CALL',
      lastUserInput: '修复测试',
    },
    { env: {}, fetch: failingFetch },
  )
  assert.deepEqual(normal, { decision: 'stop' })
  assert.equal(called, 1)
})

test('PreInvocation and Stop forward KB_REPO_URI when set', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-hook-repo-test-'))
  try {
    const transcriptPath = join(dir, 'transcript.jsonl')
    await writeFile(
      transcriptPath,
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        content: '记录约定',
      }) + '\n',
      'utf8',
    )

    const requests = []
    const fakeFetch = async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ recorded: true, injectReminder: false }), { status: 200 })
    }

    const env = { KB_REPO_URI: 'file:///tmp/project-kb' }
    await runHook(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-repo',
        transcriptPath,
        lastUserInput: '记录约定',
        cwd: '/tmp/project',
      },
      { env, fetch: fakeFetch },
    )
    await runHook(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-repo',
        transcriptPath,
        cwd: '/tmp/project',
        terminationReason: 'NO_TOOL_CALL',
        lastUserInput: '记录约定',
      },
      { env, fetch: fakeFetch },
    )

    assert.equal(requests.length, 2)
    assert.equal(requests[0].body.repoUri, 'file:///tmp/project-kb')
    assert.equal(requests[1].body.repoUri, 'file:///tmp/project-kb')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('kb-extract builds prompt and handles agent output / missing agent', async () => {
  const slice = {
    conversationId: 'c1',
    turnId: '3:abc',
    startStep: 3,
    cwd: '/repo',
    steps: [
      { step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '排查端口冲突' },
      { step_index: 4, type: 'RUN_COMMAND', source: 'TOOL', content: 'lsof -i :8098' },
    ],
  }

  const prompt = buildExtractPrompt(slice, 'file:///repo/.kb')
  assert.match(prompt, /kb_search/)
  assert.match(prompt, /kb_submit/)
  assert.match(prompt, /file:\/\/\/repo\/\.kb/)
  assert.match(prompt, /lsof -i :8098/)

  const okRes = await runExtractor(slice, {
    env: { KB_REPO_URI: 'file:///repo/.kb', KB_HOOK_AGENT_CMD: 'mock-agent' },
    spawn: async (cmd, _prompt, env) => {
      assert.equal(cmd, 'mock-agent')
      assert.equal(env.KB_REPO_URI, 'file:///repo/.kb')
      return { code: 0, stdout: 'thinking...\ncommitted: C1\n', stderr: '' }
    },
  })
  assert.deepEqual(okRes, { status: 'committed: C1', ok: true })

  const noAgentRes = await runExtractor(slice, {
    env: {},
    spawn: async () => {
      const err = new Error('not found')
      err.code = 'ENOENT'
      throw err
    },
  })
  assert.deepEqual(noAgentRes, { status: 'skipped_no_agent', ok: true })
})
