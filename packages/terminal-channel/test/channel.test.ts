import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  clampDimension,
  inputFrames,
  MAX_INPUT_CHUNK,
  normalizeSize,
  parseControlFrame,
  parseEventFrame,
  resizeFrame,
} from '../src/index.ts'

test('尺寸夹取到 [2, 500] 并取整', () => {
  assert.equal(clampDimension(0, 80), 2)
  assert.equal(clampDimension(1, 80), 2)
  assert.equal(clampDimension(2, 80), 2)
  assert.equal(clampDimension(80.9, 24), 80)
  assert.equal(clampDimension(9999, 24), 500)
  assert.equal(clampDimension(Number.NaN, 24), 24)
  assert.equal(clampDimension(Number.POSITIVE_INFINITY, 24), 24)
})

test('normalizeSize 缺项退回 fallback', () => {
  assert.deepEqual(normalizeSize({ cols: 120 }, { cols: 80, rows: 24 }), { cols: 120, rows: 24 })
  assert.deepEqual(normalizeSize({}, { cols: 80, rows: 24 }), { cols: 80, rows: 24 })
  assert.deepEqual(normalizeSize({ cols: 1, rows: 1 }, { cols: 80, rows: 24 }), { cols: 2, rows: 2 })
})

test('输入按 MAX_INPUT_CHUNK 切片，空串不产帧', () => {
  assert.deepEqual(inputFrames(''), [])
  assert.deepEqual(inputFrames('ab'), [{ type: 'input', data: 'ab' }])
  const long = 'x'.repeat(MAX_INPUT_CHUNK + 3)
  const frames = inputFrames(long)
  assert.equal(frames.length, 2)
  assert.equal((frames[0] as { data: string }).data.length, MAX_INPUT_CHUNK)
  assert.equal((frames[1] as { data: string }).data.length, 3)
})

test('resizeFrame 只带尺寸', () => {
  assert.deepEqual(resizeFrame({ cols: 100, rows: 30 }), { type: 'resize', cols: 100, rows: 30 })
})

test('parseControlFrame 只认 input 与 resize', () => {
  assert.deepEqual(parseControlFrame('{"type":"input","data":"ls\\n"}'), {
    type: 'input',
    data: 'ls\n',
  })
  assert.deepEqual(parseControlFrame('{"type":"resize","cols":100,"rows":30}'), {
    type: 'resize',
    cols: 100,
    rows: 30,
  })
  // 尺寸非有限值不算尺寸帧：交给调用方用初始值兜底。
  assert.equal(parseControlFrame('{"type":"resize","cols":"x","rows":30}'), null)
  assert.equal(parseControlFrame('{"type":"input"}'), null)
  assert.equal(parseControlFrame('{"type":"meta","sessionId":"s"}'), null)
  assert.equal(parseControlFrame('not json'), null)
  assert.equal(parseControlFrame('null'), null)
})

test('parseEventFrame 认 meta / error / closed', () => {
  assert.deepEqual(parseEventFrame('{"type":"meta","sessionId":"s1","tmuxSession":"pi-s1","cwd":"file:///tmp"}'), {
    type: 'meta',
    sessionId: 's1',
    tmuxSession: 'pi-s1',
    cwd: 'file:///tmp',
  })
  assert.deepEqual(parseEventFrame('{"type":"meta","sessionId":"s1"}'), {
    type: 'meta',
    sessionId: 's1',
    tmuxSession: null,
    cwd: '',
  })
  assert.deepEqual(parseEventFrame('{"type":"error","message":"boom"}'), {
    type: 'error',
    message: 'boom',
  })
  assert.deepEqual(parseEventFrame('{"type":"closed"}'), { type: 'closed', message: '' })
  assert.equal(parseEventFrame('{"type":"input","data":"x"}'), null)
  assert.equal(parseEventFrame('{"type":"meta"}'), null)
})
