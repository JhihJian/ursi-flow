import { describe, expect, it } from 'vitest'
import {
  AGY_SESSION_KIND,
  createAgyModule,
  formatPhaseSummary,
  formatTokenCount,
} from './module'
import { formatUsageDetail, formatUsageWindow, type AgyUsage } from './types'
import { resolveAgyLocalCwdFromUri } from './store'

describe('agy-web module contract', () => {
  it('createAgyModule 导出符合工作区外壳契约的 id、context.kind 与 commands (openSession + prompt)', () => {
    const mod = createAgyModule({ apiBaseUrl: '/api/agy' })
    expect(mod.id).toBe('agy')
    expect(mod.title).toBe('Agy')
    expect(mod.context.kind).toBe(AGY_SESSION_KIND)
    expect(mod.keepMounted).toBe(true)
    expect(typeof mod.commands.openSession).toBe('function')
    expect(typeof mod.commands.prompt).toBe('function')
  })

  it('formatPhaseSummary 与 formatTokenCount 正确格式化遥测指标', () => {
    expect(formatTokenCount(0)).toBe('0')
    expect(formatTokenCount(14250)).toBe('14.3k')
    expect(
      formatPhaseSummary({
        category: 'output',
        substate: 'talking',
        since: 1000,
        metrics: { inputTokens: 12000, outputTps: 45.6, streamingOutputTokens: 200 },
      }),
    ).toBe('OUTPUT · talking · 45.6 t/s')

    expect(
      formatPhaseSummary({
        category: 'wait',
        substate: 'wait_tool',
        since: 1000,
        toolName: 'run_command',
      }),
    ).toBe('WAIT · run_command')
  })
})

describe('agy-web usage formatting', () => {
  const okUsage: AgyUsage = {
    status: 'ok',
    buckets: [
      { group: 'Gemini Models', window: 'weekly', usedPercent: 9, resetsAt: Date.parse('2026-12-07T10:50:49Z') },
      { group: 'Gemini Models', window: '5h', usedPercent: 34, resetsAt: Date.parse('2026-11-30T15:50:49Z') },
      { group: 'Claude and GPT models', window: 'weekly', usedPercent: 0, resetsAt: null },
    ],
    weekly: { group: 'Gemini Models', window: 'weekly', usedPercent: 9, resetsAt: Date.parse('2026-12-07T10:50:49Z') },
    session: { group: 'Gemini Models', window: '5h', usedPercent: 34, resetsAt: Date.parse('2026-11-30T15:50:49Z') },
    updatedAt: 0,
    error: null,
    kind: null,
    retryAtMs: null,
  }

  it('formatUsageWindow 用短标签展示已用百分比', () => {
    expect(formatUsageWindow(okUsage.weekly)).toBe('W 9%')
    expect(formatUsageWindow(okUsage.session)).toBe('5h 34%')
    expect(formatUsageWindow(null)).toBe('–')
  })

  it('formatUsageDetail 按分组列出明细，未使用的桶标注未使用，非 ok 时给出原因', () => {
    const detail = formatUsageDetail(okUsage)
    expect(detail.split('\n')).toHaveLength(3)
    expect(detail).toContain('Gemini Models · W 已用 9%')
    expect(detail).toContain('Claude and GPT models · W 已用 0% · 未使用')
    expect(formatUsageDetail({ ...okUsage, status: 'unavailable', error: '未登录' })).toBe('未登录')
  })

  it('resolveAgyLocalCwdFromUri 仅接受 file:// 本机目录并忽略 ssh:// 远程目录', () => {
    expect(resolveAgyLocalCwdFromUri('file:///data/dev/ursi-flow')).toBe('/data/dev/ursi-flow')
    expect(resolveAgyLocalCwdFromUri('ssh://nm105/srv/app')).toBe('')
    expect(resolveAgyLocalCwdFromUri(null)).toBe('')
  })
})
