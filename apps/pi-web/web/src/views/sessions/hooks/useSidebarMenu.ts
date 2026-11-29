import { useCallback, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { copyText } from '@ursi/clipboard'
import type { MenuItem, MenuState } from '@ursi/sidebar'
import type { SessionRow } from '../api'
import type { SessionGroup } from '../lib/format'
import { sessionTitle } from '../lib/format'
import { errorMessage } from '../lib/ui'

interface MenuActions {
  deleteSession: (row: SessionRow) => void
  togglePin: (projectKey: string, pinned: boolean) => void
  /** 释放本进程装配的运行时，文件不动。 */
  evictSession: (sessionId: string) => void
  /** 本进程装配过的会话 id：只有这些行才能释放运行时。 */
  localSessionIds: ReadonlySet<string>
  /** 续接：打开对话页，装配运行时。只有能续的行才给这一项。 */
  resumeSession: (row: SessionRow) => void
  /** 复制失败等需要用户看见的提示，接会话域的提示条。 */
  notify: (notice: { kind: 'info' | 'error'; message: string }) => void
}

/**
 * 侧栏的右键菜单：项目组菜单、会话行菜单，以及删除的原位二次确认。
 *
 * 确认层要落在刚才菜单的位置上，但那时菜单 state 已经清空，所以坐标另存一份。
 */
export function useSidebarMenu({
  deleteSession,
  togglePin,
  evictSession,
  localSessionIds,
  resumeSession,
  notify,
  menuContainer,
}: MenuActions & { menuContainer: HTMLElement | null }) {
  const [menu, setMenu] = useState<MenuState | null>(null)
  const menuAt = useRef({ x: 0, y: 0 })

  /** 把视口坐标换成菜单容器坐标；容器未挂载时不开菜单。 */
  const openMenu = useCallback(
    (event: ReactMouseEvent, items: MenuItem[], heading?: string) => {
      event.preventDefault()
      event.stopPropagation()
      if (!menuContainer) return
      const rect = menuContainer.getBoundingClientRect()
      menuAt.current = { x: event.clientX - rect.left, y: event.clientY - rect.top }
      setMenu({ x: menuAt.current.x, y: menuAt.current.y, items, heading })
    },
    [menuContainer],
  )

  /** 项目组右键：关注 / 取消关注。 */
  const projectMenu = useCallback(
    (event: ReactMouseEvent, group: SessionGroup, pinned: boolean) => {
      openMenu(
        event,
        [{ label: pinned ? '取消特别关注' : '设为特别关注', onSelect: () => togglePin(group.key, !pinned) }],
        group.name,
      )
    },
    [openMenu, togglePin],
  )

  /** 复制成功后提示一瞬，失败给出原因。局域网 HTTP 下剪贴板走兜底实现，仍可能被拒绝。 */
  const copyThenNotify = useCallback(
    (text: string, subject: string) => {
      void copyText(text)
        .then(() => notify({ kind: 'info', message: `已复制${subject}` }))
        .catch((error: unknown) => notify({ kind: 'error', message: `复制失败：${errorMessage(error)}` }))
    },
    [notify],
  )

  /**
   * 删除的二次确认：菜单已经关掉，用同一位置再弹一个菜单，
   * 确认项本身也带删除语义的颜色。
   */
  const confirmDelete = useCallback(
    (row: SessionRow) => {
      setMenu({
        x: menuAt.current.x,
        y: menuAt.current.y,
        heading: `删除「${sessionTitle(row)}」？`,
        items: [
          { label: '删除会话文件', danger: true, onSelect: () => deleteSession(row) },
          { label: '取消', onSelect: () => undefined },
        ],
      })
    },
    [deleteSession],
  )

  /** 会话行右键：续接、复制标识与路径、释放运行时（仅本进程装配过的）、删除。打开就是单击行，不重复给。 */
  const sessionMenu = useCallback(
    (event: ReactMouseEvent, row: SessionRow) => {
      const assembled = localSessionIds.has(row.id)
      openMenu(
        event,
        [
          {
            label: '继续会话',
            onSelect: () => resumeSession(row),
            disabled: !row.capabilities.canContinue,
            reason: '这条会话没有可续的文件',
          },
          { label: '复制会话 ID', onSelect: () => copyThenNotify(row.id, '会话 ID') },
          { label: '复制文件路径', onSelect: () => copyThenNotify(row.path, '文件路径') },
          {
            label: '释放运行时',
            onSelect: () => evictSession(row.id),
            disabled: !assembled,
            reason: '这条会话没有本进程的运行时',
          },
          { label: '删除会话…', danger: true, onSelect: () => confirmDelete(row) },
        ],
        sessionTitle(row),
      )
    },
    [openMenu, confirmDelete, copyThenNotify, evictSession, localSessionIds, resumeSession],
  )

  const close = useCallback(() => setMenu(null), [])

  return { menu, close, projectMenu, sessionMenu }
}
