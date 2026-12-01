import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { getAgyCliConfig, parseAgyModelsOutput } from '../src/agy-config.ts'
import {
  handleHookPayload,
} from '../../plugin/agy-session-heartbeat/heartbeat.mjs'
import {
  applyHeartbeatFileDelta,
  applySummaryRows,
  detectHeartbeatPlugin,
  extractCleanUserPrompt,
  getAgySession,
  installHeartbeatPlugin,
  listAgySessions,
  readHeartbeatFiles,
  registerLocalSession,
  removeHeartbeatFile,
  removeLocalSession,
  resolveLocalCwd,
  setSessionExitHook,
  syncAgySessions,
  tmuxSessionNameOf,
} from '../src/live-sessions.ts'
import { buildAgyTerminalCommand, decodeWsFrames, encodeWsText } from '../src/pty-bridge.ts'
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

test('applyHeartbeatFileDelta 支持 O(1) 单文件增量更新与移除', () => {
  const now = Date.now()
  applySummaryRows(
    'dev-delta-test',
    '/home/test/.gemini/antigravity-cli',
    new Map([
      [
        'conv-delta-1',
        {
          conversationId: 'conv-delta-1',
          title: '测试增量会话',
          preview: 'hello',
          stepCount: 3,
          lastModifiedTimeMs: now,
          lastUserInputTimeMs: now,
          workspaceUris: ['/data/dev/ursi-flow'],
          status: 'RUNNING',
          projectId: '',
          agentName: 'gemini-4-hydrogen',
          parentConversationId: '',
          notFullyIdle: false,
        },
      ],
    ]),
  )

  applyHeartbeatFileDelta('dev-delta-test', '/home/test/.gemini/antigravity-cli', {
    upserts: [
      {
        name: 'conv-delta-1.json',
        content: JSON.stringify({
          sessionId: 'conv-delta-1',
          host: 'dev-delta-test',
          pid: 12345,
          cwd: '/data/dev/ursi-flow',
          status: 'running',
          updatedAt: now,
          phase: {
            category: 'output',
            substate: 'talking',
            since: now,
            metrics: { inputTokens: 10, outputTps: null, streamingOutputTokens: 5 },
          },
        }),
      },
    ],
    removes: [],
  })

  const active = getAgySession('conv-delta-1')
  assert.ok(active)
  assert.equal(active.state, 'running')
  assert.equal(active.title, '测试增量会话')

  applyHeartbeatFileDelta('dev-delta-test', '/home/test/.gemini/antigravity-cli', {
    upserts: [],
    removes: ['conv-delta-1.json'],
  })
  assert.equal(listAgySessions({ includeHistory: false }).some((s) => s.id === 'conv-delta-1'), false)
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
  assert.equal(session.cwd, '/srv/app')
  assert.equal(session.locationUri, 'ssh://nm105/srv/app')
  assert.equal(session.projectName, 'app')
  removeLocalSession(id)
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

test('tmuxSessionNameOf 与 WebSocket 帧编解码正确工作', () => {
  assert.equal(tmuxSessionNameOf('08b7c068-68b6-4ba5-a317-5a180592c8e4'), 'agy-08b7c068-68b')

  const cmd = buildAgyTerminalCommand({
    sessionId: 'test-new-conv-1234',
    isNew: true,
    cwd: '/data/dev/ursi-flow',
    cols: 120,
    rows: 36,
    model: 'pro',
    mode: 'auto',
    effort: 'medium',
  })
  assert.equal(cmd.cwd, '/data/dev/ursi-flow')
  assert.ok(cmd.command.includes('--model'))
  assert.ok(cmd.command.includes('pro'))

  const encoded = encodeWsText('{"type":"input","data":"ls\\r"}')
  const decoded = decodeWsFrames(encoded)
  assert.equal(decoded.frames.length, 1)
  assert.equal(decoded.frames[0].opcode, 1)
  assert.equal(decoded.frames[0].payload.toString('utf8'), '{"type":"input","data":"ls\\r"}')
})

test('agy-session-heartbeat 插件在各生命周期 Hook 下产出 v2 心跳文件并可被服务端读取', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-hb-test-'))
  try {
    const fakeAgyHome = join(tmpRoot, 'agy-home')
    const fakeConfigRoot = join(tmpRoot, 'gemini-config')
    const convId = 'conv-heartbeat-v2-001'
    const hostInfo = { pid: process.pid, tmuxPane: '%7' }

    // 1. 测试插件安装与探测
    assert.equal(detectHeartbeatPlugin(fakeConfigRoot, tmpRoot).installed, false)
    const installed = installHeartbeatPlugin(fakeConfigRoot)
    assert.equal(installed.ok, true)
    assert.equal(detectHeartbeatPlugin(fakeConfigRoot, tmpRoot).installed, true)

    // 2. SessionStart -> status: idle, phase: wait_user
    const resStart = handleHookPayload(
      {
        conversationId: convId,
        workspacePaths: ['/data/dev/ursi-flow'],
        cwd: '/data/dev/ursi-flow',
        modelName: 'gemini-4-argon-medium',
        hookEventName: 'SessionStart',
      },
      { agyHome: fakeAgyHome, hostInfo, now: 1000 },
    )
    assert.deepEqual(resStart, {})

    // 3. PreToolUse -> 返回 decision: allow，心跳切换为 wait_tool
    const resPreTool = handleHookPayload(
      {
        conversationId: convId,
        cwd: '/data/dev/ursi-flow',
        modelName: 'gemini-4-argon-medium',
        lastUserInput: '<USER_REQUEST>\n编写这个 agy-session-heartbeat 插件\n</USER_REQUEST>',
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'tool_1',
          name: 'run_command',
          args: {
            CommandLine: 'npm test',
            toolSummary: 'Run unit tests',
          },
        },
      },
      { agyHome: fakeAgyHome, hostInfo, now: 2000 },
    )
    assert.deepEqual(resPreTool, { decision: 'allow' })

    const hbMap = readHeartbeatFiles(fakeAgyHome)
    const beat = hbMap.get(convId)
    assert.ok(beat)
    assert.equal(beat.status, 'running')
    assert.equal(beat.pid, process.pid)
    assert.equal(beat.tmuxPane, '%7')
    assert.equal(beat.firstMessage, '编写这个 agy-session-heartbeat 插件')
    assert.equal(beat.latestMessage, '编写这个 agy-session-heartbeat 插件')
    assert.equal(beat.model, 'google/gemini-4-argon-medium')
    assert.equal(beat.phase.category, 'wait')
    assert.equal(beat.phase.substate, 'wait_tool')
    if (beat.phase.category === 'wait') {
      assert.equal(beat.phase.toolName, 'run_command')
      assert.equal(beat.phase.toolDetail, 'Run unit tests')
    }

    // 4. Stop -> 恢复为 idle / wait_user
    handleHookPayload(
      {
        conversationId: convId,
        cwd: '/data/dev/ursi-flow',
        hookEventName: 'Stop',
      },
      { agyHome: fakeAgyHome, hostInfo, now: 3000 },
    )
    const afterStop = readHeartbeatFiles(fakeAgyHome).get(convId)
    assert.ok(afterStop)
    assert.equal(afterStop.status, 'idle')
    assert.equal(afterStop.phase.category, 'wait')
    assert.equal(afterStop.phase.substate, 'wait_user')

    // 校验磁盘文件原始 v2 字段完整性
    const rawJson = JSON.parse(
      readFileSync(join(fakeAgyHome, 'state', 'running-sessions', `${convId}.json`), 'utf8'),
    )
    assert.equal(rawJson.version, 2)
    assert.equal(rawJson.sessionId, convId)

    // 5. 测试进程退出/移除时自动清理心跳文件与触发退出钩子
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
      startedAt: 1000,
      updatedAt: 3000,
      pid: process.pid,
      status: 'idle',
    })
    syncAgySessions(fakeAgyHome)
    assert.ok(listAgySessions().some((s) => s.id === convId))

    removeHeartbeatFile(convId, fakeAgyHome)
    removeLocalSession(convId)
    syncAgySessions(fakeAgyHome)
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

test('parseAgyModelsOutput 与 getAgyCliConfig 正确读取 settings.json 并解析 agy models 输出', async () => {
  const sampleOutput = [
    '\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    'gemini-pro-orchestrator        Orchestrator (Carbon)',
  ].join('\n')

  const parsed = parseAgyModelsOutput(sampleOutput)
  assert.equal(parsed.length, 3)
  assert.deepEqual(parsed[0], {
    id: 'gemini-4-hydrogen-medium',
    label: 'Gemini 4 Hydrogen (Medium)',
    effortSuffix: 'medium',
  })
  assert.deepEqual(parsed[2], {
    id: 'gemini-pro-orchestrator',
    label: 'Orchestrator (Carbon)',
    effortSuffix: null,
  })

  const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-cfg-test-'))
  try {
    writeFileSync(
      join(tmpRoot, 'settings.json'),
      JSON.stringify({
        model: 'Gemini 4 Hydrogen (Medium)',
        toolPermission: 'always-proceed',
        colorScheme: 'dark',
      }),
      'utf8',
    )
    const cfg = await getAgyCliConfig({
      agyHome: tmpRoot,
      listModels: async () => sampleOutput,
    })
    assert.ok(cfg.defaultCwd.length > 0)
    assert.equal(cfg.defaults.model, 'gemini-4-hydrogen-medium')
    assert.equal(cfg.defaults.mode, 'auto')
    assert.equal(cfg.defaults.effort, '')
    assert.equal(cfg.models.length, 3)
    assert.ok(cfg.modes.some((m) => m.id === 'accept-edits'))
    assert.ok(cfg.modes.some((m) => m.id === 'plan'))
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})
