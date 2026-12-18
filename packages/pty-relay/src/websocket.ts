import { createHash } from 'node:crypto'
import type { Duplex } from 'node:stream'
import {
  MAX_DIMENSION,
  MIN_DIMENSION,
  parseControlFrame,
  type EventFrame,
  type TerminalSize,
} from '@ursi/terminal-channel'

/**
 * RFC 6455 服务端最小实现。
 *
 * 不引 ws 库的理由与模块边界一致：一个 WebSocket 终端只需要握手、收发文本/二进制帧与
 * ping/pong，不需要子协议、扩展协商与压缩。这里只实现这些，其余帧类型一律忽略。
 */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** 单帧上限：超过就丢弃整条连接，避免恶意长度把内存撑爆。 */
const MAX_FRAME_BYTES = 16 * 1024 * 1024
/** 单连接发送缓冲区上限：弱网下客户端长期无法消费时断开重连，避免内存和延迟无限堆积。 */
const MAX_WRITABLE_BACKPRESS_BYTES = 4 * 1024 * 1024

export const OPCODE = {
  text: 0x01,
  binary: 0x02,
  close: 0x08,
  ping: 0x09,
  pong: 0x0a,
} as const

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length
  let header: Buffer
  if (length < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | opcode
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

export function encodeWsText(text: string): Buffer {
  return encodeWsFrame(OPCODE.text, Buffer.from(text, 'utf8'))
}

export function encodeWsBinary(data: Buffer): Buffer {
  return encodeWsFrame(OPCODE.binary, data)
}

export interface DecodedWsFrame {
  opcode: number
  payload: Buffer
}

/**
 * 增量解码：返回已完整的帧与还没收全的剩余字节，调用方把剩余字节留到下一块数据前拼上。
 * 超过上限的帧直接清空剩余字节，让连接自然断掉。
 */
export function decodeWsFrames(buffer: Buffer): { frames: DecodedWsFrame[]; remainder: Buffer } {
  const frames: DecodedWsFrame[] = []
  let offset = 0

  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f
    const masked = (buffer[offset + 1] & 0x80) !== 0
    let payloadLength = buffer[offset + 1] & 0x7f
    let headerLength = 2

    if (payloadLength === 126) {
      if (offset + 4 > buffer.length) break
      payloadLength = buffer.readUInt16BE(offset + 2)
      headerLength = 4
    } else if (payloadLength === 127) {
      if (offset + 10 > buffer.length) break
      const bigLength = buffer.readBigUInt64BE(offset + 2)
      if (bigLength > BigInt(MAX_FRAME_BYTES)) {
        return { frames, remainder: Buffer.alloc(0) }
      }
      payloadLength = Number(bigLength)
      headerLength = 10
    }

    const maskLength = masked ? 4 : 0
    const totalLength = headerLength + maskLength + payloadLength
    if (offset + totalLength > buffer.length) break

    const payloadStart = offset + headerLength + maskLength
    const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + payloadLength))
    if (masked) {
      const maskKey = buffer.subarray(offset + headerLength, offset + headerLength + 4)
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] ^= maskKey[index & 3]
      }
    }

    frames.push({ opcode, payload })
    offset += totalLength
  }

  return { frames, remainder: buffer.subarray(offset) }
}

export interface WsConnection {
  sendText: (frame: EventFrame | Record<string, unknown>) => void
  sendBinary: (data: Buffer) => void
  sendPing: (payload?: Buffer) => void
  close: () => void
}

/** 完成握手后给 socket 套一层收发工具。 */
export function acceptWebSocket(socket: Duplex, secKey: string): WsConnection {
  // 禁用 Nagle 算法并开启 TCP KeepAlive，降低交互式终端在弱网下的小包延迟。
  const tcp = socket as Duplex & { setNoDelay?: (noDelay?: boolean) => void; setKeepAlive?: (enable?: boolean, initialDelay?: number) => void }
  tcp.setNoDelay?.(true)
  tcp.setKeepAlive?.(true, 10_000)

  const acceptKey = createHash('sha1').update(secKey + WS_GUID).digest('base64')
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '\r\n',
    ].join('\r\n'),
  )
  const send = (frame: Buffer): void => {
    if (socket.destroyed || !socket.writable) return
    if (socket.writableLength > MAX_WRITABLE_BACKPRESS_BYTES) {
      socket.destroy(new Error('WebSocket write backpressure exceeded'))
      return
    }
    try {
      socket.write(frame)
    } catch {
      // 对端已断，后续写入没有意义。
    }
  }
  return {
    sendText: (frame) => send(encodeWsText(JSON.stringify(frame))),
    sendBinary: (data) => send(encodeWsBinary(data)),
    sendPing: (payload = Buffer.alloc(0)) => send(encodeWsFrame(OPCODE.ping, payload)),
    close: () => {
      if (socket.destroyed) return
      try {
        socket.end(encodeWsFrame(OPCODE.close, Buffer.alloc(0)))
      } catch {
        socket.destroy()
      }
    },
  }
}

/** 握手失败时按 HTTP 语义回绝并断开，不让半开的 socket 挂着。 */
export function rejectUpgrade(socket: Duplex, status = 400, message = 'Bad Request'): void {
  const body = Buffer.from(message, 'utf8')
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n`,
  )
  socket.write(body)
  socket.destroy()
}

/** 从升级请求里取 WebSocket key；缺失或不合法返回 null。 */
export function readSecWebSocketKey(headers: Record<string, unknown>): string | null {
  const key = headers['sec-websocket-key']
  return typeof key === 'string' && key ? key : null
}

/** 从 query 里读尺寸：非有限值退回 fallback，其余夹到通道契约的范围。 */
export function readSize(
  params: URLSearchParams,
  fallback: TerminalSize = { cols: 100, rows: 30 },
): TerminalSize {
  const read = (key: keyof TerminalSize): number => {
    const raw = params.get(key)
    const value = raw === null ? Number.NaN : Number(raw)
    if (!Number.isFinite(value)) return fallback[key]
    return Math.max(MIN_DIMENSION, Math.min(MAX_DIMENSION, Math.floor(value)))
  }
  return { cols: read('cols'), rows: read('rows') }
}

export { parseControlFrame }
