import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  handleHookPayload,
} from '../../plugin/agy-session-heartbeat/heartbeat.mjs'
import {
  applyTmuxSessions,
  detectHeartbeatPlugin,
  extractCleanUserPrompt,
  getAgySession,
  installHeartbeatPlugin,
  listAgySessions,
  registerLocalSession,
  stopRemoteDevice,
  removeLocalSession,
  resolveLocalCwd,
  setSessionExitHook,
  syncAgySessions,
  tmuxSessionNameOf,
} from '../src/live-sessions.ts'
import { buildAgyTerminalCommand, buildPtyEnv } from '../src/pty-bridge.ts'
import { abortAgySessionTask, buildAgyPrintArgs, startAgySessionTask } from '../src/task-runner.ts'

test('extractCleanUserPrompt 剥离 <USER_REQUEST> 与附加元数据标签', () => {
  const raw = `<USER_REQUEST>
实现 agy-web 的服务端与前端模块
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-11-30T17:24:22+08:00.
</ADDITIONAL_METADATA>`
  assert.equal(extractCleanUserPrompt(raw), '实现 agy-web 的服务端与前端模块')
})

test('resolveLocalCwd 规范化 file:// 与裸路径并拒绝 ssh:// 远程 URI', () => {
  const local = resolveLocalCwd('file:///data/dev/ursi-flow')
  assert.equal(local.cwd, '/data/dev/ursi-flow')
  assert.equal(local.locationUri, 'file:///data/dev/ursi-flow')
  assert.equal(local.projectName, 'ursi-flow')

  assert.throws(() => resolveLocalCwd('ssh://nm105/srv/app'), /仅支持在本机目录运行/)
})

test('registerLocalSession 支持注册 ssh:// 远程目录会话并被 getAgySession 正常投影', () => {
  const id = 'test-remote-register-1'
  registerLocalSession({
    id,
    kind: 'chat',
    cwd: 'ssh://nm105/srv/app',
    title: '远程测试会话',
    firstMessage: null,
    model: null,
    mode: 'auto',
    effort: null,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    pid: process.pid,
    status: 'idle',
  })
  const session = getAgySession(id)
  assert.ok(session)
  // 远程会话的 cwd 是 ssh:// URI，前端原样传回即可定位到同一设备
  assert.equal(session.cwd, 'ssh://nm105/srv/app')
  assert.equal(session.locationUri, 'ssh://nm105/srv/app')
  assert.equal(session.projectName, 'app')
  removeLocalSession(id)
  assert.equal(getAgySession(id), null)
})

test('buildAgyTerminalCommand 本机与远程都包在登录 shell 里并绑定会话目录', () => {
  const local = buildAgyTerminalCommand({
    sessionId: 'new-local-conv',
    isNew: true,
    cwd: '/data/dev/ursi-flow',
    cols: 120,
    rows: 36,
    model: 'pro',
    mode: 'auto',
    effort: 'medium',
  })
  assert.equal(local.kind, 'local')
  assert.equal(local.locationUri, 'file:///data/dev/ursi-flow')
  assert.equal(local.command[0], 'sh')
  assert.equal(local.command[1], '-lc')
  const script = local.command[2]
  const tmuxSession = tmuxSessionNameOf('new-local-conv')
  assert.ok(script.includes(`tmux -u new-session -d -s '${tmuxSession}'`), script)
  assert.ok(script.includes(`tmux -u set-option -t '${tmuxSession}' mouse on`), script)
  assert.ok(script.includes(`tmux -u set-option -t '${tmuxSession}' set-clipboard on`), script)
  assert.ok(script.includes(`tmux -u set-option -t '${tmuxSession}' allow-passthrough on`), script)
  assert.ok(script.includes(`exec tmux -u attach-session -t '${tmuxSession}'`), script)
  assert.ok(script.includes("-c '/data/dev/ursi-flow'"))
  assert.ok(script.includes("'agy' '--model' 'pro' '--mode' 'auto' '--effort' 'medium'"), script)
  assert.equal(local.tmuxSession, tmuxSession)

  const remote = buildAgyTerminalCommand({
    sessionId: 'new-remote-conv',
    isNew: true,
    cwd: 'ssh://maco/data/dev/ursi-flow',
    cols: 120,
    rows: 36,
  })
  assert.equal(remote.kind, 'ssh')
  assert.equal(remote.device, 'maco')
  assert.equal(remote.locationUri, 'ssh://maco/data/dev/ursi-flow')
  assert.equal(remote.cwd, '/data/dev/ursi-flow')
  assert.equal(remote.command[0], 'sh')
  assert.equal(remote.command[1], '-lc')
  assert.ok(remote.command[2].includes("-c '/data/dev/ursi-flow'"))
})

