import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ResourceEngine } from '@ursi/resource-engine'
import type { PtyRelayHooks } from '../../src/index.ts'
import { rawHttp, RawWsClient } from '../support/raw-ws-client.ts'
import { startRelayServer, stopRelayServer } from '../support/relay-server.ts'

const remoteDevice = process.env.URSI_E2E_REMOTE_DEVICE

type RelayData = { marker: string; locationUri: string }
type Lifecycle = {
  open: number
  exit: number
  detachedExit: number
  detach: number
  errors: string[]
  data: Array<{ hook: string; sessionId: string; marker?: string }>
}
type Target = { engine: ResourceEngine; locationUri: string; cleanup: () => Promise<void> }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function remoteSshArgs(): string[] {
  const raw = process.env.URSI_E2E_REMOTE_SSH_ARGS
  if (!raw) return []
  const args: unknown = JSON.parse(raw)
  assert.ok(Array.isArray(args), 'URSI_E2E_REMOTE_SSH_ARGS must be a JSON array')
  assert.ok(args.every((arg) => typeof arg === 'string'), 'remote SSH args must be strings')
  return args
}

async function localTarget(): Promise<Target> {
  const directory = mkdtempSync(join(tmpdir(), 'pty-relay-blackbox-e2e-'))
  const engine = new ResourceEngine()
  return {
    engine,
    locationUri: pathToFileURL(realpathSync(directory)).href,
    cleanup: async () => {
      await engine.shutdown()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}

async function remoteTarget(): Promise<Target> {
  assert.ok(remoteDevice)
  const engine = new ResourceEngine({ fetchSshArgs: async () => remoteSshArgs() })
  const homeUri = `ssh://${remoteDevice}/~`
  const temp = await engine.exec(homeUri, 'mktemp', ['-d', '/tmp/pty-relay-blackbox-e2e.XXXXXX'])
  const rawRoot = temp.stdout.trim()
  assert.match(rawRoot, /^\//)
  const root = await engine.realize(`ssh://${remoteDevice}${rawRoot}`)
  return {
    engine,
    locationUri: root.uri,
    cleanup: async () => {
      await engine.exec(homeUri, 'rm', ['-rf', root.path]).catch(() => {})
      await engine.shutdown()
    },
  }
}

function hooksFor(locationUri: string, lifecycle: Lifecycle, command: string): PtyRelayHooks<RelayData> {
  return {
    launch({ sessionId, size, url }) {
      assert.ok(size.cols >= 2 && size.rows >= 2)
      return {
        locationUri,
        command: ['sh', '-lc', command],
        env: { TERM: 'xterm-256color' },
        meta: { type: 'meta', sessionId, cwd: locationUri },
        data: { marker: url.searchParams.get('marker') ?? 'default', locationUri },
      }
    },
    onOpen({ sessionId, data }) {
      lifecycle.open += 1
      lifecycle.data.push({ hook: 'open', sessionId, marker: data.marker })
    },
    onExit({ sessionId, data }, exitCode) {
      lifecycle.exit += 1
      lifecycle.data.push({ hook: `exit:${exitCode ?? 'undefined'}`, sessionId, marker: data.marker })
    },
    onDetachedExit({ sessionId, data }, exitCode) {
      lifecycle.detachedExit += 1
      lifecycle.data.push({ hook: `detached-exit:${exitCode ?? 'undefined'}`, sessionId, marker: data.marker })
    },
    onError({ sessionId, data }, message) {
      lifecycle.errors.push(message)
      lifecycle.data.push({ hook: 'error', sessionId, marker: data.marker })
    },
    onDetach({ sessionId, data }) {
      lifecycle.detach += 1
      lifecycle.data.push({ hook: 'detach', sessionId, marker: data.marker })
    },
  }
}

async function runSmoke(target: Target): Promise<void> {
  const lifecycle: Lifecycle = { open: 0, exit: 0, detachedExit: 0, detach: 0, errors: [], data: [] }
  const server = await startRelayServer(
    target.engine,
    hooksFor(
      target.locationUri,
      lifecycle,
      'printf "READY\\n"; printf "INITIAL:"; stty size; printf "PROMPT\\n"; read line; printf "AFTER:"; stty size; printf "GOT:%s\\n" "$line"; exit 7',
    ),
  )
  let client: RawWsClient | undefined
  try {
    client = await RawWsClient.connect(server.port, '/terminal/session%20one?cols=80&rows=24&marker=smoke')
    const meta = await client.waitForText('meta')
    assert.equal(meta.sessionId, 'session one')
    await client.waitForOutput('READY')
    await client.waitForOutput('INITIAL:24 80')

    const ping = Buffer.from('blackbox-ping')
    client.sendPing(ping)
    await client.waitForPong(ping)
    client.sendControl({ type: 'garbage', value: true })
    client.sendControl({ type: 'input', data: 'x'.repeat(65_537) })
    client.sendControl({ type: 'resize', cols: 9999, rows: 1 })
    client.sendControl({ type: 'input', data: 'hello\n' })

    await client.waitForOutput('AFTER:2 500')
    const output = await client.waitForOutput('GOT:hello')
    assert.match(output, /GOT:hello\r?\n/)
    const closed = await client.waitForText('closed')
    assert.equal(typeof closed.message, 'string')
    await client.waitForClose()
    assert.deepEqual(lifecycle, {
      open: 1,
      exit: 1,
      detachedExit: 0,
      detach: 0,
      errors: [],
      data: [
        { hook: 'open', sessionId: 'session one', marker: 'smoke' },
        { hook: 'exit:7', sessionId: 'session one', marker: 'smoke' },
      ],
    })
  } finally {
    client?.destroy()
    await stopRelayServer(server.server)
  }
}

test('黑盒 E2E 本机 relay 通过真实 HTTP/WebSocket 观察 PTY 行为', async () => {
  const target = await localTarget()
  try {
    await runSmoke(target)
  } finally {
    await target.cleanup()
  }
})

test('黑盒 E2E 非法 Upgrade 不产生 launch 或 PTY 副作用', async () => {
  const target = await localTarget()
  let launchCount = 0
  const hooks = hooksFor(target.locationUri, { open: 0, exit: 0, detachedExit: 0, detach: 0, errors: [], data: [] }, 'sleep 30')
  const launch = hooks.launch
  hooks.launch = async (context) => {
    launchCount += 1
    return launch(context)
  }
  const server = await startRelayServer(target.engine, hooks)
  try {
    assert.match(await rawHttp(server.port, '/wrong/session', true), /^HTTP\/1\.1 400 /)
    assert.match(await rawHttp(server.port, '/terminal/session', false), /^HTTP\/1\.1 400 /)
    assert.equal(launchCount, 0)
  } finally {
    await stopRelayServer(server.server)
    await target.cleanup()
  }
})

test('黑盒 E2E 客户端 close 后 PTY 进程消失且 detach 只发生一次', async () => {
  const target = await localTarget()
  const lifecycle: Lifecycle = { open: 0, exit: 0, detachedExit: 0, detach: 0, errors: [], data: [] }
  const server = await startRelayServer(
    target.engine,
    hooksFor(target.locationUri, lifecycle, 'printf "%s" "$$" > relay-blackbox.pid; printf "READY\\n"; sleep 30'),
  )
  let client: RawWsClient | undefined
  try {
    client = await RawWsClient.connect(server.port, '/terminal/close')
    await client.waitForOutput('READY')
    client.close()
    await client.waitForClose()
    await withTimeout((async () => {
      while (lifecycle.detach === 0) await sleep(10)
    })(), 3000, 'detach callback')
    let pid = ''
    await withTimeout((async () => {
      while (!pid) {
        try {
          pid = (await target.engine.read(target.locationUri, ['relay-blackbox.pid'])).content.trim()
        } catch {
          await sleep(10)
        }
      }
    })(), 3000, 'PTY pid file')
    assert.match(pid, /^\d+$/)
    await withTimeout(
      (async () => {
        while (true) {
          const probe = await target.engine.exec(target.locationUri, 'sh', ['-lc', `kill -0 "${pid}" 2>/dev/null`])
          if (probe.exitCode !== 0) return
          await sleep(10)
        }
      })(),
      3000,
      'PTY process cleanup',
    )
    assert.equal(lifecycle.open, 1)
    assert.equal(lifecycle.detach, 1)
    assert.equal(lifecycle.exit, 0)
  } finally {
    client?.destroy()
    await stopRelayServer(server.server)
    await target.cleanup()
  }
})

test('黑盒 E2E 远程 relay 通过真实 SSH agent 观察 PTY 行为', { skip: remoteDevice ? false : '设置 URSI_E2E_REMOTE_DEVICE 后执行' }, async () => {
  const target = await remoteTarget()
  try {
    await runSmoke(target)
  } finally {
    await target.cleanup()
  }
})
