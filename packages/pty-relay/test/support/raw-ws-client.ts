import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { connect, type Socket } from 'node:net'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export const CLIENT_OPCODE = {
  text: 0x01,
  binary: 0x02,
  close: 0x08,
  ping: 0x09,
  pong: 0x0a,
} as const

type WireFrame = { opcode: number; payload: Buffer }

function decodeFrames(buffer: Buffer): { frames: WireFrame[]; remainder: Buffer } {
  const frames: WireFrame[] = []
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
    const maskLength = masked ? 4 : 0
    const totalLength = headerLength + maskLength + length
    if (offset + totalLength > buffer.length) break
    const payloadStart = offset + headerLength + maskLength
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

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

export class RawWsClient {
  private readonly socket: Socket
  private handshakeBuffer = Buffer.alloc(0)
  private remainder = Buffer.alloc(0)
  private handshakeDone = false
  private handshakeResolve!: () => void
  private handshakeReject!: (error: Error) => void
  private readonly handshake: Promise<void>
  private expectedKey = ''
  private frames: WireFrame[] = []
  private frameWaiters: Array<{
    predicate: (frame: WireFrame) => boolean
    resolve: (frame: WireFrame) => void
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
    socket.write([
      `GET ${requestPath} HTTP/1.1`,
      'Host: 127.0.0.1',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '\r\n',
    ].join('\r\n'))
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
      const accept = header
        .split('\r\n')
        .find((line) => line.toLowerCase().startsWith('sec-websocket-accept:'))
        ?.split(':', 2)[1]?.trim()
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

  private consumeFrames(chunk: Buffer): void {
    this.remainder = Buffer.concat([this.remainder, chunk])
    const decoded = decodeFrames(this.remainder)
    this.remainder = decoded.remainder
    for (const frame of decoded.frames) {
      if (frame.opcode === CLIENT_OPCODE.binary) {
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

  async waitForFrame(predicate: (frame: WireFrame) => boolean, label: string): Promise<WireFrame> {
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
        if (candidate.opcode !== CLIENT_OPCODE.text) return false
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

  async waitForPong(payload: Buffer): Promise<void> {
    await this.waitForFrame(
      (frame) => frame.opcode === CLIENT_OPCODE.pong && frame.payload.equals(payload),
      'pong',
    )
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
    this.socket.write(maskFrame(CLIENT_OPCODE.text, Buffer.from(JSON.stringify(frame), 'utf8')))
  }

  sendPing(payload: Buffer): void {
    this.socket.write(maskFrame(CLIENT_OPCODE.ping, payload))
  }

  async waitForClose(): Promise<void> {
    await withTimeout(this.closed, 3000, 'WebSocket close')
  }

  close(): void {
    this.socket.write(maskFrame(CLIENT_OPCODE.close, Buffer.alloc(0)))
  }

  destroy(): void {
    this.socket.destroy()
  }
}

export async function rawHttp(port: number, requestPath: string, includeKey: boolean): Promise<string> {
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
