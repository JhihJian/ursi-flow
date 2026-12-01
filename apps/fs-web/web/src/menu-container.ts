import { createContext, useCallback, useContext, useState } from 'react'
import type { MenuItem, MenuState } from '@ursi/sidebar'

/**
 * 浮层（右键菜单、git 栏弹层）的挂载容器：侧边栏根（.wsx-explorer），不滚动。
 * 坐标相对它换算，菜单 portal 进它，不用全局 position: fixed。
 * 单独成文件，避免 explorer 与它的消费者（tree / workspace-list / git-popover）互相 import。
 */
const MenuContainerContext = createContext<HTMLElement | null>(null)

export const MenuContainerProvider = MenuContainerContext.Provider

export function useMenuContainer(): HTMLElement | null {
  return useContext(MenuContainerContext)
}

export type OpenMenu = (clientX: number, clientY: number, items: MenuItem[], heading?: string) => void

/** 侧边栏右键菜单状态与视口→容器坐标换算 helper，供 FileTree 与 WorkspaceList 共用。 */
export function useContextMenuState(): {
  menu: MenuState | null
  menuContainer: HTMLElement | null
  openMenu: OpenMenu
  closeMenu: () => void
} {
  const [menu, setMenu] = useState<MenuState | null>(null)
  const menuContainer = useMenuContainer()
  const openMenu: OpenMenu = useCallback(
    (clientX, clientY, items, heading) => {
      if (!menuContainer) return
      const rect = menuContainer.getBoundingClientRect()
      setMenu({ x: clientX - rect.left, y: clientY - rect.top, items, heading })
    },
    [menuContainer],
  )
  const closeMenu = useCallback(() => setMenu(null), [])
  return { menu, menuContainer, openMenu, closeMenu }
}
