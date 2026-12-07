import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { abortSessionTask, startSessionTask } from '../src/runtime/session-task.ts'

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolve()
        return
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer)
        reject(new Error('等待任务状态超时'))
      }
    }, 20)
  })
}

test('session-task spawn：本机 file:// 经 ResourceEngine.spawn 流式执行并透传 subagent 参数', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-task-spawn-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const home = join(root, 'home')
  const cwd = join(root, 'proj')
  const argsLog = join(root, 'args.json')
  mkdirSync(join(home, 'agents'), { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(home, 'settings.json'), '{}')
  writeFileSync(
    join(home, 'agents', 'reviewer.md'),
    '---\nname: reviewer\ntools: read, grep\n---\n只做代码审查。\n',
  )

  const mockPi = join(root, 'mock-pi.mjs')
  writeFileSync(
    mockPi,
    `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ argv: process.argv.slice(2), home: process.env.PI_CODING_AGENT_DIR }))
process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello ' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'world' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'hello world' }] }] }) + '\\n')
`,
  )
  chmodSync(mockPi, 0o755)

  const prevBin = process.env.PI_BIN
  process.env.PI_BIN = mockPi
  t.after(() => {
    if (prevBin === undefined) delete process.env.PI_BIN
    else process.env.PI_BIN = prevBin
  })

  const task = await startSessionTask({
    agent: 'test-agent',
    home,
    subagent: 'reviewer',
    instruct: '请审查',
    cwd,
    model: 'p/m',
    thinkingLevel: 'high',
  })

  await waitFor(() => task.state !== 'running')
  assert.equal(task.state, 'done')
  assert.equal(task.answer, 'hello world')
  assert.equal(task.textLength, 11)

  const recorded = JSON.parse(readFileSync(argsLog, 'utf8')) as { argv: string[]; home: string }
  assert.equal(recorded.home, home)
  assert.ok(recorded.argv.includes('--mode'))
  assert.ok(recorded.argv.includes('json'))
  assert.ok(recorded.argv.includes('--system-prompt'))
  assert.ok(recorded.argv.includes('只做代码审查。'))
  assert.ok(recorded.argv.includes('--tools'))
  assert.ok(recorded.argv.includes('read,grep'))
  assert.ok(recorded.argv.includes('--model'))
  assert.ok(recorded.argv.includes('p/m'))
  assert.ok(recorded.argv.includes('--thinking'))
  assert.ok(recorded.argv.includes('high'))
})

test('session-task spawn：abortSessionTask 通过 SpawnHandle.kill 立即中止运行中进程', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-task-abort-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const home = join(root, 'home')
  const cwd = join(root, 'proj')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(home, 'settings.json'), '{}')

  const mockPi = join(root, 'sleep-pi.mjs')
  writeFileSync(
    mockPi,
    `#!/usr/bin/env node
setTimeout(() => {}, 30000)
`,
  )
  chmodSync(mockPi, 0o755)

  const prevBin = process.env.PI_BIN
  process.env.PI_BIN = mockPi
  t.after(() => {
    if (prevBin === undefined) delete process.env.PI_BIN
    else process.env.PI_BIN = prevBin
  })

  const task = await startSessionTask({
    agent: 'test-agent',
    home,
    subagent: null,
    instruct: '长任务',
    cwd,
  })

  assert.equal(task.state, 'running')
  const aborted = abortSessionTask(task.sessionId)
  assert.equal(aborted, true)
  assert.equal(task.state, 'cancelled')
})

test('session-task spawn：不存在的本机目录与未登记的远程 ssh:// 设备均被拒绝', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-task-err-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'settings.json'), '{}')

  await assert.rejects(
    startSessionTask({
      agent: 'test-agent',
      home,
      subagent: null,
      instruct: 'hi',
      cwd: join(root, 'missing-dir'),
    }),
    /cwd 不存在/,
  )

  await assert.rejects(
    startSessionTask({
      agent: 'test-agent',
      home,
      subagent: null,
      instruct: 'hi',
      cwd: 'ssh://no-such-device/tmp',
    }),
    /no-such-device/,
  )
})
