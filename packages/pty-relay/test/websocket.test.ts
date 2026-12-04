import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  decodeWsFrames,
  encodeWsBinary,
  encodeWsFrame,
  encodeWsText,
  matchSessionId,
  OPCODE,
  readSecWebSocketKey,
  readSize,
} from '../src/index.ts'

test('文本帧往返：客户端掩码帧能解出原文', () => {
  const text = JSON.stringify({ type: 'input', data: 'ls\n' })
  // 手工构造客户端帧（必须掩码），掩码全 0 便于核对。
  const payload = Buffer.from(text, 'utf8')
  const header = Buffer.from([0x81, 0x80 | payload.length])
  const mask = Buffer.from([0, 0, 0, 0])
  const { frames, remainder } = decodeWsFrames(Buffer.concat([header, mask, payload]))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].opcode, OPCODE.text)
  assert.equal(frames[0].payload.toString('utf8'), text)
  assert.equal(remainder.length, 0)
})

test('不完整帧留在 remainder，补齐后再解', () => {
  const full = encodeWsText('{"type":"resize","cols":80,"rows":24}')
  const first = decodeWsFrames(full.subarray(0, 6))
  assert.equal(first.frames.length, 0)
  assert.equal(first.remainder.length, 6)

  const second = decodeWsFrames(Buffer.concat([first.remainder, full.subarray(6)]))
  assert.equal(second.frames.length, 1)
  assert.equal(second.frames[0].payload.toString('utf8'), '{"type":"resize","cols":80,"rows":24}')
})

test('服务端帧不带掩码，长度分三档编码', () => {
  const small = encodeWsText('hi')
  assert.equal(small[0], 0x81)
  assert.equal(small[1], 2)

  const medium = encodeWsBinary(Buffer.alloc(200, 1))
  assert.equal(medium[0], 0x82)
  assert.equal(medium[1], 126)
  assert.equal(medium.readUInt16BE(2), 200)

  const large = encodeWsBinary(Buffer.alloc(70_000, 1))
  assert.equal(large[1], 127)
  assert.equal(Number(large.readBigUInt64BE(2)), 70_000)
})

test('超过 16MB 的帧直接丢弃剩余字节', () => {
  const header = Buffer.alloc(10)
  header[0] = 0x82
  header[1] = 127
  header.writeBigUInt64BE(BigInt(17 * 1024 * 1024), 2)
  const { frames, remainder } = decodeWsFrames(header)
  assert.equal(frames.length, 0)
  assert.equal(remainder.length, 0)
})

test('多帧连续解出', () => {
  const buffer = Buffer.concat([encodeWsText('a'), encodeWsText('b'), encodeWsFrame(OPCODE.ping, Buffer.alloc(0))])
  const { frames } = decodeWsFrames(buffer)
  assert.deepEqual(
    frames.map((frame) => frame.opcode),
    [OPCODE.text, OPCODE.text, OPCODE.ping],
  )
})

test('readSize 夹取并退回 fallback', () => {
  assert.deepEqual(readSize(new URLSearchParams('cols=120&rows=40')), { cols: 120, rows: 40 })
  assert.deepEqual(readSize(new URLSearchParams('cols=0&rows=9999')), { cols: 2, rows: 500 })
  assert.deepEqual(readSize(new URLSearchParams('')), { cols: 100, rows: 30 })
  assert.deepEqual(readSize(new URLSearchParams('cols=abc'), { cols: 80, rows: 24 }), {
    cols: 80,
    rows: 24,
  })
})

test('readSecWebSocketKey 只认非空字符串', () => {
  assert.equal(readSecWebSocketKey({ 'sec-websocket-key': 'abc' }), 'abc')
  assert.equal(readSecWebSocketKey({ 'sec-websocket-key': '' }), null)
  assert.equal(readSecWebSocketKey({}), null)
})

test('matchSessionId 解出并 decode 会话标识', () => {
  const pattern = /^\/api\/sessions\/([^/]+)\/terminal$/
  assert.equal(matchSessionId('/api/sessions/abc/terminal', pattern), 'abc')
  assert.equal(matchSessionId('/api/sessions/a%20b/terminal', pattern), 'a b')
  assert.equal(matchSessionId('/api/sessions/abc/other', pattern), null)
})
