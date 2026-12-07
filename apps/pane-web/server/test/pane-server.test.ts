import assert from 'node:assert/strict'
import test from 'node:test'
import { PaneConfigRegistry, defaultPaneConfigRegistry } from '../src/config-registry.ts'
import { buildPaneTerminalLaunch } from '../src/pty-bridge.ts'
import {
  applyScopeTmuxRecords,
  classifyTmuxRecords,
  getPaneSession,
  listPaneSessions,
  onPaneCollectionChange,
  resolvePaneLocation,
  stopRemoteDevice,
} from '../src/session-hub.ts'

test('PaneConfigRegistry 校验 prefix 唯一性并列出内置配置', () => {
  const summaries = defaultPaneConfigRegistry.listSummaries()
  assert.deepEqual(
    summaries.map((s) => `${s.id}:${s.prefix}`),
    ['shell:sh', 'agy:agy', 'pi:pi'],
  )

  const reg = new PaneConfigRegistry([])
  reg.register({ id: 'a', label: 'A', prefix: 'pa', buildCommand: () => ({ argv: ['sh'] }) })
  assert.throws(
    () => reg.register({ id: 'b', label: 'B', prefix: 'pa', buildCommand: () => ({ argv: ['sh'] }) }),
    /prefix 冲突/,
  )
})

test('resolvePaneLocation 规范化本机与 ssh:// 位置 URI', () => {
  const local = resolvePaneLocation('file:///data/dev/ursi-flow')
  assert.equal(local.kind, 'local')
  assert.equal(local.cwd, '/data/dev/ursi-flow')
  assert.equal(local.locationUri, 'file:///data/dev/ursi-flow')

  const remote = resolvePaneLocation('ssh://mac-studio/srv/app')
  assert.equal(remote.kind, 'ssh')
  assert.equal(remote.device, 'mac-studio')
  assert.equal(remote.cwd, '/srv/app')
  assert.equal(remote.locationUri, 'ssh://mac-studio/srv/app')
})

test('buildPaneTerminalLaunch 按 Pane Config 拼装命令与 tmux 启动脚本', () => {
  const agyLaunch = buildPaneTerminalLaunch({
    sessionId: 'sess-agy-001',
    configId: 'agy',
    cwd: 'ssh://devbox/repo',
    isNew: true,
    options: { model: 'pro', prompt: '检查构建' },
  })
  assert.equal(agyLaunch.config.id, 'agy')
  assert.equal(agyLaunch.launch.tmuxSession, 'agy-sess-agy-001')
  assert.match(agyLaunch.launch.command[2], /'--model' 'pro' '-i' '检查构建'/)

  const shellLaunch = buildPaneTerminalLaunch({
    sessionId: 'sess-sh-001',
    configId: 'shell',
    cwd: 'ssh://devbox/repo',
    isNew: true,
  })
  assert.equal(shellLaunch.launch.tmuxSession, 'sh-sess-sh-001')
  assert.match(shellLaunch.launch.command[2], /@ursi_session_id 'sess-sh-001'/)
  assert.doesNotMatch(shellLaunch.launch.command[2], /new-session .* -- /)
})

test('applyScopeTmuxRecords 统一投影多前缀会话并推送 upserted/removed 增量事件', () => {
  const events: Array<{ upserted: string[]; removed: string[] }> = []
  const unsub = onPaneCollectionChange((ch) => {
    events.push({ upserted: ch.upserted.map((u) => u.id), removed: ch.removed })
  })

  try {
    applyScopeTmuxRecords('dev-hub-test', [
      {
        configId: 'agy',
        prefix: 'agy',
        label: 'Antigravity',
        records: new Map([
          [
            'hub-1',
            {
              sessionId: 'hub-1',
              tmuxSession: 'agy-hub-1',
              tmuxPane: '%10',
              panePid: 1111,
              cwd: '/srv/app',
              locationUri: 'ssh://dev-hub-test/srv/app',
              device: 'dev-hub-test',
              cmd: 'agy',
              status: 'running',
              title: '开发任务',
            },
          ],
        ]),
      },
      {
        configId: 'shell',
        prefix: 'sh',
        label: '终端',
        records: new Map([
          [
            'hub-2',
            {
              sessionId: 'hub-2',
              tmuxSession: 'sh-hub-2',
              tmuxPane: '%11',
              panePid: 1112,
              cwd: '/srv/app',
              locationUri: 'ssh://dev-hub-test/srv/app',
              device: 'dev-hub-test',
              cmd: 'zsh',
              status: null,
              title: null,
            },
          ],
        ]),
      },
    ])

    const agyEntity = getPaneSession('hub-1')
    assert.ok(agyEntity)
    assert.equal(agyEntity.configId, 'agy')
    assert.equal(agyEntity.status, 'running')
    assert.equal(agyEntity.title, '开发任务')
    assert.equal(agyEntity.cmd, 'agy')

    const shEntity = getPaneSession('hub-2')
    assert.ok(shEntity)
    assert.equal(shEntity.status, 'idle')
    assert.equal(shEntity.cmd, 'zsh')

    applyScopeTmuxRecords('dev-hub-test', [
      { configId: 'agy', prefix: 'agy', label: 'Antigravity', records: new Map() },
      { configId: 'shell', prefix: 'sh', label: '终端', records: new Map() },
    ])
    assert.equal(listPaneSessions().some((s) => s.id === 'hub-1' || s.id === 'hub-2'), false)
    assert.ok(events.some((e) => e.upserted.includes('hub-1') && e.upserted.includes('hub-2')))
    assert.ok(events.some((e) => e.removed.includes('hub-1') && e.removed.includes('hub-2')))
  } finally {
    unsub()
    stopRemoteDevice('dev-hub-test')
  }
})

test('classifyTmuxRecords 将未匹配任何前缀的会话默认归入 shell', () => {
  const records = new Map([
    [
      'ces',
      {
        sessionId: 'ces',
        tmuxSession: 'ces',
        tmuxPane: '%104',
        panePid: 73841,
        cwd: '/private/tmp',
        locationUri: 'file:///private/tmp',
        device: null,
        cmd: 'zsh',
        status: null,
        title: null,
      },
    ],
  ])
  const groups = classifyTmuxRecords(records)
  const shellGroup = groups.find((g) => g.configId === 'shell')
  assert.ok(shellGroup)
  assert.equal(shellGroup.records.get('ces')?.tmuxSession, 'ces')
})
