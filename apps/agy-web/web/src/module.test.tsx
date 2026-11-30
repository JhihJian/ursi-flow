import { describe, expect, it } from 'vitest'
import {
  AGY_SESSION_KIND,
  createAgyModule,
  formatPhaseSummary,
  formatTokenCount,
} from './module'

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
