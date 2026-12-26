import { useEffect, useState } from 'react'

export type LayoutMode = 'desktop' | 'compact'

const COMPACT_QUERY = '(max-width: 767px), (pointer: coarse) and (max-width: 1023px)'
/** 视口高度相对基准最大高度收缩超过该阈值，视为软键盘已唤起。 */
const KEYBOARD_THRESHOLD_PX = 120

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

export interface VisualViewportState {
  style: { height?: string; transform?: string }
  keyboardOpen: boolean
}

/**
 * 移动端软键盘视口适配：
 * - 键盘未唤起时清空内联 height/transform，完全交回原生 100dvh，杜绝键盘收起后残留底部空白。
 * - 监听 visualViewport.resize/scroll、window.resize、orientationchange 及 focusout（含延迟兜底），
 *   收起时主动归零页面滚动偏移。
 */
export function useVisualViewport(enabled: boolean): VisualViewportState {
  const [state, setState] = useState<VisualViewportState>({ style: {}, keyboardOpen: false })

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setState({ style: {}, keyboardOpen: false })
      return
    }
    const visualViewport = window.visualViewport
    if (!visualViewport) {
      setState({ style: {}, keyboardOpen: false })
      return
    }

    let baselineHeight = Math.max(window.innerHeight, Math.round(visualViewport.height))
    let lastWidth = Math.round(visualViewport.width)
    let timers: Array<ReturnType<typeof setTimeout>> = []

    const clearTimers = () => {
      for (const timer of timers) clearTimeout(timer)
      timers = []
    }

    const sync = () => {
      const width = Math.round(visualViewport.width)
      const height = Math.round(visualViewport.height)
      const offsetTop = Math.round(visualViewport.offsetTop)
      const winHeight = window.innerHeight

      // 旋转屏幕或宽度变化时重置基准高度。
      if (Math.abs(width - lastWidth) > 40) {
        lastWidth = width
        baselineHeight = Math.max(winHeight, height)
      } else if (height > baselineHeight) {
        baselineHeight = height
      } else if (winHeight > baselineHeight) {
        baselineHeight = winHeight
      }

      const delta = baselineHeight - height
      const keyboardOpen = delta > KEYBOARD_THRESHOLD_PX

      if (!keyboardOpen) {
        if (window.scrollY !== 0 || offsetTop !== 0) {
          window.scrollTo(0, 0)
        }
        setState((prev) =>
          prev.keyboardOpen || prev.style.height || prev.style.transform
            ? { style: {}, keyboardOpen: false }
            : prev,
        )
        return
      }

      const nextTransform = offsetTop > 0 ? `translateY(${offsetTop}px)` : undefined
      const nextHeight = `${height}px`
      setState((prev) =>
        prev.keyboardOpen &&
        prev.style.height === nextHeight &&
        prev.style.transform === nextTransform
          ? prev
          : {
              style: { height: nextHeight, transform: nextTransform },
              keyboardOpen: true,
            },
      )
    }

    const scheduleSyncBurst = () => {
      clearTimers()
      sync()
      // iOS Safari 键盘动画收起后常延迟更新 visualViewport，补发多次校准避免底部留白。
      for (const delay of [80, 220, 420]) {
        timers.push(setTimeout(sync, delay))
      }
    }

    const onOrientationChange = () => {
      baselineHeight = 0
      scheduleSyncBurst()
    }

    sync()
    visualViewport.addEventListener('resize', sync)
    visualViewport.addEventListener('scroll', sync)
    window.addEventListener('resize', sync)
    window.addEventListener('orientationchange', onOrientationChange)
    window.addEventListener('focusout', scheduleSyncBurst)
    window.addEventListener('focusin', scheduleSyncBurst)

    return () => {
      clearTimers()
      visualViewport.removeEventListener('resize', sync)
      visualViewport.removeEventListener('scroll', sync)
      window.removeEventListener('resize', sync)
      window.removeEventListener('orientationchange', onOrientationChange)
      window.removeEventListener('focusout', scheduleSyncBurst)
      window.removeEventListener('focusin', scheduleSyncBurst)
    }
  }, [enabled])

  return state
}

export function useVisualViewportStyle(enabled: boolean): { height?: string; transform?: string } {
  return useVisualViewport(enabled).style
}
