import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatOutputTps, formatPhaseSummary, formatTokenCount } from '../src/format.ts'

test('千位以下取整，非法与负数归零', () => {
  assert.equal(formatTokenCount(0), '0')
  assert.equal(formatTokenCount(-5), '0')
  assert.equal(formatTokenCount(Number.NaN), '0')
  assert.equal(formatTokenCount(950), '950')
  assert.equal(formatTokenCount(950.6), '951')
})

test('千位保留一位小数并去掉尾随 .0', () => {
  assert.equal(formatTokenCount(1_000), '1k')
  assert.equal(formatTokenCount(12_400), '12.4k')
  assert.equal(formatTokenCount(99_949), '99.9k')
})

test('百千位取整：小数位此时没有信息量', () => {
  assert.equal(formatTokenCount(100_000), '100k')
  assert.equal(formatTokenCount(123_456), '123k')
})

test('百万位 10 以下保留两位小数，10 以上保留一位', () => {
  assert.equal(formatTokenCount(1_250_000), '1.25M')
  assert.equal(formatTokenCount(2_000_000), '2M')
  assert.equal(formatTokenCount(12_500_000), '12.5M')
})

test('输出速率未知时写 -- t/s', () => {
  assert.equal(formatOutputTps(48.24), '48.2 t/s')
  assert.equal(formatOutputTps(null), '-- t/s')
  assert.equal(formatOutputTps(Number.NaN), '-- t/s')
})

test('阶段一句话：输出带速率，等待带工具名与确认方式', () => {
  const tps = 48.24
  assert.equal(
    formatPhaseSummary({ category: 'output', substate: 'thinking', since: 0, metrics: { inputTokens: 0, outputTps: tps, streamingOutputTokens: 0 } }),
    '思考中 · 48.2 t/s',
  )
  assert.equal(
    formatPhaseSummary({ category: 'output', substate: 'talking', since: 0, metrics: { inputTokens: 0, outputTps: null, streamingOutputTokens: 0 } }),
    '输出中',
  )
  assert.equal(
    formatPhaseSummary({ category: 'output', substate: 'tool_calling', since: 0, toolName: 'bash', metrics: { inputTokens: 0, outputTps: null, streamingOutputTokens: 0 } }),
    '调用 bash',
  )
  assert.equal(formatPhaseSummary({ category: 'wait', substate: 'wait_tool', since: 0, toolName: 'read' }), '执行 read')
  assert.equal(formatPhaseSummary({ category: 'wait', substate: 'wait_llm', since: 0 }), '等待模型')
  assert.equal(
    formatPhaseSummary({ category: 'wait', substate: 'wait_user', since: 0, interactionKind: 'confirm' }),
    '等待确认 (confirm)',
  )
  assert.equal(
    formatPhaseSummary({ category: 'wait', substate: 'wait_user', since: 0, interactionKind: 'idle' }),
    '空闲等待输入',
  )
})
