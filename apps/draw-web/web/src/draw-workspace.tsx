import { useCallback, useEffect } from 'react'
import { BoardEditor } from './board-editor.tsx'
import { useWorkspace } from '@ursi/workspace-shell'
import { DRAW_BOARD_KIND } from './draw-board-kind.ts'
import { useDraw } from './store.tsx'

/**
 * 工作区：一张画布的编辑器，顶部一条状态行说明当前画布与保存状态。
 *
 * 没有打开画布时给一句引导，不自动打开列表第一个：自动打开会让「切模块回来」
 * 意外把上次看的画布换成别的。
 */
export function DrawWorkspace() {
  const { board, selectedBoardId, loading, saving, savedAt, error, notice, controller } = useDraw()
  const { selection, select } = useWorkspace()

  // 画布被删后选中项已经无效，把属于自己的那条全局选中清掉，别让状态栏停在一张不存在的画布上。
  useEffect(() => {
    if (!selectedBoardId && selection?.kind === DRAW_BOARD_KIND) select(null)
  }, [selectedBoardId, selection, select])

  // 稳定引用：编辑器把它挂在 onChange 依赖上，每次渲染换一个函数会让它反复重挂监听。
  const onError = useCallback(
    (caught: unknown) => controller.setNotice(caught instanceof Error ? caught.message : String(caught)),
    [controller],
  )

  // 提示是一次性的，几秒后自动消失，别一直挂在编辑器上方。
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => controller.setNotice(null), 4000)
    return () => clearTimeout(timer)
  }, [notice, controller])

  if (!board) {
    return (
      <div className="draw-app draw-workspace draw-workspace-empty">
        <p className="draw-empty-title">{loading ? '正在打开画布…' : '还没有打开画布'}</p>
        <p className="draw-hint">在左侧选一张画布，或者右键集合新建一张。</p>
        {error ? <p className="draw-error">{error}</p> : null}
      </div>
    )
  }

  return (
    <div className="draw-app draw-workspace">
      <div className="draw-workspace-bar">
        <span className="draw-workspace-title" title={board.title}>
          {board.title}
        </span>
        <span className={`draw-save-state${saving ? ' is-saving' : ''}`}>
          {saving ? '保存中…' : savedAt ? `已保存 ${formatTime(savedAt)}` : '已是最新'}
        </span>
      </div>
      <div className="draw-workspace-canvas">
        <BoardEditor
          boardId={board.id}
          scene={board.scene}
          onQueue={controller.queueScene}
          onFlush={controller.flush}
          onError={onError}
        />
      </div>
      {notice ? <p className="draw-toast">{notice}</p> : null}
    </div>
  )
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
