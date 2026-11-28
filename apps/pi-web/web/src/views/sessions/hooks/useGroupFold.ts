import { useCallback, useMemo, useRef, useState } from 'react'
import { defaultFoldedGroups, type SessionGroup } from '../lib/format'

/** 每个项目组默认显示这么多条会话，「显示更多」一次再放 20 条。 */
export const GROUP_VISIBLE = 8
export const SHOW_MORE_STEP = 20

/** 链折叠键的前缀：与组键共用一个 state，靠它区分两种键。 */
export const CHAIN_PREFIX = 'chain:'

/**
 * 项目组的折叠与「显示更多」+ 会话链的折叠。有搜索词时命中的组默认全部展开。
 *
 * 组与链的折叠状态都记在一个 state 里（链键加 `chain:` 前缀），换根目录时整份
 * 清空：同一个项目可能出现在两个根下，在一处折叠过不该带到另一处。清空在渲染期
 * 比对 scope 完成，首帧就是新目录的默认样子。
 *
 * 链的展开规则与组不同：链内含会话页正指向的会话、或任一行有运行态（活会话）时
 * **强制展开**，压过用户的手动折叠记录；用户的折叠只对其余链生效。组的折叠仍是
 * 「用户记录 ?? 默认」，选中只是默认展开，不压用户记录。链默认折叠。
 */
export function useGroupFold(
  groups: readonly SessionGroup[],
  /** 会话页正指向的会话 id，它所在的组与链默认展开。 */
  activeId: string | null,
  scope: string | null,
  { searching = false }: { searching?: boolean } = {},
) {
  // 用户点过的组（与链）记在这里；没记的按默认规则。
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const [more, setMore] = useState<Record<string, number>>({})
  const lastScope = useRef(scope)
  if (lastScope.current !== scope) {
    lastScope.current = scope
    // 换了目录：直接改 state 的起始值，这一帧就不再沿用旧目录的记录。
    setFolded({})
    setMore({})
  }
  // 搜索时命中的组全部展开：搜到 30 条散在 20 个组里，组全折叠就得逐个点开。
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

  /**
   * 链要不要收起。`forceOpen` 由调用方算好（子树含 activeId 或活会话），
   * 命中时永远展开，用户记录不参与。
   */
  const isChainFolded = useCallback(
    (chainKey: string, forceOpen: boolean): boolean => {
      if (forceOpen) return false
      return folded[chainKey] ?? true
    },
    [folded],
  )

  const toggleChain = useCallback((chainKey: string) => {
    setFolded((current) => ({ ...current, [chainKey]: !(current[chainKey] ?? true) }))
  }, [])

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
    isChainFolded,
    toggleChain,
    showMore,
    collapseMore,
  }
}
