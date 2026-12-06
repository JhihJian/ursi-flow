import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fixtureRoot = mkdtempSync(join(tmpdir(), 'agy-bridge-e2e-'))
const tmuxAvailable = (() => {
  try {
    execFileSync('/bin/sh', ['-lc', 'command -v tmux'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()
const binDirectory = join(fixtureRoot, 'bin')
const agyHome = join(fixtureRoot, 'agy-home')
const pidFile = join(fixtureRoot, 'pty.pid')
const detachedModeFile = join(fixtureRoot, 'detached-mode')
const fakeAgy = join(binDirectory, 'agy-e2e')
const previousEnvironment = new Map<string, string | undefined>()

mkdirSync(binDirectory, { recursive: true })
mkdirSync(agyHome, { recursive: true })

for (const [key, value] of Object.entries({
  AGY_BIN: fakeAgy,
  AGY_HOME: agyHome,
  URSI_HOME: join(fixtureRoot, 'ursi-home'),
  FS_WEB_HOST: '127.0.0.1',
  FS_WEB_PORT: '1',
  PATH: `${binDirectory}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
})) {
  previousEnvironment.set(key, process.env[key])
  process.env[key] = value
}

writeFileSync(
  fakeAgy,
  `#!/bin/sh
printf "%s" "$$" > '${pidFile}'
printf "READY\\n"
if [ -f '${detachedModeFile}' ]; then mkdir -p '${agyHome}/presence'; exec 9> '${agyHome}/presence/agy-bridge-detached.lock'; sleep 5; exit 7; fi
IFS= read -r line
printf "GOT:%s\\n" "$line"
exit 7
`,
  'utf8',
)
chmodSync(fakeAgy, 0o755)
symlinkSync('/bin/sh', join(binDirectory, 'sh'))
symlinkSync('/bin/sleep', join(binDirectory, 'sleep'))

const { createAgyServer } = await import('../../src/server.ts')
const { shutdownResourceEngine } = await import('../../src/remote.ts')
const { startLiveSessionSync } = await import('../../src/live-sessions.ts')
const stopLiveSessionSync = startLiveSessionSync()
const server = createAgyServer()
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
if (!address || typeof address === 'string') throw new Error('agy E2E server did not bind to a TCP port')
const port = address.port

type Frame = { opcode: number; payload: Buffer }

function decodeFrames(buffer: Buffer): { frames: Frame[]; remainder: Buffer } {
  const frames: Frame[] = []
  let offset = 0
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset]! & 0x0f
    const masked = (buffer[offset + 1]! & 0x80) !== 0
    let length = buffer[offset + 1]! & 0x7f
    let headerLength = 2
    if (length === 126) {
      if (offset + 4 > buffer.length) break
      length = buffer.readUInt16BE(offset + 2)
      headerLength = 4
    } else if (length === 127) {
      if (offset + 10 > buffer.length) break
      const largeLength = buffer.readBigUInt64BE(offset + 2)
      if (largeLength > BigInt(16 * 1024 * 1024)) return { frames, remainder: Buffer.alloc(0) }
      length = Number(largeLength)
      headerLength = 10
    }
    const totalLength = headerLength + (masked ? 4 : 0) + length
    if (offset + totalLength > buffer.length) break
    const payloadStart = offset + headerLength + (masked ? 4 : 0)
    const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + length))
    if (masked) {
      const mask = buffer.subarray(offset + headerLength, offset + headerLength + 4)
      for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index & 3]!
    }
    frames.push({ opcode, payload })
    offset += totalLength
  }
  return { frames, remainder: buffer.subarray(offset) }
}

function maskFrame(opcode: number, payload: Buffer): Buffer {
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function eventually(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(10)
  }
  throw new Error(`${label} timed out`)
}

function processIsRunning(pid: number): boolean {
  try {
    const state = execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    return state.length > 0 && !state.startsWith('Z')
  } catch {
    return false
  }
}

class ExternalWsClient {
  private readonly socket: Socket
  private handshakeBuffer = Buffer.alloc(0)
  private remainder = Buffer.alloc(0)
  private handshakeDone = false
  private expectedKey = ''
  private readonly handshake: Promise<void>
  private handshakeResolve!: () => void
  private handshakeReject!: (error: Error) => void
  private readonly closed: Promise<void>
  private closeResolve!: () => void
  private frames: Frame[] = []
  private output = Buffer.alloc(0)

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
      if (!this.handshakeDone) this.handshakeReject(error)
    })
    socket.on('close', this.closeResolve)
  }

  static async connect(path: string): Promise<ExternalWsClient> {
    const socket = connect({ port, host: '127.0.0.1' })
    const client = new ExternalWsClient(socket)
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const key = randomBytes(16).toString('base64')
    client.expectedKey = key
    socket.write([
      `GET ${path} HTTP/1.1`,
      'Host: 127.0.0.1',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '\r\n',
    ].join('\r\n'))
    await client.handshake
    return client
  }

  private consume(chunk: Buffer): void {
    if (!this.handshakeDone) {
      this.handshakeBuffer = Buffer.concat([this.handshakeBuffer, chunk])
      const end = this.handshakeBuffer.indexOf('\r\n\r\n')
      if (end < 0) return
      const header = this.handshakeBuffer.subarray(0, end).toString('utf8')
      assert.match(header, /^HTTP\/1\.1 101 /)
      const accept = header.split('\r\n').find((line) => line.toLowerCase().startsWith('sec-websocket-accept:'))?.split(':', 2)[1]?.trim()
      assert.equal(accept, createHash('sha1').update(this.expectedKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'))
      this.handshakeDone = true
      this.handshakeResolve()
      const rest = this.handshakeBuffer.subarray(end + 4)
      this.handshakeBuffer = Buffer.alloc(0)
      if (rest.length > 0) this.consumeFrames(rest)
      return
    }
    this.consumeFrames(chunk)
  }

  private consumeFrames(chunk: Buffer): void {
    this.remainder = Buffer.concat([this.remainder, chunk])
    const decoded = decodeFrames(this.remainder)
    this.remainder = decoded.remainder
    for (const frame of decoded.frames) {
      if (frame.opcode === 2) this.output = Buffer.concat([this.output, frame.payload])
      else this.frames.push(frame)
    }
  }

  async waitForText(type: string): Promise<Record<string, unknown>> {
    while (true) {
      const index = this.frames.findIndex((frame) => {
        if (frame.opcode !== 1) return false
        try { return (JSON.parse(frame.payload.toString('utf8')) as { type?: string }).type === type } catch { return false }
      })
      if (index >= 0) return JSON.parse(this.frames.splice(index, 1)[0]!.payload.toString('utf8')) as Record<string, unknown>
      await sleep(10)
    }
  }

  async waitForOutput(marker: string): Promise<string> {
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const output = this.output.toString('utf8')
      if (output.includes(marker)) return output
      await sleep(10)
    }
    throw new Error(`PTY output ${marker} timed out`)
  }

  sendInput(data: string): void {
    this.socket.write(maskFrame(1, Buffer.from(JSON.stringify({ type: 'input', data }), 'utf8')))
  }

  close(): void {
    this.socket.write(maskFrame(8, Buffer.alloc(0)))
  }

  async waitForClose(): Promise<void> {
    await Promise.race([
      this.closed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('WebSocket close timed out')), 3000)),
    ])
  }

  destroy(): void { this.socket.destroy() }
}

async function listSessions(): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(`http://127.0.0.1:${port}/api/sessions`)
  assert.equal(response.status, 200)
  const body = await response.json() as { sessions?: Array<Record<string, unknown>> }
  return body.sessions ?? []
}

async function assertSessionState(sessionId: string, present: boolean): Promise<void> {
  await eventually(
    async () => (await listSessions()).some((session) => session.id === sessionId) === present,
    present ? 'session registration' : 'session cleanup',
  )
}

test('agy bridge E2E：真实应用入口启动 PTY，登记 session，正常退出后清理', async () => {
  const sessionId = 'agy-bridge-normal'
  const client = await ExternalWsClient.connect(`/api/sessions/${sessionId}/terminal?new=1&cwd=${encodeURIComponent(fixtureRoot)}`)
  try {
    const meta = await client.waitForText('meta')
    assert.equal(meta.sessionId, sessionId)
    await client.waitForOutput('READY')
    await assertSessionState(sessionId, true)
    client.sendInput('hello from bridge\n')
    await client.waitForOutput('GOT:hello from bridge')
    await client.waitForText('closed')
    await client.waitForClose()
    await assertSessionState(sessionId, false)
  } finally {
    client.destroy()
  }
})

test('agy bridge E2E：页面断开后保留 PTY，PTY 自行退出后 detached session 才移除', { skip: tmuxAvailable ? false : '本机未安装 tmux' }, async () => {
  writeFileSync(detachedModeFile, '', 'utf8')
  rmSync(pidFile, { force: true })
  const sessionId = 'agy-bridge-detached'
  const client = await ExternalWsClient.connect(`/api/sessions/${sessionId}/terminal?new=1&cwd=${encodeURIComponent(fixtureRoot)}`)
  try {
    await client.waitForText('meta')
    await client.waitForOutput('READY')
    await assertSessionState(sessionId, true)
    await sleep(2500)
    let pid = 0
    await eventually(() => {
      if (!existsSync(pidFile)) return false
      pid = Number(readFileSync(pidFile, 'utf8').trim())
      return Number.isInteger(pid) && pid > 0
    }, 'PTY pid file')
    client.close()
    await client.waitForClose()
    await assertSessionState(sessionId, true)
    await eventually(() => !processIsRunning(pid), 'detached PTY exit', 7000)
    await assertSessionState(sessionId, false)
  } finally {
    client.destroy()
  }
})

after(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  stopLiveSessionSync()
  await shutdownResourceEngine()
  rmSync(fixtureRoot, { recursive: true, force: true })
  for (const [key, value] of previousEnvironment) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})