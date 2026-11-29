/**
 * 流式响应期间的 Token 增量估算与 TPS（tokens/s）速率计算。
 *
 * 将起点状态保存在模块级 Map 中，避免切换会话再切回或组件重挂后
 * 把此前已输出的全部 token 除以重挂后的极短时间导致速率虚高。
 */

const CJK_PATTERN = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}\uac00-\ud7af]/u

/** 粗略估算文本 token 数：CJK 约 1 字/token，其余字符约 4 字符/token。 */
export function estimateTokens(text: string): number {
  let cjk = 0
  let rest = 0
  for (const ch of text) {
    if (CJK_PATTERN.test(ch)) cjk++
    else rest++
  }
  return cjk + rest / 4
}

export interface TokenEstimateCacheEntry {
  text: string
  tokens: number
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff
}

/** 利用前缀缓存增量估算 token 数，避免每次流式追加都重扫整段文本。 */
export function estimateUpdatedTokens(
  previous: TokenEstimateCacheEntry | undefined,
  text: string,
): number {
  if (!previous || !text.startsWith(previous.text)) return estimateTokens(text)

  let baseTokens = previous.tokens
  let suffixStart = previous.text.length
  if (
    suffixStart > 0 &&
    suffixStart < text.length &&
    isHighSurrogate(previous.text.charCodeAt(suffixStart - 1)) &&
    isLowSurrogate(text.charCodeAt(suffixStart))
  ) {
    baseTokens -= 1 / 4
    suffixStart--
  }
  return baseTokens + estimateTokens(text.slice(suffixStart))
}

export interface StreamRateStart {
  at: number
  tokens: number
}

const MAX_TRACKED_REPLIES = 32
const starts = new Map<string, StreamRateStart>()

/** 记录或复用某条流式回复的速率采样起点。 */
export function streamRateStart(key: string | null, tokens: number, now: number): StreamRateStart {
  const known = key === null ? undefined : starts.get(key)
  if (known) return known
  const start = { at: now, tokens }
  if (key !== null) {
    starts.set(key, start)
    if (starts.size > MAX_TRACKED_REPLIES) {
      const oldest = starts.keys().next().value
      if (oldest !== undefined) starts.delete(oldest)
    }
  }
  return start
}

/** 计算流式输出速率（tokens/s）；冷启动 0.5 秒内返回 null 以免抖动。 */
export function streamTokensPerSecond(
  start: StreamRateStart,
  tokens: number,
  now: number,
): number | null {
  const elapsedSeconds = (now - start.at) / 1000
  return elapsedSeconds > 0.5 ? Math.max(0, tokens - start.tokens) / elapsedSeconds : null
}

export type TpsTone = 'fast' | 'good' | 'slow' | 'very-slow'

/** 按速率分段返回视觉档位，用于徽章配色。 */
export function tpsTone(tps: number): TpsTone {
  if (tps >= 50) return 'fast'
  if (tps >= 30) return 'good'
  if (tps >= 15) return 'slow'
  return 'very-slow'
}
