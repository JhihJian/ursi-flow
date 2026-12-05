import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import {
  ResourceEngine,
  type PtyEvent,
  type PtyHandle,
} from '@ursi/resource-engine'
import {
  createPtyRelay,
  decodeWsFrames,
  OPCODE,
  type PtyRelayHooks,
} from '../../src/index.ts'
import type { DecodedWsFrame } from '../../src/websocket.ts'

const REMOTE_DEVICE = process.env.URSI_E2E_REMOTE_DEVICE
const TERMINAL_PATH = /^\/terminal\/([^/]+)$/
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

type RelayData = { marker: string; locationUri: string }
type Lifecycle = {
  open: number
  exit: number
  detachedExit: number
  detach: number
  errors: string[]
  data: Array<{ hook: string; sessionId: string; marker?: string }>
}

type Target = {
  engine: ResourceEngine
  locationUri: string
  cleanup: () => Promise<void>
}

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

function maskClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = Buffer.from([0x13, 0x57, 0x9b, 0xdf])
  let header: Buffer
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length])
  } else if (payload.length < 65_536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  const masked = Buffer.from(payload)
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index & 3]!
  return Buffer.concat([header, mask, masked])
}

function controlFrame(frame: Record<string, unknown>): Buffer {
  return maskClientFrame(OPCODE.text, Buffer.from(JSON.stringify(frame), 'utf8'))
}

class RawWsClient {
  private readonly socket: Socket
  private handshakeBuffer = Buffer.alloc(0)
  private remainder = Buffer.alloc(0)
  private handshakeDone = false
  private handshakeResolve!: () => void
  private handshakeReject!: (error: Error) => void
  private readonly handshake: Promise<void>
  private frames: DecodedWsFrame[] = []
  private frameWaiters: Array<{
    predicate: (frame: DecodedWsFrame) => boolean
    resolve: (frame: DecodedWsFrame) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }> = []
  private output = Buffer.alloc(0)
  private outputWaiters: Array<{
    marker: string
    resolve: (output: string) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }> = []
  private readonly closed: Promise<void>
  private closeResolve!: () => void
  private error: Error | undefined

  private constructor(socket: Socket) {
    this.socket = socket
    this.handshake = new Promise<void>((resolve, reject) => {
      this.handshakeResolve = resolve
      this.handshakeReject = reject
    })
    this.closed = new Promise<void>((resolve) => {
      this.closeResolve = resolve
    })
    socket.on('data', (chunk: Buffer) => this.consume(chunk))
    socket.on('error', (error) => {
      this.error = error
      if (!this.handshakeDone) this.handshakeReject(error)
      this.rejectWaiters(error)
    })
    socket.on('close', () => {
      this.closeResolve()
      if (!this.handshakeDone) this.handshakeReject(new Error('WebSocket closed during handshake'))
      this.rejectWaiters(this.error ?? new Error('WebSocket closed'))
    })
  }

  static async connect(port: number, requestPath: string): Promise<RawWsClient> {
    const socket = connect({ port, host: '127.0.0.1' })
    const client = new RawWsClient(socket)
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const key = randomBytes(16).toString('base64')
    client.expectedKey = key
    socket.write(
      [
        `GET ${requestPath} HTTP/1.1`,
        'Host: 127.0.0.1',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '\r\n',
      ].join('\r\n'),
    )
    await withTimeout(client.handshake, 3000, 'WebSocket handshake')
    return client
  }

  private consume(chunk: Buffer): void {
    if (!this.handshakeDone) {
      this.handshakeBuffer = Buffer.concat([this.handshakeBuffer, chunk])
      const end = this.handshakeBuffer.indexOf('\r\n\r\n')
      if (end < 0) return
      const header = this.handshakeBuffer.subarray(0, end).toString('utf8')
      assert.match(header, /^HTTP\/1\.1 101 /)
      const lines = header.split('\r\n')
      const accept = lines.find((line) => line.toLowerCase().startsWith('sec-websocket-accept:'))?.split(':', 2)[1]?.trim()
      assert.equal(accept, createHash('sha1').update(this.expectedKey + WS_GUID).digest('base64'))
      this.handshakeDone = true
      this.handshakeResolve()
      const rest = this.handshakeBuffer.subarray(end + 4)
      this.handshakeBuffer = Buffer.alloc(0)
      if (rest.length > 0) this.consumeFrames(rest)
      return
    }
    this.consumeFrames(chunk)
  }

