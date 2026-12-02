import { useCallback, useRef, useState } from 'react'

export const GROUP_VISIBLE = 8
export const SHOW_MORE_STEP = 20

/**
 * 项目组内的「显示更多」分页计数（项目组本身默认全部平铺展开，不折叠）。
 */
export function useGroupFold(scope: string | null) {
  const [more, setMore] = useState<Record<string, number>>({})
  const lastScope = useRef(scope)
  if (lastScope.current !== scope) {
    lastScope.current = scope
    setMore({})
  }

  const showMore = useCallback((key: string) => {
    setMore((current) => ({ ...current, [key]: (current[key] ?? 0) + SHOW_MORE_STEP }))
  }, [])

  const collapseMore = useCallback((key: string) => {
    setMore((current) => ({ ...current, [key]: 0 }))
  }, [])

  return {
    visibleCount: (key: string) => GROUP_VISIBLE + (more[key] ?? 0),
    showMore,
    collapseMore,
  }
}
