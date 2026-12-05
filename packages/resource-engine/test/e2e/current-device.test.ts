import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ResourceEngine,
  type PtyHandle,
  type SpawnEvent,
  type WatchEvent,
} from '../../ts/index.ts'

const remoteDevice = process.env.URSI_E2E_REMOTE_DEVICE

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function remoteSshArgs(): string[] {
  const raw = process.env.URSI_E2E_REMOTE_SSH_ARGS
  if (!raw) return []
  const args: unknown = JSON.parse(raw)
  assert.ok(Array.isArray(args), 'URSI_E2E_REMOTE_SSH_ARGS must be a JSON array')
  assert.ok(args.every((arg) => typeof arg === 'string'), 'remote SSH args must be strings')
  return args
}

test('本机 E2E 覆盖文件、进程、PTY、监听和生命周期', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-resource-e2e-'))
  const realTmp = fs.realpathSync(tmp)
  const rootUri = pathToFileURL(realTmp).href
  const engine = new ResourceEngine()
  let watchHandle: { close(): void } | undefined
  let ptyHandle: PtyHandle | undefined
  try {
    const initial = await engine.browse(rootUri)
    assert.equal(initial.location.uri, rootUri)

    await engine.mkdir(rootUri, ['nested'])
    await engine.write(rootUri, ['nested', 'sample.txt'], 'resource-engine e2e\n')
    const read = await engine.read(rootUri, ['nested', 'sample.txt'])
    assert.equal(read.content, 'resource-engine e2e\n')
    const downloaded = await engine.download(rootUri, ['nested', 'sample.txt'])
    assert.equal(downloaded.data.toString('utf8'), read.content)
    assert.equal((await engine.stat(rootUri, ['nested', 'sample.txt'])).type, 'file')

    await engine.rename(rootUri, ['nested', 'sample.txt'], 'renamed.txt')
    assert.equal((await engine.list(rootUri, ['nested']))[0]?.name, 'renamed.txt')
    await engine.delete(rootUri, ['nested', 'renamed.txt'])

    const execResult = await engine.exec(rootUri, 'sh', ['-c', 'pwd'])
    assert.equal(execResult.exitCode, 0)
    assert.equal(execResult.stdout.trim(), realTmp)

    const spawnEvents: SpawnEvent[] = []
    let resolveSpawnExit!: () => void
    const spawnDone = new Promise<void>((resolve) => {
      resolveSpawnExit = resolve
    })
    const spawnHandle = await engine.spawn(
      rootUri,
      {
        command: 'sh',
        args: ['-c', 'read line; printf "OUT:%s\\n" "$line"; printf "ERR:%s\\n" "$line" >&2'],
      },
      (event) => {
        spawnEvents.push(event)
        if (event.kind === 'exit') resolveSpawnExit()
      },
    )
    spawnHandle.writeStdin('hello\n')
    spawnHandle.closeStdin()
    await withTimeout(spawnDone, 3000, 'spawn')
    assert.match(Buffer.concat(spawnEvents.filter((event) => event.kind === 'stdout' && event.data).map((event) => event.data!)).toString(), /OUT:hello\n/)
    assert.match(Buffer.concat(spawnEvents.filter((event) => event.kind === 'stderr' && event.data).map((event) => event.data!)).toString(), /ERR:hello\n/)

    let resolvePtyExit!: () => void
    const ptyDone = new Promise<void>((resolve) => {
      resolvePtyExit = resolve
    })
    const ptyData: Buffer[] = []
    ptyHandle = await engine.openPty(
      rootUri,
      { command: 'sh', args: ['-c', 'read line; printf "PTY:%s\\n" "$line"'], cols: 80, rows: 24 },
      (event) => {
        if (event.kind === 'data' && event.data) ptyData.push(event.data)
        if (event.kind === 'exit') resolvePtyExit()
      },
    )
    ptyHandle.resize(100, 30)
    ptyHandle.write('hello\n')
    await withTimeout(ptyDone, 3000, 'pty')
    assert.match(Buffer.concat(ptyData).toString(), /PTY:hello/)
    ptyHandle.close()
    ptyHandle = undefined

    let resolveWatch!: (event: WatchEvent) => void
    let watchClosed = false
    let lateEvents = 0
    const watchDone = new Promise<WatchEvent>((resolve) => {
      resolveWatch = resolve
    })
    watchHandle = await engine.watch(rootUri, [], false, (event) => {
      if (event.paths.some((path) => path.includes('after-close.txt'))) {
        if (watchClosed) lateEvents += 1
      } else if (!watchClosed && event.kind !== 'error') {
        resolveWatch(event)
      }
    })
    await engine.write(rootUri, ['watched.txt'], 'first\n')
    const watchEvent = await withTimeout(watchDone, 3000, 'watch')
    assert.notEqual(watchEvent.kind, 'error')
    await sleep(100)
    watchClosed = true
    watchHandle.close()
    watchHandle = undefined

    await engine.write(rootUri, ['after-close.txt'], 'second\n')
    await sleep(300)
    assert.equal(lateEvents, 0)

    const timeoutEvents: SpawnEvent[] = []
    const timeoutHandle = await engine.spawn(
      rootUri,
      { command: 'sleep', args: ['30'], timeoutMs: 150 },
      (event) => timeoutEvents.push(event),
    )
    await withTimeout(
      new Promise<void>((resolve) => {
        const check = () => {
          if (timeoutEvents.some((event) => event.kind === 'exit')) resolve()
          else setTimeout(check, 10)
        }
        check()
      }),
      3000,
      'spawn timeout',
    )
    timeoutHandle.close()
    const timeoutExit = timeoutEvents.find((event) => event.kind === 'exit')
    assert.equal(timeoutExit?.timedOut, true)
  } finally {
    watchHandle?.close()
    ptyHandle?.close()
    await engine.shutdown()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('真实 SSH E2E 覆盖 ping、远端文件和命令', { skip: remoteDevice ? false : '设置 URSI_E2E_REMOTE_DEVICE 后执行' }, async () => {
  assert.ok(remoteDevice)
  const engine = new ResourceEngine({
    fetchSshArgs: async (device) => {
      assert.equal(device, remoteDevice)
      return remoteSshArgs()
    },
  })
  let remoteRoot: string | undefined
  try {
    const ping = await engine.ping(remoteDevice)
    assert.ok(ping.rttMs >= 0)
    assert.ok(ping.version)
    assert.ok(ping.os)
    assert.ok(ping.arch)

    const home = await engine.realize(`ssh://${remoteDevice}/~`)
    assert.equal(home.scheme, 'ssh')
    assert.equal(home.device, remoteDevice)

    const temp = await engine.exec(`ssh://${remoteDevice}/~`, 'mktemp', ['-d', '/tmp/ursi-resource-e2e.XXXXXX'])
    assert.equal(temp.exitCode, 0)
    remoteRoot = temp.stdout.trim()
    assert.match(remoteRoot, /^\//)
    const rootLocation = await engine.realize(`ssh://${remoteDevice}${remoteRoot}`)
    remoteRoot = rootLocation.path
    const rootUri = rootLocation.uri

    await engine.write(rootUri, ['sample.txt'], 'remote resource-engine e2e\n')
    assert.equal((await engine.read(rootUri, ['sample.txt'])).content, 'remote resource-engine e2e\n')
    const execResult = await engine.exec(rootUri, 'sh', ['-c', 'printf "%s\\n" "$PWD"'])
    assert.equal(execResult.exitCode, 0)
    assert.equal(execResult.stdout.trim(), remoteRoot)
  } finally {
    if (remoteRoot) {
      await engine.exec(`ssh://${remoteDevice}/~`, 'rm', ['-rf', remoteRoot]).catch(() => {})
    }
    await engine.shutdown()
  }
})
