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
