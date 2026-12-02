import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runHook, sha256Hex } from './kb-hook.mjs'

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
