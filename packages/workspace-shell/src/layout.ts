import { useEffect, useState } from 'react'

export type LayoutMode = 'desktop' | 'compact'

const COMPACT_QUERY = '(max-width: 767px), (pointer: coarse) and (max-width: 1023px)'

export function isCompactViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(COMPACT_QUERY).matches
}

export function useLayoutMode(): LayoutMode {
  const [compact, setCompact] = useState<boolean>(() => isCompactViewport())

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(COMPACT_QUERY)
    const sync = () => setCompact(mql.matches)
    sync()
    mql.addEventListener('change', sync)
    return () => mql.removeEventListener('change', sync)
  }, [])

  return compact ? 'compact' : 'desktop'
}

/**
 * 移动端软键盘弹起时，iOS Safari 等浏览器不会自动收缩 layout viewport，
 * 而是收缩 visualViewport。这里返回可见视口高度与偏移，供移动外壳精准贴合。
 */
export function useVisualViewportStyle(enabled: boolean): { height?: string; transform?: string } {
  const [vp, setVp] = useState<{ height: number; offsetTop: number } | null>(null)

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setVp(null)
      return
    }
    const visualViewport = window.visualViewport
    if (!visualViewport) {
      setVp(null)
      return
    }
    const sync = () => {
      setVp({
        height: Math.round(visualViewport.height),
        offsetTop: Math.round(visualViewport.offsetTop),
      })
    }
    sync()
    visualViewport.addEventListener('resize', sync)
    visualViewport.addEventListener('scroll', sync)
    return () => {
      visualViewport.removeEventListener('resize', sync)
      visualViewport.removeEventListener('scroll', sync)
    }
  }, [enabled])

  if (!enabled || !vp) return {}
  return {
    height: `${vp.height}px`,
    transform: vp.offsetTop > 0 ? `translateY(${vp.offsetTop}px)` : undefined,
  }
}
