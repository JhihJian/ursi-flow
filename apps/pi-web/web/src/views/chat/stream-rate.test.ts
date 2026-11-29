import { describe, expect, test } from 'vitest'
import {
  estimateTokens,
  estimateUpdatedTokens,
  streamRateStart,
  streamTokensPerSecond,
  tpsTone,
} from './stream-rate'

describe('stream-rate', () => {
  test('估算 CJK 与英文混合文本的 token 数', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('你好世界')).toBe(4)
    expect(estimateTokens('hello world!')).toBe(3) // 12 / 4
    expect(estimateTokens('你好abcd')).toBe(3) // 2 + 4 / 4
  })

  test('增量缓存与全量估算一致，并正确处理代理对跨块拆分', () => {
    const emoji = '🚀' // UTF-16 两个码元，属于非 CJK 字符（1 个 code point -> 0.25）
    const first = '测试' + emoji.slice(0, 1)
    const full = '测试' + emoji + 'done'

    const firstTokens = estimateUpdatedTokens(undefined, first)
    const nextTokens = estimateUpdatedTokens({ text: first, tokens: firstTokens }, full)
    expect(nextTokens).toBe(estimateTokens(full))
  })

  test('0.5 秒冷启动窗口内返回 null，超过后按增量计算速率', () => {
    const key = 'test-session:1'
    const start = streamRateStart(key, 20, 10_000)
    expect(streamTokensPerSecond(start, 40, 10_400)).toBeNull()
    expect(streamTokensPerSecond(start, 120, 12_000)).toBe(50)

    // 模拟组件重挂后再次获取同一 key 的起点：沿用原起点，不重置计数
    const remounted = streamRateStart(key, 120, 12_500)
    expect(remounted).toEqual(start)
    expect(streamTokensPerSecond(remounted, 220, 14_000)).toBe(50)
  })

  test('tpsTone 按速率分段', () => {
    expect(tpsTone(60)).toBe('fast')
    expect(tpsTone(50)).toBe('fast')
    expect(tpsTone(35)).toBe('good')
    expect(tpsTone(15)).toBe('slow')
    expect(tpsTone(8)).toBe('very-slow')
  })
})