  private expectedKey = ''

  private consumeFrames(chunk: Buffer): void {
    this.remainder = Buffer.concat([this.remainder, chunk])
    const decoded = decodeWsFrames(this.remainder)
    this.remainder = decoded.remainder
    for (const frame of decoded.frames) {
      if (frame.opcode === OPCODE.binary) {
        this.output = Buffer.concat([this.output, frame.payload])
        this.resolveOutputWaiters()
      } else {
        this.frames.push(frame)
        this.resolveFrameWaiters()
      }
    }
  }

  private rejectWaiters(error: Error): void {
    for (const waiter of this.frameWaiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    for (const waiter of this.outputWaiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  private resolveFrameWaiters(): void {
    for (let index = 0; index < this.frameWaiters.length; index += 1) {
      const waiter = this.frameWaiters[index]!
      const frameIndex = this.frames.findIndex(waiter.predicate)
      if (frameIndex < 0) continue
      const [frame] = this.frames.splice(frameIndex, 1)
      this.frameWaiters.splice(index, 1)
      index -= 1
      clearTimeout(waiter.timer)
      waiter.resolve(frame!)
    }
  }

  private resolveOutputWaiters(): void {
    const text = this.output.toString('utf8')
    for (let index = 0; index < this.outputWaiters.length; index += 1) {
      const waiter = this.outputWaiters[index]!
      if (!text.includes(waiter.marker)) continue
      this.outputWaiters.splice(index, 1)
      index -= 1
      clearTimeout(waiter.timer)
      waiter.resolve(text)
    }
  }

  async waitForFrame(predicate: (frame: DecodedWsFrame) => boolean, label: string): Promise<DecodedWsFrame> {
    const index = this.frames.findIndex(predicate)
    if (index >= 0) return this.frames.splice(index, 1)[0]!
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const waiterIndex = this.frameWaiters.findIndex((item) => item.resolve === resolve)
        if (waiterIndex >= 0) this.frameWaiters.splice(waiterIndex, 1)
        reject(new Error(`${label} timed out`))
      }, 3000)
      this.frameWaiters.push({ predicate, resolve, reject, timer })
    })
  }

  async waitForText(type: string): Promise<Record<string, unknown>> {
    const frame = await this.waitForFrame(
      (candidate) => {
        if (candidate.opcode !== OPCODE.text) return false
        try {
          return (JSON.parse(candidate.payload.toString('utf8')) as { type?: string }).type === type
        } catch {
          return false
        }
      },
      `text frame ${type}`,
    )
    return JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>
  }

  async waitForOutput(marker: string): Promise<string> {
    const current = this.output.toString('utf8')
    if (current.includes(marker)) return current
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.outputWaiters.findIndex((item) => item.resolve === resolve)
        if (index >= 0) this.outputWaiters.splice(index, 1)
        reject(new Error(`PTY output ${marker} timed out`))
      }, 3000)
      this.outputWaiters.push({ marker, resolve, reject, timer })
    })
  }

  sendControl(frame: Record<string, unknown>): void {
    this.socket.write(controlFrame(frame))
  }

  sendPing(payload: Buffer): void {
    this.socket.write(maskClientFrame(OPCODE.ping, payload))
  }

  async waitForClose(): Promise<void> {
    await withTimeout(this.closed, 3000, 'WebSocket close')
  }

  close(): void {
    this.socket.write(maskClientFrame(OPCODE.close, Buffer.alloc(0)))
  }

  destroy(): void {
    this.socket.destroy()
  }
}

async function startServer(
  engine: ResourceEngine,
  hooks: PtyRelayHooks<RelayData>,
): Promise<{ server: Server; port: number }> {
  const server = createServer()
  server.on('upgrade', createPtyRelay<RelayData>(TERMINAL_PATH, { engine: () => engine, hooks }))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return { server, port: address.port }
}

