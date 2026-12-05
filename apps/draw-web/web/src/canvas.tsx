import { useCallback, useMemo } from 'react'
import { Excalidraw, serializeAsJSON } from '@excalidraw/excalidraw'
import type { ExcalidrawInitialDataState } from '@excalidraw/excalidraw/types'
import type { OrderedExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import type { AppState, BinaryFiles } from '@excalidraw/excalidraw/types'
import '@excalidraw/excalidraw/index.css'

/**
 * 一张画布的编辑器实例。
 *
 * 三条边界：
 * 1. 场景由父级按 boardId 取回，编辑器只在挂载时读一次 `initialData`；
 *    换画布靠 `key` 重挂，不原地换数据——Excalidraw 的 initialData 只生效一次。
 * 2. 用户改动在 onChange 里立刻序列化交给保存队列，落盘时机由队列的防抖决定。
 *    只留一层防抖：编辑器这层再攒一次会让切画布丢掉最后一段改动。
 * 3. appState 只回填视图与样式偏好，选中态、滚动、当前工具都是会话态，不落盘。
 */

/** 只挑这些 appState 字段回填：其余属于会话态，不该跨设备搬。 */
const RESTORED_APP_STATE_KEYS = [
  'viewBackgroundColor',
  'gridSize',
  'currentItemStrokeColor',
  'currentItemBackgroundColor',
  'currentItemFillStyle',
  'currentItemStrokeWidth',
  'currentItemStrokeStyle',
  'currentItemRoughness',
  'currentItemOpacity',
  'currentItemFontFamily',
  'currentItemFontSize',
  'currentItemTextAlign',
  'currentItemStartArrowhead',
  'currentItemEndArrowhead',
] as const

interface StoredScene {
  elements?: unknown
  appState?: Record<string, unknown>
  files?: unknown
}

function parseScene(scene: string): StoredScene {
  try {
    const parsed = JSON.parse(scene) as StoredScene
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function pickAppState(raw: Record<string, unknown> | undefined): Partial<AppState> {
  if (!raw) return {}
  const picked: Record<string, unknown> = {}
  for (const key of RESTORED_APP_STATE_KEYS) {
    if (raw[key] !== undefined) picked[key] = raw[key]
  }
  return picked as Partial<AppState>
}

export interface ExcalidrawCanvasProps {
  boardId: string
  scene: string
  onQueue: (scene: string, elementCount: number) => void
  onError: (error: unknown) => void
}

export default function ExcalidrawCanvas({
  boardId,
  scene,
  onQueue,
  onError,
}: ExcalidrawCanvasProps) {
  const initialData = useMemo<ExcalidrawInitialDataState>(() => {
    const stored = parseScene(scene)
    return {
      elements: (stored.elements ?? []) as ExcalidrawInitialDataState['elements'],
      appState: pickAppState(stored.appState),
      files: (stored.files ?? {}) as ExcalidrawInitialDataState['files'],
      scrollToContent: true,
    }
    // 只在挂载时读一次；父级用 key={boardId} 保证换画布时重挂。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId])

  const handleChange = useCallback(
    (elements: readonly OrderedExcalidrawElement[], appState: AppState, files: BinaryFiles) => {
      try {
        const text = serializeAsJSON(elements, appState, files, 'local')
        onQueue(text, elements.filter((element) => !element.isDeleted).length)
      } catch (error) {
        onError(error)
      }
    },
    [onQueue, onError],
  )

  return (
    <div className="draw-canvas">
      <Excalidraw
        initialData={initialData}
        onChange={handleChange}
        langCode="zh-CN"
        autoFocus
        // 快捷键只在本模块内生效，不抢占宿主的全局按键。
        handleKeyboardGlobally={false}
        UIOptions={{
          canvasActions: {
            // 画布数据归本模块，不走浏览器文件加载/保存通道。
            loadScene: false,
            saveToActiveFile: false,
            export: { saveFileToDisk: true },
            toggleTheme: false,
            clearCanvas: true,
            changeViewBackgroundColor: true,
            saveAsImage: true,
          },
          tools: { image: true },
        }}
      />
    </div>
  )
}
