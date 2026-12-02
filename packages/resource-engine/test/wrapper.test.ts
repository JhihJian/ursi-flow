/**
 * TS 封装层的契约测试：不依赖远程设备，只用本机位置。
 * 守住三件事：进程能力的 cwd 语义、`~` 展开、Git 子出口的形状。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ResourceEngine, ResourceEngineError } from '../ts/index.ts'
import type { GitExtension } from '../ts/git.ts'

const engine = new ResourceEngine()

test('exec 在指定目录里执行，cwd 是一个位置而不是「根下的一段」', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-exec-'))
  try {
    const out = await engine.exec(`file://${tmp}`, 'sh', ['-c', 'pwd'])
    assert.equal(out.exitCode, 0)
    // macOS 的 /tmp 是 /private/tmp 的链接，realpath 后比较
    assert.equal(out.stdout.trim(), fs.realpathSync(tmp))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('exec 的 cwd 必须是已存在的目录', async () => {
  const missing = `file://${os.tmpdir()}/ursi-missing-${process.pid}`
  await assert.rejects(engine.exec(missing, 'true'), (err: unknown) => {
    assert.ok(err instanceof ResourceEngineError)
    assert.equal(err.code, 'not_found')
    return true
  })
})

test('exec 在 ~ 里执行：本机位置接受 ~ 简写，解析时按本机展开', async () => {
  // 位置契约：`file://~` 不是合法 URI（`~` 会被当成设备名），本机 home 简写只在裸路径形态下接受。
  const out = await engine.exec('~', 'sh', ['-c', 'pwd'])
  assert.equal(out.stdout.trim(), fs.realpathSync(os.homedir()))
})

test('openPty 在指定目录里起终端，通过 resize 与 write 控制它', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-pty-'))
  try {
    const chunks: Buffer[] = []
    const handle = await engine.openPty(
      `file://${tmp}`,
      { command: 'sh', args: ['-c', 'pwd; read line; echo "GOT:$line"'], cols: 80, rows: 24 },
      (ev) => {
        if (ev.kind === 'data' && ev.data) chunks.push(ev.data)
      },
    )
    handle.resize(100, 30)
    await new Promise((r) => setTimeout(r, 300))
    handle.write('hello\n')
    await new Promise((r) => setTimeout(r, 500))
    handle.close()
    const text = Buffer.concat(chunks).toString('utf8')
    assert.match(text, /GOT:hello/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('spawn 分离 stdout/stderr、支持 writeStdin/closeStdin 与 env', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-spawn-io-'))
  try {
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let exitEv: { exitCode?: number; timedOut?: boolean } | null = null
    const done = new Promise<void>((resolve) => {
      void engine
        .spawn(
          `file://${tmp}`,
          {
            command: 'sh',
            args: [
              '-c',
              'pwd; echo "ENV:$URSI_SPAWN_VAR"; while IFS= read -r line; do echo "OUT:$line"; echo "ERR:$line" >&2; done',
            ],
            env: { URSI_SPAWN_VAR: 'ok' },
          },
          (ev) => {
            if (ev.kind === 'stdout' && ev.data) stdout.push(ev.data)
            else if (ev.kind === 'stderr' && ev.data) stderr.push(ev.data)
            else if (ev.kind === 'exit') {
              exitEv = { exitCode: ev.exitCode, timedOut: ev.timedOut }
              resolve()
            }
          },
        )
        .then((handle) => {
          handle.writeStdin('one\ntwo\n')
          handle.closeStdin()
        })
    })
    await done
    const outText = Buffer.concat(stdout).toString('utf8')
    const errText = Buffer.concat(stderr).toString('utf8')
    assert.match(outText, new RegExp(`^${fs.realpathSync(tmp).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    assert.match(outText, /ENV:ok\nOUT:one\nOUT:two\n/)
    assert.equal(errText, 'ERR:one\nERR:two\n')
    assert.deepEqual(exitEv, { exitCode: 0, timedOut: false })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('spawn 支持 kill 与 timeoutMs，且 cwd 不存在时返回 not_found', async () => {
  const missing = `file://${os.tmpdir()}/ursi-spawn-missing-${process.pid}`
  await assert.rejects(
    engine.spawn(missing, { command: 'true' }, () => {}),
    (err: unknown) => {
      assert.ok(err instanceof ResourceEngineError)
      assert.equal(err.code, 'not_found')
      return true
    },
  )

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-spawn-ctl-'))
  try {
    // 1. kill() 触发 exit 且 timedOut 为 false
    let killExit: { exitCode?: number; timedOut?: boolean } | null = null
    await new Promise<void>((resolve) => {
      void engine
        .spawn(`file://${tmp}`, { command: 'sh', args: ['-c', 'sleep 30'] }, (ev) => {
          if (ev.kind === 'exit') {
            killExit = { exitCode: ev.exitCode, timedOut: ev.timedOut }
            resolve()
          }
        })
        .then((handle) => {
          setTimeout(() => handle.kill('SIGTERM'), 50)
        })
    })
    assert.deepEqual(killExit, { exitCode: undefined, timedOut: false })

    // 2. timeoutMs 触发 exit 且 timedOut 为 true
    let timeoutExit: { exitCode?: number; timedOut?: boolean } | null = null
    await new Promise<void>((resolve) => {
      void engine.spawn(`file://${tmp}`, { command: 'sh', args: ['-c', 'sleep 30'], timeoutMs: 120 }, (ev) => {
        if (ev.kind === 'exit') {
          timeoutExit = { exitCode: ev.exitCode, timedOut: ev.timedOut }
          resolve()
        }
      })
    })
    assert.deepEqual(timeoutExit, { exitCode: undefined, timedOut: true })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('spawn 在远程 ssh:// 下行为与本机一致，shutdown 后无残留进程', { skip: process.platform === 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-spawn-ssh-'))
  const fakeSsh = path.join(tmp, 'fake-ssh-loopback.sh')
  // 取最后一个参数作为远端命令在本机执行，端到端走真实 ursi-agent --stdio 协议（不 exec 替换，模拟 ssh 转发进程）
  fs.writeFileSync(fakeSsh, '#!/bin/sh\nfor last; do :; done\nsh -c "$last"\n')
  fs.chmodSync(fakeSsh, 0o755)
  const prevBin = process.env.URSI_SSH_BIN
  process.env.URSI_SSH_BIN = fakeSsh
  const sshEngine = new ResourceEngine({ fetchSshArgs: async (d) => [d] })
  try {
    const pidFile = path.join(tmp, 'remote-child.pid')
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let exitEv: { exitCode?: number; timedOut?: boolean } | null = null
    await new Promise<void>((resolve) => {
      void sshEngine
        .spawn(
          `ssh://loopback-dev${tmp}`,
          {
            command: 'sh',
            args: ['-c', 'read line; echo "RO:$line"; echo "RE:$line" >&2'],
          },
          (ev) => {
            if (ev.kind === 'stdout' && ev.data) stdout.push(ev.data)
            else if (ev.kind === 'stderr' && ev.data) stderr.push(ev.data)
            else if (ev.kind === 'exit') {
              exitEv = { exitCode: ev.exitCode, timedOut: ev.timedOut }
              resolve()
            }
          },
        )
        .then((handle) => {
          handle.writeStdin('remote-msg\n')
          handle.closeStdin()
        })
    })
    assert.equal(Buffer.concat(stdout).toString('utf8'), 'RO:remote-msg\n')
    assert.equal(Buffer.concat(stderr).toString('utf8'), 'RE:remote-msg\n')
    assert.deepEqual(exitEv, { exitCode: 0, timedOut: false })

    // 再起一个长进程，然后直接 shutdown()，验证远端进程组被清理
    await sshEngine.spawn(
      `ssh://loopback-dev${tmp}`,
      { command: 'sh', args: ['-c', `sleep 30 & echo $! > "${pidFile}"; wait`] },
      () => {},
    )
    for (let i = 0; i < 40 && !fs.existsSync(pidFile); i += 1) {
      await new Promise((r) => setTimeout(r, 25))
    }
    await sshEngine.shutdown()
    await new Promise((r) => setTimeout(r, 150))
    if (fs.existsSync(pidFile)) {
      const pid = fs.readFileSync(pidFile, 'utf8').trim()
      if (pid) assert.equal(fs.existsSync(`/proc/${pid}`), false, `process ${pid} should be killed on shutdown`)
    }
  } finally {
    await sshEngine.shutdown()
    if (prevBin === undefined) delete process.env.URSI_SSH_BIN
    else process.env.URSI_SSH_BIN = prevBin
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ping 收设备名；未配置设备参数解析时报 device_not_found', async () => {
  await assert.rejects(engine.ping('no-such-device'), (err: unknown) => {
    assert.ok(err instanceof ResourceEngineError)
    assert.equal(err.code, 'device_not_found')
    return true
  })
})

test('git 子出口的形状固定，方法都挂在 engine.git 上', () => {
  const git: GitExtension = engine.git
  for (const name of ['status', 'branches', 'push', 'pull', 'diff', 'stage', 'unstage', 'commit'] as const) {
    assert.equal(typeof git[name], 'function', `engine.git.${name}`)
  }
  // 主类上不再散落 gitXxx 方法
  assert.equal('gitStatus' in engine, false)
  assert.equal('gitCommit' in engine, false)
})

test('git.status 在仓库里给出分支与变更', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-git-'))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: tmp, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
  try {
    git('init', '-b', 'main')
    git('config', 'user.email', 't@example.com')
    git('config', 'user.name', 't')
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'a\n')
    const st = await engine.git.status(`file://${tmp}`)
    assert.equal(st.isRepo, true)
    assert.equal(st.branch, 'main')
    assert.deepEqual(st.changes.map((c) => c.path.join('/')), ['a.txt'])
    const ok = await engine.git.stage(`file://${tmp}`, ['a.txt'])
    assert.deepEqual(ok, { ok: true })
    await engine.git.commit(`file://${tmp}`, 'c1')
    const after = await engine.git.status(`file://${tmp}`)
    assert.equal(after.changes.length, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ssh 建连失败丢弃子进程后不会在 Node(libuv) 下残留僵尸进程', { skip: process.platform === 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-ssh-zombie-'))
  const fakeSsh = path.join(tmp, 'fake-ssh-repro.sh')
  fs.writeFileSync(fakeSsh, '#!/bin/sh\necho "__URSI_NEED_AGENT__:bogus-arch"\nsleep 30\n')
  fs.chmodSync(fakeSsh, 0o755)
  const prevBin = process.env.URSI_SSH_BIN
  const prevDownload = process.env.URSI_AGENT_AUTO_DOWNLOAD
  process.env.URSI_SSH_BIN = fakeSsh
  process.env.URSI_AGENT_AUTO_DOWNLOAD = '0'
  const sshEngine = new ResourceEngine({ fetchSshArgs: async (d) => [d] })
  try {
    // 触发 libuv 接管 SIGCHLD，模拟实际 Node 服务环境
    await new Promise<void>((resolve) => {
      spawn('true').on('exit', () => resolve())
    })
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(sshEngine.ping(`fake-dev-${i}`), (err: unknown) => {
        assert.ok(err instanceof ResourceEngineError)
        assert.equal(err.code, 'ssh_unavailable')
        return true
      })
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
    const psOut = execFileSync('ps', ['-eo', 'ppid,stat,comm'], { encoding: 'utf8' })
    const zombies = psOut
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(([ppid, stat, comm]) => ppid === String(process.pid) && stat?.startsWith('Z') && comm?.includes('fake-ssh'))
    assert.deepEqual(zombies, [])
  } finally {
    await sshEngine.shutdown()
    if (prevBin === undefined) delete process.env.URSI_SSH_BIN
    else process.env.URSI_SSH_BIN = prevBin
    if (prevDownload === undefined) delete process.env.URSI_AGENT_AUTO_DOWNLOAD
    else process.env.URSI_AGENT_AUTO_DOWNLOAD = prevDownload
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test.after(() => engine.shutdown())
