import assert from 'node:assert/strict'
import test from 'node:test'
import { transcriptDelta } from '../src/runtime/chat.ts'

/**
 * transcript 帧的增量判定：追加是常态（每轮对话只加行），压缩与外部重写是例外。
 * 判错的方向只有一个：把非追加当追加会丢内容；把追加当全量只是多传一遍，不会错。
 */

test('内容相同返回 null，不广播', () => {
  assert.equal(transcriptDelta('a\nb\n', 'a\nb\n'), null)
})

test('严格追加返回增量', () => {
  assert.deepEqual(transcriptDelta('a\n', 'a\nb\nc\n'), { kind: 'append', jsonl: 'b\nc\n' })
})

test('空串到任意文本是追加（新会话第一行）', () => {
  assert.deepEqual(transcriptDelta('', 'a\n'), { kind: 'append', jsonl: 'a\n' })
})

test('非前缀变化回全量', () => {
  assert.deepEqual(transcriptDelta('a\nb\n', 'a\nx\n'), { kind: 'full', jsonl: 'a\nx\n' })
})

test('变短（压缩、外部重写）回全量', () => {
  assert.deepEqual(transcriptDelta('a\nb\nc\n', 'a\n'), { kind: 'full', jsonl: 'a\n' })
})

test('等长不同内容回全量', () => {
  assert.deepEqual(transcriptDelta('a\n', 'x\n'), { kind: 'full', jsonl: 'x\n' })
})

test('空串到空串是 null', () => {
  assert.equal(transcriptDelta('', ''), null)
})

test('全量到空串（会话被清空）回全量', () => {
  assert.deepEqual(transcriptDelta('a\n', ''), { kind: 'full', jsonl: '' })
})