test('buildPtyEnv 在缺失 UTF-8 locale 时兜底 en_US.UTF-8，已有时保留原值', () => {
  assert.deepEqual(buildPtyEnv({}), {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
    LC_CTYPE: 'en_US.UTF-8',
  })
  assert.deepEqual(buildPtyEnv({ LANG: 'C' }), {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
    LC_CTYPE: 'en_US.UTF-8',
  })
  assert.deepEqual(buildPtyEnv({ LANG: 'zh_CN.UTF-8' }), {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  })
})

test('applyTmuxSessions 决定活跃性：受管 tmux 会话出现即进列表，消失即移除，并映射 @status/@title', () => {
  const id = 'tmux-lifecycle-conv'
  applyTmuxSessions('dev-tmux-test', new Map())
  assert.equal(listAgySessions().some((s) => s.id === id), false)

  applyTmuxSessions(
    'dev-tmux-test',
    new Map([
      [
        id,
        {
          sessionId: id,
          tmuxSession: tmuxSessionNameOf(id),
          tmuxPane: '%3',
          panePid: 4242,
          cwd: '/srv/app',
          locationUri: 'ssh://dev-tmux-test/srv/app',
          device: 'dev-tmux-test',
          cmd: 'agy',
          status: 'running',
          title: '修复测试',
        },
      ],
    ]),
  )
  const live = listAgySessions().find((s) => s.id === id)
  assert.ok(live)
  assert.equal(live.locationUri, 'ssh://dev-tmux-test/srv/app')
  assert.equal(live.cwd, 'ssh://dev-tmux-test/srv/app')
  assert.equal(live.title, '修复测试')
  assert.equal(live.telemetry.tmuxPane, '%3')
  assert.equal(live.state, 'running')
  assert.equal(live.originated, null)
  assert.equal(live.capabilities.occupied, true)

  // tmux 会话消失：移除
  applyTmuxSessions('dev-tmux-test', new Map())
  assert.equal(listAgySessions().some((s) => s.id === id), false)
  stopRemoteDevice('dev-tmux-test')
})

test('buildAgyPrintArgs 与 startAgySessionTask 支持无头 prompt() 结构化任务与取消', async () => {
  const cliArgs = buildAgyPrintArgs({
    instruct: '运行测试并汇总',
    model: 'pro',
    effort: 'high',
    mode: 'auto',
    jsonSchema: { type: 'object', properties: { outcome: { type: 'string' } } },
  })
  assert.deepEqual(cliArgs, [
    '--print',
    '运行测试并汇总',
    '--mode',
    'auto',
    '--dangerously-skip-permissions',
    '--model',
    'pro',
    '--effort',
    'high',
    '--json-schema',
    '{"type":"object","properties":{"outcome":{"type":"string"}}}',
  ])

  const { task } = await startAgySessionTask(
    {
      instruct: '返回 JSON 结果',
      cwd: '/data/dev/ursi-flow',
      jsonSchema: { type: 'object', properties: { outcome: { type: 'string' } } },
      runner: ({ onChunk }) => {
        const out = '{"outcome":"done","variables":{"passed":12}}'
        onChunk(out)
        return {
          promise: Promise.resolve({ stdout: out, stderr: '', exitCode: 0 }),
          kill: () => undefined,
          pid: 99999,
        }
      },
    },
    true,
  )

  assert.equal(task.state, 'done')
  assert.equal(task.answer, '{"outcome":"done","variables":{"passed":12}}')
  assert.deepEqual(task.structured, { outcome: 'done', variables: { passed: 12 } })

  // 测试任务取消
  let killed = false
  const { task: runningTask } = await startAgySessionTask(
    {
      instruct: '长耗时任务',
      cwd: '/data/dev/ursi-flow',
      runner: () => ({
        promise: new Promise(() => {
          // 永不主动结束
        }),
        kill: () => {
          killed = true
        },
      }),
    },
    false,
  )
  assert.equal(runningTask.state, 'running')
  const aborted = abortAgySessionTask(runningTask.sessionId)
  assert.equal(aborted, true)
  assert.equal(killed, true)
  assert.equal(runningTask.state, 'cancelled')
})

