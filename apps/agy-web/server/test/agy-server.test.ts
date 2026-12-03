import assert from 'node:assert/strict'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { getAgyCliConfig, parseAgyModelsOutput } from '../src/agy-config.ts'
import {
  handleHookPayload,
} from '../../plugin/agy-session-heartbeat/heartbeat.mjs'
import {
  applyHeartbeatFileDelta,
  applyPresenceLocks,
  applySummaryRows,
  detectHeartbeatPlugin,
  endDetachedLocalSession,
  extractCleanUserPrompt,
  getAgySession,
  installHeartbeatPlugin,
  listAgySessions,
  parsePresenceScanOutput,
  readHeartbeatFiles,
  registerLocalSession,
  releaseLocalSessionPty,
  retainLocalSessionPty,
  scanPresenceLocksLocal,
  stopRemoteDevice,
  removeHeartbeatFile,
  removeLocalSession,
  resolveLocalCwd,
  setSessionExitHook,
  syncAgySessions,
  tmuxSessionNameOf,
} from '../src/live-sessions.ts'
import { buildAgyTerminalCommand, buildPtyEnv, decodeWsFrames, encodeWsText } from '../src/pty-bridge.ts'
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

  // 磁盘上已有对话且不是新建：带 --conversation 续聊
  const now = Date.now()
  applySummaryRows(
    'dev-cmd-test',
    '/home/test/.gemini/antigravity-cli',
    new Map([
      [
        'resume-conv',
        {
          conversationId: 'resume-conv',
          title: '续聊',
          preview: 'hi',
          stepCount: 9,
          lastModifiedTimeMs: now,
          lastUserInputTimeMs: now,
          workspaceUris: ['/data/dev/ursi-flow'],
          status: 'CASCADE_RUN_STATUS_IDLE',
          projectId: '',
          agentName: '',
          parentConversationId: '',
          notFullyIdle: false,
        },
      ],
    ]),
  )
  const resume = buildAgyTerminalCommand({
    sessionId: 'resume-conv',
    isNew: false,
    cwd: '/data/dev/ursi-flow',
    cols: 80,
    rows: 24,
  })
  assert.ok(resume.command[2].includes("'--conversation' 'resume-conv'"), resume.command[2])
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

