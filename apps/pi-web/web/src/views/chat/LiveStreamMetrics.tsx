import { useEffect, useMemo, useRef, useState } from 'react'
import {
  estimateUpdatedTokens,
  streamRateStart,
  streamTokensPerSecond,
  tpsTone,
  type StreamRateStart,
  type TokenEstimateCacheEntry,
} from './stream-rate'

export interface LiveStreamMetricsProps {
  active: boolean
  rateKey: string | null
  thinking: string
  partial: string
  toolCallText: string
}

/**
 * 流式输出期间的实时估算 Token 与 TPS（tokens/s）徽章。
 * 以 300ms 节拍采样，避免每个 SSE delta 触发数字跳动。
 */
export function LiveStreamMetrics({
  active,
  rateKey,
  thinking,
  partial,
  toolCallText,
}: LiveStreamMetricsProps) {
  const cacheRef = useRef<Map<string, TokenEstimateCacheEntry>>(new Map())
  const streamStartRef = useRef<StreamRateStart | null>(null)
  const [tps, setTps] = useState<number | null>(null)

  const estimatedTokens = useMemo(() => {
    if (!active) {
      cacheRef.current = new Map()
      return 0
    }
    const entries: Array<[string, string]> = [
      ['thinking', thinking],
      ['partial', partial],
      ['toolCall', toolCallText],
    ]
    const nextCache = new Map<string, TokenEstimateCacheEntry>()
    let total = 0
    for (const [slot, text] of entries) {
      if (!text) continue
      const tokens = estimateUpdatedTokens(cacheRef.current.get(slot), text)
      nextCache.set(slot, { text, tokens })
      total += tokens
    }
    cacheRef.current = nextCache
    return total
  }, [active, thinking, partial, toolCallText])

  const estimatedTokensRef = useRef(estimatedTokens)
  estimatedTokensRef.current = estimatedTokens
  const rateKeyRef = useRef(rateKey)
  rateKeyRef.current = rateKey

  useEffect(() => {
    streamStartRef.current = null
    setTps(null)
  }, [rateKey])

  useEffect(() => {
    if (!active) {
      streamStartRef.current = null
      setTps(null)
      return
    }
    const tick = () => {
      const tokens = estimatedTokensRef.current
      if (tokens <= 0) return
      const now = Date.now()
      streamStartRef.current ??= streamRateStart(rateKeyRef.current, tokens, now)
      const rate = streamTokensPerSecond(streamStartRef.current, tokens, now)
      if (rate !== null) setTps(rate)
    }
    tick()
    const timer = window.setInterval(tick, 300)
    return () => window.clearInterval(timer)
  }, [active])

  const roundedTokens = Math.round(estimatedTokens)
  if (roundedTokens <= 0) return null

  return (
    <span className="pichat-stream-metrics" title="流式输出期间的估算 Token 数">
      <span className="pichat-stream-tokens">↓ {roundedTokens}</span>
      {tps !== null ? (
        <span className="pichat-tps-badge" data-tone={tpsTone(tps)}>
          {tps.toFixed(1)} t/s
        </span>
      ) : null}
    </span>
  )
}