test('tmuxSessionNameOf 生成确定性的短会话名', () => {
  assert.equal(tmuxSessionNameOf('08b7c068-68b6-4ba5-a317-5a180592c8e4'), 'agy-08b7c068-68b')
})

test('agy-session-heartbeat 插件在各生命周期 Hook 下通过 tmux set-option 写入 @status 与 @title', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-hb-test-'))
  try {
    const fakeConfigRoot = join(tmpRoot, 'gemini-config')
    const convId = 'conv-heartbeat-tmux-001'
    const calls: Array<{ target: string; key: string; value: string }> = []
    const setTmuxOption = (target: string, key: string, value: string) => {
      calls.push({ target, key, value })
    }

    // 1. 测试插件安装与探测
    assert.equal((await detectHeartbeatPlugin(fakeConfigRoot, tmpRoot)).installed, false)
    const installed = await installHeartbeatPlugin(fakeConfigRoot)
    assert.equal(installed.ok, true)
    assert.equal((await detectHeartbeatPlugin(fakeConfigRoot, tmpRoot)).installed, true)

    // 2. SessionStart -> @status: idle
    const resStart = handleHookPayload(
      { conversationId: convId, hookEventName: 'SessionStart' },
      { tmuxTarget: '%7', setTmuxOption },
    )
    assert.deepEqual(resStart, {})

    // 3. PreToolUse -> 返回 decision: allow，并写入 @status=running 与 @title
    const resPreTool = handleHookPayload(
      {
        conversationId: convId,
        lastUserInput: '<USER_REQUEST>\n编写这个 agy-session-heartbeat 插件\n</USER_REQUEST>',
        hookEventName: 'PreToolUse',
      },
      { tmuxTarget: '%7', setTmuxOption },
    )
    assert.deepEqual(resPreTool, { decision: 'allow' })

    // 4. Stop -> @status: idle
    handleHookPayload(
      { conversationId: convId, hookEventName: 'Stop' },
      { tmuxTarget: '%7', setTmuxOption },
    )

    assert.deepEqual(calls, [
      { target: '%7', key: '@status', value: 'idle' },
      { target: '%7', key: '@status', value: 'running' },
      { target: '%7', key: '@title', value: '编写这个 agy-session-heartbeat 插件' },
      { target: '%7', key: '@status', value: 'idle' },
    ])

    // 5. 测试本地登记移除时触发退出钩子
    const exited: Array<{ sessionId: string; tmuxPane: string | null; wasManagedWeb: boolean }> = []
    setSessionExitHook((info) => exited.push(info))
    registerLocalSession({
      id: convId,
      kind: 'chat',
      cwd: '/data/dev/ursi-flow',
      title: '测试退出清理',
      firstMessage: null,
      model: 'pro',
      mode: 'auto',
      effort: 'medium',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      pid: process.pid,
      status: 'idle',
      tmuxPane: '%7',
    })
    assert.ok(listAgySessions().some((s) => s.id === convId))

    removeLocalSession(convId)
    await syncAgySessions()
    assert.equal(listAgySessions().some((s) => s.id === convId), false)
    assert.ok(
      exited.some(
        (item) => item.sessionId === convId && item.tmuxPane === '%7' && item.wasManagedWeb === true,
      ),
    )
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})
