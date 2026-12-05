import { Suspense, lazy, useEffect } from 'react'

/**
 * Excalidraw 编辑器的加载边界。
 *
 * 白板引擎是重依赖（编辑器本体 + 字体子集化 worker + 语言包），必须单独分块：
 * 只有真正打开一张画布时才下载它，模块首屏只留侧边栏与画布列表。
 *
 * 字体前缀由模块工厂在创建时写进 window，这里不再传接口地址：Excalidraw 在
 * 首次渲染前就会取字体，晚于挂载再设已经来不及。
 */
const ExcalidrawCanvas = lazy(() => import('./canvas.tsx'))

export interface BoardEditorProps {
  boardId: string
  /** 该画布的场景 JSON 文本，来自服务端。 */
  scene: string
  /** 场景改动交给 store 的保存队列。 */
  onQueue: (scene: string, elementCount: number) => void
  /** 切画布或卸载前冲掉未落盘的改动。 */
  onFlush: () => void
  onError: (error: unknown) => void
}

export function BoardEditor({ boardId, scene, onQueue, onFlush, onError }: BoardEditorProps) {
  // 卸载时把没写完的改动落盘，避免关掉面板丢掉最后几笔。
  useEffect(() => () => onFlush(), [onFlush])

  return (
    <div className="draw-editor">
      <Suspense fallback={<div className="draw-editor-fallback">正在加载白板引擎…</div>}>
        <ExcalidrawCanvas
          key={boardId}
          boardId={boardId}
          scene={scene}
          onQueue={onQueue}
          onError={onError}
        />
      </Suspense>
    </div>
  )
}
