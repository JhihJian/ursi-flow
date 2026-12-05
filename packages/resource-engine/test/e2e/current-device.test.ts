import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ResourceEngine } from '../../ts/index.ts'

const remoteDevice = process.env.URSI_E2E_REMOTE_DEVICE

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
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

type Target = {
  engine: ResourceEngine
  locationUri: string
  cleanup: () => Promise<void>
}

async function localTarget(): Promise<Target> {
  const directory = mkdtempSync(join(tmpdir(), 'ursi-resource-pty-e2e-'))
  const realDirectory = realpathSync(directory)
  const engine = new ResourceEngine()
  return {
    engine,
    locationUri: pathToFileURL(realDirectory).href,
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
  const temp = await engine.exec(homeUri, 'mktemp', ['-d', '/tmp/ursi-resource-pty-e2e.XXXXXX'])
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

async function runPtyE2e(target: Target): Promise<void> {
  const data: Buffer[] = []
  let exitCode: number | undefined
  let resolveExit!: () => void
  const exit = new Promise<void>((resolve) => {
    resolveExit = resolve
  })
  const handle = await target.engine.openPty(
    target.locationUri,
    {
      command: 'sh',
      args: [
        '-lc',
        'printf "READY\\n"; printf "INITIAL:"; stty size; printf "PROMPT\\n"; read line; printf "AFTER:"; stty size; printf "GOT:%s\\n" "$line"; exit 7',
      ],
      cols: 80,
      rows: 24,
    },
    (event) => {
      if (event.kind === 'data' && event.data) data.push(event.data)
      if (event.kind === 'exit') {
        exitCode = event.exitCode
        resolveExit()
      }
    },
  )
  try {
    const waitForOutput = async (marker: string): Promise<string> => {
      return withTimeout(
        (async () => {
          while (true) {
            const output = Buffer.concat(data).toString('utf8')
            if (output.includes(marker)) return output
            await sleep(10)
          }
        })(),
        3000,
        `PTY output ${marker}`,
      )
    }

    await waitForOutput('READY')
    const initial = await waitForOutput('INITIAL:24 80')
    assert.match(initial, /READY\r?\n/)

    handle.resize(120, 40)
    handle.write('hello\n')
    const output = await waitForOutput('GOT:hello')
    assert.match(output, /AFTER:40 120/)
    assert.match(output, /GOT:hello\r?\n/)
    await withTimeout(exit, 3000, 'PTY exit')
    assert.equal(exitCode, 7)
  } finally {
    handle.close()
  }

  const pidHandle = await target.engine.openPty(
    target.locationUri,
    { command: 'sh', args: ['-lc', 'printf "%s" "$$" > resource-pty-e2e.pid; sleep 30'], cols: 80, rows: 24 },
    () => {},
  )
  try {
    let pid = ''
    await withTimeout(
      (async () => {
        while (!pid) {
          try {
            pid = (await target.engine.read(target.locationUri, ['resource-pty-e2e.pid'])).content.trim()
          } catch {
            await sleep(10)
          }
        }
      })(),
      3000,
      'PTY pid file',
    )
    pidHandle.close()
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
  } finally {
    pidHandle.close()
  }
}

test('本机 resource-engine E2E 只验证真实 PTY 输入、输出、resize、退出和清理', async () => {
  const target = await localTarget()
  try {
    await runPtyE2e(target)
  } finally {
    await target.cleanup()
  }
})

test('远程 resource-engine E2E 只验证 SSH agent 上的真实 PTY', { skip: remoteDevice ? false : '设置 URSI_E2E_REMOTE_DEVICE 后执行' }, async () => {
  const target = await remoteTarget()
  try {
    await runPtyE2e(target)
  } finally {
    await target.cleanup()
  }
})
