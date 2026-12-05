import type { WorkspaceModule } from '@ursi/workspace-shell'
import { version } from '../package.json'
import { createDrawApi, type DrawApi } from './api.ts'
import { DRAW_BOARD_KIND } from './draw-board-kind.ts'
import { DrawSidebar } from './draw-sidebar.tsx'
import { DrawWorkspace } from './draw-workspace.tsx'
import { createDrawController, type DrawController } from './store.ts'
import { DrawProvider, useDraw } from './store.tsx'

export { DRAW_BOARD_KIND }

export interface DrawModuleOptions {
  /** 宿主注入的接口前缀，缺省 `/api/draw-web`。 */
  apiBaseUrl?: string
  /** 保存防抖毫秒数，测试里可调小。 */
  saveDebounceMs?: number
}

export interface DrawCommands {
  /** 打开一张画布（列表里必须已有这张）。 */
  openBoard: (input: { boardId: string }) => Promise<void>
  /** 冲掉未落盘的改动，例如宿主切换模块或关页面前。 */
  flush: () => Promise<void>
  /** 重新拉取集合与画布清单。 */
  refresh: () => Promise<void>
}

export type DrawModule = WorkspaceModule & { commands: DrawCommands; api: DrawApi }

/** 状态栏：集合数、画布数、保存状态。时间格式与工作区状态行保持一致（24 小时制）。 */
function DrawStatus() {
  const { collections, boards, saving, savedAt } = useDraw()
  return (
    <span className="draw-status">
      {collections.length} 集合 · {boards.length} 画布 ·{' '}
      {saving ? '保存中…' : savedAt ? `已保存 ${formatClock(savedAt)}` : '已同步'}
    </span>
  )
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * 白板模块：集合管理画布，画布由 Excalidraw 编辑。
 *
 * 数据归属：集合与画布场景都在本模块服务端的 sqlite 库（`$URSI_HOME/draw-web/draw.db`），
 * 前端不存第二份。选中的画布走外壳的全局选中，kind 为 `draw.board`。
 */
export function createDrawModule(options: DrawModuleOptions = {}): DrawModule {
  const apiBaseUrl = (options.apiBaseUrl ?? '/api/draw-web').replace(/\/+$/, '')
  // Excalidraw 按这个前缀取字体子集，必须早于编辑器挂载就位：
  // 它在首次渲染前就会发起字体请求，放到组件 effect 里已经晚了。
  if (typeof window !== 'undefined') {
    ;(window as unknown as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH =
      `${apiBaseUrl}/fonts/`
  }
  const api = createDrawApi(apiBaseUrl)
  const controller: DrawController = createDrawController(api, {
    saveDebounceMs: options.saveDebounceMs,
  })

  return {
    id: 'draw',
    title: 'Draw',
    version,
    Provider: ({ children }) => <DrawProvider controller={controller}>{children}</DrawProvider>,
    Sidebar: DrawSidebar,
    Workspace: DrawWorkspace,
    context: {
      kind: DRAW_BOARD_KIND,
      summary: (selection) => selection.label ?? selection.id,
      Status: DrawStatus,
    },
    minSidebarSize: 240,
    collapsedSidebarSize: 32,
    api,
    commands: {
      openBoard: async ({ boardId }) => {
        await controller.selectBoard(boardId)
      },
      flush: () => controller.flush(),
      refresh: () => controller.refresh(),
    },
  }
}
