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
  notify: (notice: { kind: 'info' | 'error'; message: string }) => void
}

export function useSidebarMenu({
  deleteSession,
  togglePin,
  evictSession,
  localSessionIds,
  notify,
  menuContainer,
}: MenuActions & { menuContainer: HTMLElement | null }) {
  const [menu, setMenu] = useState<MenuState | null>(null)
  const menuAt = useRef({ x: 0, y: 0 })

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

  const copyThenNotify = useCallback(
    (text: string, subject: string) => {
      void copyText(text)
        .then(() => notify({ kind: 'info', message: `已复制${subject}` }))
        .catch((error: unknown) => notify({ kind: 'error', message: `复制失败：${errorMessage(error)}` }))
    },
    [notify],
  )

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

  const sessionMenu = useCallback(
    (event: ReactMouseEvent, row: SessionRow) => {
      const assembled = localSessionIds.has(row.id)
      openMenu(
        event,
        [
          { label: '复制会话 ID', onSelect: () => copyThenNotify(row.id, '会话 ID') },
          ...(row.path ? [{ label: '复制文件路径', onSelect: () => copyThenNotify(row.path, '文件路径') }] : []),
          {
            label: '释放运行时',
            onSelect: () => evictSession(row.id),
            disabled: !assembled,
            reason: '这条会话没有本进程的运行时',
          },
          ...(row.path ? [{ label: '删除会话…', danger: true, onSelect: () => confirmDelete(row) }] : []),
        ],
        sessionTitle(row),
      )
    },
    [openMenu, confirmDelete, copyThenNotify, evictSession, localSessionIds],
  )

  const close = useCallback(() => setMenu(null), [])

  return { menu, close, projectMenu, sessionMenu }
}