async function stopServer(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

async function rawHttp(port: number, requestPath: string, includeKey: boolean): Promise<string> {
  const socket = connect({ port, host: '127.0.0.1' })
  const chunks: Buffer[] = []
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const headers = [
    `GET ${requestPath} HTTP/1.1`,
    'Host: 127.0.0.1',
    'Connection: Upgrade',
    'Upgrade: websocket',
  ]
  if (includeKey) headers.push('Sec-WebSocket-Key: test-key')
  headers.push('\r\n')
  socket.write(headers.join('\r\n'))
  return withTimeout(new Promise<string>((resolve, reject) => {
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.on('error', reject)
  }), 3000, 'invalid upgrade response')
}

function lifecycleHooks(
  locationUri: string,
  lifecycle: Lifecycle,
  command: string,
  delayMs = 0,
): PtyRelayHooks<RelayData> {
  return {
    async launch({ sessionId, size, url }) {
      if (delayMs > 0) await sleep(delayMs)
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

async function localTarget(): Promise<Target> {
  const directory = mkdtempSync(join(tmpdir(), 'pty-relay-e2e-'))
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
  assert.ok(REMOTE_DEVICE)
  const engine = new ResourceEngine({ fetchSshArgs: async () => remoteSshArgs() })
  const homeUri = `ssh://${REMOTE_DEVICE}/~`
  const temp = await engine.exec(homeUri, 'mktemp', ['-d', '/tmp/pty-relay-e2e.XXXXXX'])
  const rawRoot = temp.stdout.trim()
  assert.match(rawRoot, /^\//)
  const root = await engine.realize(`ssh://${REMOTE_DEVICE}${rawRoot}`)
  return {
    engine,
    locationUri: root.uri,
    cleanup: async () => {
      await engine.exec(homeUri, 'rm', ['-rf', root.path]).catch(() => {})
      await engine.shutdown()
    },
  }
}

async function runSmoke(target: Target): Promise<void> {
  const lifecycle: Lifecycle = { open: 0, exit: 0, detachedExit: 0, detach: 0, errors: [], data: [] }
  const server = await startServer(
    target.engine,
    lifecycleHooks(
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

    const pingPayload = Buffer.from('ping-check')
    client.sendPing(pingPayload)
    const pong = await client.waitForFrame((frame) => frame.opcode === OPCODE.pong, 'pong')
    assert.deepEqual(pong.payload, pingPayload)

    client.sendControl({ type: 'garbage', value: true })
    client.sendControl({ type: 'input', data: 'x'.repeat(65_537) })
    client.sendControl({ type: 'resize', cols: 9999, rows: 1 })
    client.sendControl({ type: 'input', data: 'hello\n' })

    await client.waitForOutput('AFTER:2 500')
    const output = await client.waitForOutput('GOT:hello')
    assert.match(output, /GOT:hello\r?\n/)
    const closed = await client.waitForText('closed')
    assert.match(String(closed.message), /exit code 7/)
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
    await stopServer(server.server)
  }
}

test('E2E 本机 relay 经真实 resource-engine 完成输入、resize、ping 和退出', async () => {
  const target = await localTarget()
  try {
    await runSmoke(target)
  } finally {
    await target.cleanup()
  }
})

test('E2E 非法 Upgrade 被拒绝且不启动 PTY', async () => {
  const target = await localTarget()
  let launchCount = 0
  const hooks = lifecycleHooks(target.locationUri, { open: 0, exit: 0, detachedExit: 0, detach: 0, errors: [], data: [] }, 'sleep 30')
  const originalLaunch = hooks.launch
  hooks.launch = async (context) => {
    launchCount += 1
    return originalLaunch(context)
  }
  const server = await startServer(target.engine, hooks)
  try {
    const wrongPath = await rawHttp(server.port, '/wrong/session', true)
    assert.match(wrongPath, /^HTTP\/1\.1 400 /)
    const missingKey = await rawHttp(server.port, '/terminal/session', false)
    assert.match(missingKey, /^HTTP\/1\.1 400 /)
    assert.equal(launchCount, 0)
  } finally {
    await stopServer(server.server)
    await target.cleanup()
  }
})

test('E2E launch 失败返回 error，服务仍可接受下一条连接', async () => {
  const target = await localTarget()
  let launchCount = 0
  const hooks: PtyRelayHooks<RelayData> = {
    launch: async () => {
      launchCount += 1
      throw new Error('launch failed for e2e')
    },
  }
  const server = await startServer(target.engine, hooks)
  try {
    const first = await RawWsClient.connect(server.port, '/terminal/first')
    const error = await first.waitForText('error')
    assert.equal(error.message, 'launch failed for e2e')
    await first.waitForClose()
    first.destroy()

    const second = await RawWsClient.connect(server.port, '/terminal/second')
    const secondError = await second.waitForText('error')
    assert.equal(secondError.message, 'launch failed for e2e')
    await second.waitForClose()
    second.destroy()
    assert.equal(launchCount, 2)
  } finally {
    await stopServer(server.server)
    await target.cleanup()
  }
})

test('E2E launch 等待期间断开不会调用 openPty', async () => {
  const target = await localTarget()
  let openCount = 0
  const fakeEngine = {
    openPty: async () => {
      openCount += 1
      throw new Error('openPty should not be called')
    },
  } as unknown as ResourceEngine
  const lifecycle: Lifecycle = { open: 0, exit: 0, detachedExit: 0, detach: 0, errors: [], data: [] }
  const server = await startServer(
    fakeEngine,
    lifecycleHooks(target.locationUri, lifecycle, 'sleep 30', 150),
  )
  try {
    const client = await RawWsClient.connect(server.port, '/terminal/race')
    client.close()
    await client.waitForClose()
    await sleep(300)
    assert.equal(openCount, 0)
  } finally {
    await stopServer(server.server)
    await target.cleanup()
  }
})

test('E2E 客户端 close 触发 detach 并关闭真实 PTY', async () => {
  const target = await localTarget()
  const lifecycle: Lifecycle = { open: 0, exit: 0, detachedExit: 0, detach: 0, errors: [], data: [] }
  const server = await startServer(
    target.engine,
    lifecycleHooks(target.locationUri, lifecycle, 'printf "%s" "$$" > relay-e2e.pid; printf "READY\\n"; sleep 30'),
  )
  let client: RawWsClient | undefined
  try {
    client = await RawWsClient.connect(server.port, '/terminal/close')
    await client.waitForOutput('READY')
    client.close()
    await client.waitForClose()
    await withTimeout(
      (async () => {
        while (lifecycle.detach === 0) await sleep(10)
      })(),
      3000,
      'detach callback',
    )
    let pid = ''
    await withTimeout(
      (async () => {
        while (!pid) {
          try {
            pid = (await target.engine.read(target.locationUri, ['relay-e2e.pid'])).content.trim()
          } catch {
            await sleep(10)
          }
        }
      })(),
      3000,
      'PTY pid file',
    )
    await sleep(100)
    const probe = await target.engine.exec(target.locationUri, 'sh', ['-lc', 'kill -0 "$(cat relay-e2e.pid)" 2>/dev/null'])
    assert.notEqual(probe.exitCode, 0)
    assert.equal(lifecycle.open, 1)
    assert.equal(lifecycle.detach, 1)
    assert.equal(lifecycle.exit, 0)
    assert.equal(lifecycle.detachedExit, 0)
  } finally {
    client?.destroy()
    await stopServer(server.server)
    await target.cleanup()
  }
})

test('E2E fake PTY 错误返回 error 帧并清理连接', async () => {
  const target = await localTarget()
  let closeCount = 0
  const fakeHandle: PtyHandle = {
    write: () => {},
    resize: () => {},
    close: () => {
      closeCount += 1
    },
  }
  const fakeEngine = {
    openPty: async (_cwd: string, _options: unknown, onEvent: (event: PtyEvent) => void) => {
      setTimeout(() => onEvent({ kind: 'error', error: 'pty failed for e2e' }), 10)
      return fakeHandle
    },
  } as unknown as ResourceEngine
  const lifecycle: Lifecycle = { open: 0, exit: 0, detachedExit: 0, detach: 0, errors: [], data: [] }
  const server = await startServer(fakeEngine, lifecycleHooks(target.locationUri, lifecycle, 'true'))
  try {
    const client = await RawWsClient.connect(server.port, '/terminal/error')
    const error = await client.waitForText('error')
    assert.equal(error.message, 'pty failed for e2e')
    await client.waitForClose()
    assert.equal(closeCount, 0)
    assert.deepEqual(lifecycle.errors, ['pty failed for e2e'])
  } finally {
    await stopServer(server.server)
    await target.cleanup()
  }
})

test('E2E 远程 relay 经 SSH agent 完成 PTY 链路', { skip: REMOTE_DEVICE ? false : '设置 URSI_E2E_REMOTE_DEVICE 后执行' }, async () => {
  const target = await remoteTarget()
  try {
    await runSmoke(target)
  } finally {
    await target.cleanup()
  }
})
