import type { SessionPhase } from './phase.ts'

/**
 * 会话卡片的数字写法：两种语言都不涉及，所以可以共用。
 * 阶段文案带语言差异（`OUTPUT · thinking` 与 `思考中`），留在各自模块里。
 */

/**
 * Token 数量：`950`、`12.4k`、`1.25M`。
 *
 * 千位以下取整；千位保留一位小数并去掉尾随 `.0`；百千位（`>= 100k`）取整，
 * 因为此时小数位没有信息量；百万位在 `10M` 以下保留两位小数，避免
 * `1.25M` 与 `1.3M` 这类同一数量级不同写法的漂移。
 */
export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count >= 1_000_000) {
    const millions = count / 1_000_000
    return `${millions >= 10 ? millions.toFixed(1) : trimZeros(millions.toFixed(2))}M`
  }
  if (count >= 1_000) {
    const thousands = count / 1_000
    return `${thousands >= 100 ? Math.round(thousands) : trimZeros(thousands.toFixed(1))}k`
  }
  return String(Math.round(count))
}

/** 输出速率：`48.2 t/s`；未知时为 `-- t/s`。 */
export function formatOutputTps(tps: number | null): string {
  return tps !== null && Number.isFinite(tps) ? `${tps.toFixed(1)} t/s` : '-- t/s'
}

function trimZeros(value: string): string {
  return value.includes('.') ? value.replace(/\.?0+$/, '') : value
}

/**
 * 一句话说清会话此刻在干什么，供状态栏与侧栏标题用。
 *
 * 同一个会话会同时出现在自己的工作台与观测台里，各处必须说同一句话，
 * 所以这句文案也归契约。需要结构化标签（分类角标 + 说明）的地方由调用方自己拼。
 */
export function formatPhaseSummary(phase: SessionPhase): string {
  if (phase.category === 'output') {
    const tps = phase.metrics.outputTps !== null ? ` · ${formatOutputTps(phase.metrics.outputTps)}` : ''
    switch (phase.substate) {
      case 'thinking':
        return `思考中${tps}`
      case 'tool_calling':
        return `调用 ${phase.toolName ?? 'tool'}${tps}`
      case 'talking':
      default:
        return `输出中${tps}`
    }
  }
  switch (phase.substate) {
    case 'wait_tool':
      return `执行 ${phase.toolName ?? 'tool'}`
    case 'wait_llm':
      return '等待模型'
    case 'wait_user':
    default:
      return phase.interactionKind && phase.interactionKind !== 'idle'
        ? `等待确认 (${phase.interactionKind})`
        : '空闲等待输入'
  }
}
