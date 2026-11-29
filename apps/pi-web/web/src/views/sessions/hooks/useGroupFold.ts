import { useCallback, useMemo, useRef, useState } from 'react'
import { defaultFoldedGroups, type SessionGroup } from '../lib/format'

export const GROUP_VISIBLE = 8
export const SHOW_MORE_STEP = 20

/**
 * 项目组的折叠与「显示更多」。
 */
export function useGroupFold(
  groups: readonly SessionGroup[],
  activeId: string | null,
  scope: string | null,
  { searching = false }: { searching?: boolean } = {},
) {
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const [more, setMore] = useState<Record<string, number>>({})
  const lastScope = useRef(scope)
  if (lastScope.current !== scope) {
    lastScope.current = scope
    setFolded({})
    setMore({})
  }
  const foldedByDefault = useMemo(
    () => (searching ? new Set<string>() : defaultFoldedGroups(groups, activeId)),
    [groups, activeId, searching],
  )

  const toggleGroup = useCallback((key: string) => {
    setFolded((current) => {
      const next = !(current[key] ?? foldedByDefault.has(key))
      return { ...current, [key]: next }
    })
  }, [foldedByDefault])

  const showMore = useCallback((key: string) => {
    setMore((current) => ({ ...current, [key]: (current[key] ?? 0) + SHOW_MORE_STEP }))
  }, [])

  const collapseMore = useCallback((key: string) => {
    setMore((current) => ({ ...current, [key]: 0 }))
  }, [])

  return {
    isFolded: (key: string) => folded[key] ?? foldedByDefault.has(key),
    visibleCount: (key: string) => GROUP_VISIBLE + (more[key] ?? 0),
    toggleGroup,
    showMore,
    collapseMore,
  }
}
