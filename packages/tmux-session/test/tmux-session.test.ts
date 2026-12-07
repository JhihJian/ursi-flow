import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildPtyEnv,
  buildTmuxLaunch,
  killTmuxSession,
  parseTmuxLsOutput,
  scanTmuxSessions,
  scanTmuxSessionsStrict,
  tmuxSessionNameOf,
  type TmuxExecEngine,
} from '../src/index.ts'

test('tmuxSessionNameOf 生成确定性的受管会话名并过滤非法字符', () => {
  assert.equal(tmuxSessionNameOf('agy', '08b7c068-68b6-4ba5-a317-5a180592c8e4'), 'agy-08b7c068-68b')
  assert.equal(tmuxSessionNameOf('pi', 'sess/123:abc'), 'pi-sess123abc')
})

test('buildPtyEnv 在缺失 UTF-8 locale 时兜底 en_US.UTF-8，已有时保留原值并合并 extra', () => {
  assert.deepEqual(buildPtyEnv({}), {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
    LC_CTYPE: 'en_US.UTF-8',
  })
  assert.deepEqual(buildPtyEnv({ LANG: 'zh_CN.UTF-8' }, { CUSTOM: '1' }), {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    CUSTOM: '1',
  })
})

test('buildTmuxLaunch 生成要求 tmux 存在、写入元信息并支持环境变量的启动脚本', () => {
  const launch = buildTmuxLaunch({
    prefix: 'pi',
    sessionId: 'full-session-id-0001',
    locationUri: 'ssh://mac-studio/data/work',
    cwd: '/data/work',
    argv: ['pi', '--session-id', 'full-session-id-0001'],
    commandEnv: { PI_CODING_AGENT_DIR: '/home/u/.pi/agent' },
    tmuxPane: '%7',
  })
  assert.equal(launch.tmuxSession, 'pi-full-session')
  assert.equal(launch.command[0], 'sh')
  assert.equal(launch.command[1], '-lc')
  const script = launch.command[2]
  assert.match(script, /command -v tmux/)
  assert.match(script, /tmux list-panes -a/)
  assert.match(script, /@ursi_session_id 'full-session-id-0001'/)
  assert.match(script, /@ursi_cwd 'ssh:\/\/mac-studio\/data\/work'/)
  assert.match(script, /env 'PI_CODING_AGENT_DIR=\/home\/u\/\.pi\/agent' 'pi' '--session-id' 'full-session-id-0001'/)

  const defaultShellLaunch = buildTmuxLaunch({
    prefix: 'sh',
    sessionId: 'sh-default-001',
    locationUri: 'ssh://maco/home/jhihjian',
    cwd: '/home/jhihjian',
    argv: [],
  })
  assert.doesNotMatch(defaultShellLaunch.command[2], /new-session .* -- /)
  assert.match(defaultShellLaunch.command[2], /\) && \{ \{ tmux -u set-option/)
})

test('parseTmuxLsOutput 解析 tmux ls 原生字段与 @status/@title 并过滤前缀', () => {
  const stdout = [
    'other-123\t/tmp\tzsh\t\t\t%1\t100\t\t',
    'agy-abc123456789\t/repo\tagy\trunning\t修复测试\t%3\t201\tabc123456789-full\tfile:///repo',
    'agy-fallback\t/work\tnode\tidle\t\t%4\t202\t\t',
  ].join('\n')

  const localMap = parseTmuxLsOutput(stdout, 'agy', null)
  assert.equal(localMap.size, 2)
  const first = localMap.get('abc123456789-full')
  assert.ok(first)
  assert.equal(first.tmuxPane, '%3')
  assert.equal(first.cmd, 'agy')
  assert.equal(first.status, 'running')
  assert.equal(first.title, '修复测试')
  assert.equal(first.cwd, '/repo')

  const second = localMap.get('fallback')
  assert.ok(second)
  assert.equal(second.status, 'idle')
  assert.equal(second.title, null)
  assert.equal(second.locationUri, 'file:///work')

  const remoteMap = parseTmuxLsOutput('agy-rem1\t/srv/app\tagy\trunning\t远程\t%5\t300\t\t', 'agy', 'devbox')
  assert.equal(remoteMap.get('rem1')?.locationUri, 'ssh://devbox/srv/app')
  assert.equal(remoteMap.get('rem1')?.device, 'devbox')

  const allMap = parseTmuxLsOutput(stdout, '*', null)
  assert.equal(allMap.size, 3)
  assert.equal(allMap.get('other-123')?.tmuxSession, 'other-123')
})

test('scanTmuxSessionsStrict 通过 tmux ls | grep 执行并在底层失败时抛错', async () => {
  const calls: Array<{ uri: string; cmd: string; args: string[] }> = []
  const okEngine: TmuxExecEngine = {
    async exec(uri, cmd, args) {
      calls.push({ uri, cmd, args })
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  }
  const empty = await scanTmuxSessionsStrict(okEngine, 'agy')
  assert.equal(empty.size, 0)
  assert.equal(calls[0].cmd, 'sh')
  assert.match(calls[0].args[1], /^tmux ls -F .* \| grep '\^agy-' \|\| true$/)

  const failEngine: TmuxExecEngine = {
    async exec() {
      return { exitCode: 255, stdout: '', stderr: 'ssh: connect to host badhost failed' }
    },
  }
  await assert.rejects(() => scanTmuxSessionsStrict(failEngine, 'agy', 'ssh://badhost/'))
  const fallback = await scanTmuxSessions(failEngine, 'agy', 'ssh://badhost/')
  assert.equal(fallback.size, 0)
})

test('killTmuxSession 调用 tmux kill-session 针对受管会话名', async () => {
  const calls: Array<{ uri: string; cmd: string; args: string[] }> = []
  const engine: TmuxExecEngine = {
    async exec(uri, cmd, args) {
      calls.push({ uri, cmd, args })
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  }
  const ok = await killTmuxSession(engine, 'agy', '08b7c068-68b6-4ba5', 'ssh://devbox/repo')
  assert.equal(ok, true)
  assert.deepEqual(calls, [
    { uri: 'ssh://devbox/repo', cmd: 'tmux', args: ['kill-session', '-t', 'agy-08b7c068-68b'] },
  ])
})
