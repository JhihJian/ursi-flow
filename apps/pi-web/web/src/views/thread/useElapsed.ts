import { useEffect, useState } from 'react'

/**
 * 以给定起点（epoch 毫秒）计的已过去秒数，每秒跳动一次。
 *
 * 起点来自服务端事件时刻而不是本地时钟：刷新页面、断线重连后拿到 state 帧快照
 * 也能还原出正确的已运行时长。终点用本地 Date.now()，未来时刻按 0 处理（时钟略有
 * 偏差时不显示负数）。
 */
export function useElapsed(startedAt: number): number {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  return Math.max(0, Math.floor((now - startedAt) / 1000))
}