test('scanPresenceLocksLocal 只认有进程持有的锁，锁文件残留不算活跃', async () => {
  if (process.platform !== 'linux') return
  const tmp = mkdtempSync(join(tmpdir(), 'agy-presence-'))
  try {
    const presence = join(tmp, 'presence')
    mkdirSync(presence, { recursive: true })
    // 残留锁：文件在，没人持有
    writeFileSync(join(presence, 'stale-conv.lock'), '')
    // 活跃锁：由本进程持有一个写 fd
    const held = openSync(join(presence, 'held-conv.lock'), 'w')
    try {
      const found = await scanPresenceLocksLocal(tmp)
      assert.equal(found.has('stale-conv'), false)
      const info = found.get('held-conv')
      assert.ok(info)
      assert.equal(info.pid, process.pid)
      assert.equal(info.cwd, process.cwd())
    } finally {
      closeSync(held)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('applyPresenceLocks 决定活跃性：锁出现即进列表，锁消失即移除，心跳不单独撑活跃', () => {
  const id = 'lock-lifecycle-conv'
  const now = Date.now()
  const home = '/home/test/.gemini/antigravity-cli'
  applySummaryRows('dev-lock-test', home, new Map())
  applyPresenceLocks('dev-lock-test', home, new Map())
  // 只有心跳、没有锁：不进活跃列表
  applyHeartbeatFileDelta('dev-lock-test', home, {
    upserts: [
      {
        name: `${id}.json`,
        content: JSON.stringify({
          sessionId: id,
          host: 'other-host',
          pid: 4242,
          cwd: '/srv/app',
          status: 'running',
          startedAt: now,
          updatedAt: now,
          phase: { category: 'output', substate: 'talking', since: now },
        }),
      },
    ],
    removes: [],
  })
  assert.equal(listAgySessions().some((s) => s.id === id), false)

  // 锁出现：进入列表，cwd 来自进程 cwd，心跳阶段合流
  applyPresenceLocks(
    'dev-lock-test',
    home,
    new Map([[id, { conversationId: id, pid: 4242, cwd: '/srv/app', tmuxPane: '%3' }]]),
  )
  const live = listAgySessions().find((s) => s.id === id)
  assert.ok(live)
  assert.equal(live.locationUri, 'ssh://dev-lock-test/srv/app')
  assert.equal(live.cwd, 'ssh://dev-lock-test/srv/app')
  assert.equal(live.telemetry.phase.substate, 'talking')
  assert.equal(live.telemetry.tmuxPane, '%3')
  assert.equal(live.state, 'running')
  assert.equal(live.originated, null)
  assert.equal(live.capabilities.occupied, true)

  // 锁消失：移除
  applyPresenceLocks('dev-lock-test', home, new Map())
  assert.equal(listAgySessions().some((s) => s.id === id), false)
  stopRemoteDevice('dev-lock-test')
})

test('Web 打开的 TUI 在 agy 拿到锁之前留在列表里，页面断开后从未见锁才撤登记', () => {
  const id = 'web-tui-starting-conv'
  const now = Date.now()
  const home = '/home/test/.gemini/antigravity-cli'
  registerLocalSession({
    id,
    kind: 'chat',
    cwd: '/data/dev/ursi-flow',
    title: '启动中',
    firstMessage: null,
    model: null,
    mode: 'auto',
    effort: null,
    startedAt: now,
    updatedAt: now,
    pid: process.pid,
    status: 'idle',
  })
  // 模拟 agy 还在信任目录 / 登录检查：10 秒内锁扫描一直空
  for (let i = 0; i < 5; i += 1) {
    applyPresenceLocks(null, home, new Map())
    assert.ok(listAgySessions().some((s) => s.id === id), `第 ${i} 次扫描后会话不该消失`)
  }
  // 页面断开后 PTY 结束，但进程从未被锁探测到：撤掉空登记
  assert.equal(endDetachedLocalSession(id), true)
  assert.equal(listAgySessions().some((s) => s.id === id), false)

  // 再注册一次，这次锁出现了；页面断开后 PTY 结束，登记保留，由锁扫描接管
  registerLocalSession({
    id,
    kind: 'chat',
    cwd: '/data/dev/ursi-flow',
    title: '已起',
    firstMessage: null,
    model: null,
    mode: 'auto',
    effort: null,
    startedAt: now,
    updatedAt: now,
    pid: process.pid,
    status: 'idle',
  })
  applyPresenceLocks(
    null,
    home,
    new Map([[id, { conversationId: id, pid: 4242, cwd: '/data/dev/ursi-flow', tmuxPane: '%9' }]]),
  )
  assert.equal(endDetachedLocalSession(id), false)
  const live = listAgySessions().find((s) => s.id === id)
  assert.ok(live)
  assert.equal(live.originated, 'web')
  assert.equal(live.telemetry.tmuxPane, '%9')
  // 进程退出：锁消失后自动从活跃列表移除（即使未手动调 removeLocalSession）
  applyPresenceLocks(null, home, new Map())
  assert.equal(listAgySessions().some((s) => s.id === id), false)

  // 新建会话场景：Web 临时 id 与 agy 真实 conversationId 不同，通过 tmuxSession 合并为一，不额外冒出外部会话
  const tempId = 'web-temp-new-0001'
  const realConvId = 'real-agy-conv-9999'
  registerLocalSession({
    id: tempId,
    kind: 'chat',
    cwd: '/data/dev/ursi-flow',
    title: '新会话',
    firstMessage: null,
    model: null,
    mode: 'auto',
    effort: null,
    startedAt: now,
    updatedAt: now,
    pid: process.pid,
    status: 'idle',
  })
  applyPresenceLocks(
    null,
    home,
    new Map([
      [
        realConvId,
        {
          conversationId: realConvId,
          pid: 5353,
          cwd: '/data/dev/ursi-flow',
          tmuxPane: '%12',
          tmuxSession: tmuxSessionNameOf(tempId),
        },
      ],
    ]),
  )
  const merged = listAgySessions().filter((s) => s.id === tempId || s.id === realConvId)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].id, tempId)
  assert.equal(merged[0].originated, 'web')
  assert.equal(merged[0].capabilities.occupied, false)
  assert.equal(merged[0].telemetry.tmuxPane, '%12')

  // 真实锁消失：合并后的会话随之移除
  applyPresenceLocks(null, home, new Map())
  assert.equal(listAgySessions().some((s) => s.id === tempId || s.id === realConvId), false)

  // 超过 30 秒启动宽限期仍未见锁：无活跃 PTY 的僵尸登记自动清理
  const staleTempId = 'web-temp-stale-0002'
  registerLocalSession({
    id: staleTempId,
    kind: 'chat',
    cwd: '/data/dev/ursi-flow',
    title: '超时未起',
    firstMessage: null,
    model: null,
    mode: 'auto',
    effort: null,
    startedAt: now - 35_000,
    updatedAt: now - 35_000,
    pid: process.pid,
    status: 'idle',
  })
  applyPresenceLocks(null, home, new Map())
  assert.equal(listAgySessions().some((s) => s.id === staleTempId), false)

  // 有活跃 PTY 时，即使停留在欢迎页超过 30 秒且尚未拿到锁，也必须留在列表里不得误杀
  const activePtyId = 'web-active-pty-welcome-0003'
  registerLocalSession({
    id: activePtyId,
    kind: 'chat',
    cwd: '/data/dev/ursi-flow',
    title: '欢迎页等待中',
    firstMessage: null,
    model: null,
    mode: 'auto',
    effort: null,
    startedAt: now - 120_000,
    updatedAt: now - 120_000,
    pid: process.pid,
    status: 'idle',
  })
  retainLocalSessionPty(activePtyId)
  applyPresenceLocks(null, home, new Map())
  assert.equal(listAgySessions().some((s) => s.id === activePtyId), true)

  // PTY 释放且仍未见锁并已超宽限期后，才清理登记
  releaseLocalSessionPty(activePtyId)
  applyPresenceLocks(null, home, new Map())
  assert.equal(listAgySessions().some((s) => s.id === activePtyId), false)
})

test('parsePresenceScanOutput 解析 id pid cwd pane tmuxSession 列并忽略坏行', () => {
  const out = ['a\t11\t/home/x\t%0\tagy-123', 'b\t22\t/home/y\t', 'bad\tx\t\t', ''].join('\n')
  const m = parsePresenceScanOutput(out)
  assert.deepEqual([...m.keys()], ['a', 'b'])
  assert.equal(m.get('a')?.tmuxPane, '%0')
  assert.equal(m.get('a')?.tmuxSession, 'agy-123')
  assert.equal(m.get('b')?.tmuxSession, null)
  assert.equal(m.get('b')?.tmuxPane, null)
  assert.equal(m.get('b')?.cwd, '/home/y')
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

  const encoded = encodeWsText('{"type":"input","data":"ls\\r"}')
  const decoded = decodeWsFrames(encoded)
  assert.equal(decoded.frames.length, 1)
  assert.equal(decoded.frames[0].opcode, 1)
  assert.equal(decoded.frames[0].payload.toString('utf8'), '{"type":"input","data":"ls\\r"}')
})

test('agy-session-heartbeat 插件在各生命周期 Hook 下产出 v2 心跳文件并可被服务端读取', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-hb-test-'))
  try {
    const fakeAgyHome = join(tmpRoot, 'agy-home')
    const fakeConfigRoot = join(tmpRoot, 'gemini-config')
    const convId = 'conv-heartbeat-v2-001'
    const hostInfo = { pid: process.pid, tmuxPane: '%7' }

    // 1. 测试插件安装与探测
    assert.equal((await detectHeartbeatPlugin(fakeConfigRoot, tmpRoot)).installed, false)
    const installed = await installHeartbeatPlugin(fakeConfigRoot)
    assert.equal(installed.ok, true)
    assert.equal((await detectHeartbeatPlugin(fakeConfigRoot, tmpRoot)).installed, true)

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

    const hbMap = await readHeartbeatFiles(fakeAgyHome)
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
    const afterStop = (await readHeartbeatFiles(fakeAgyHome)).get(convId)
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
      startedAt: Date.now(),
      updatedAt: Date.now(),
      pid: process.pid,
      status: 'idle',
    })
    await syncAgySessions(fakeAgyHome)
    assert.ok(listAgySessions().some((s) => s.id === convId))

    await removeHeartbeatFile(convId, fakeAgyHome)
    removeLocalSession(convId)
    await syncAgySessions(fakeAgyHome)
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
