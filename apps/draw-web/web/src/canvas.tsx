import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Excalidraw, serializeAsJSON, viewportCoordsToSceneCoords } from '@excalidraw/excalidraw'
import type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
  UIAppState,
} from '@excalidraw/excalidraw/types'
import type { OrderedExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import '@excalidraw/excalidraw/index.css'
import {
  hitTestFormulaElement,
  insertFormulaElement,
  isFormulaElement,
  isPointInRotatedElementBox,
  updateFormulaElement,
  type FormulaImageElement,
} from './formula-adapter.ts'
import { FormulaDialog } from './formula-dialog.tsx'
import { compileLatexToSvg, type CompiledFormulaSvg } from './latex-svg.ts'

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

type FormulaEditorState =
  | { mode: 'create'; initialLatex: '' }
  | { mode: 'edit'; elementId: string; initialLatex: string }
  | null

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
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null)
  const [formulaState, setFormulaState] = useState<FormulaEditorState>(null)
  const mountedRef = useRef(true)
  const requestTokenRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestTokenRef.current += 1
    }
  }, [])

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

  const openCreateFormulaDialog = useCallback(() => {
    requestTokenRef.current += 1
    setFormulaState({ mode: 'create', initialLatex: '' })
  }, [])

  const closeFormulaDialog = useCallback(() => {
    requestTokenRef.current += 1
    setFormulaState(null)
  }, [])

  const renderTopRightUI = useCallback(
    (_isMobile: boolean, appState: UIAppState) => {
      if (appState.viewModeEnabled) {
        return null
      }
      return (
        <button
          type="button"
          className="draw-formula-btn"
          onClick={openCreateFormulaDialog}
        >
          插入公式
        </button>
      )
    },
    [openCreateFormulaDialog],
  )

  const handleCanvasDoubleClickCapture = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!api) {
        return
      }
      if (!(event.target instanceof HTMLElement) || !event.target.classList.contains('excalidraw__canvas')) {
        return
      }
      const appState = api.getAppState()
      if (appState.viewModeEnabled || appState.activeTool.type !== 'selection') {
        return
      }

      const { x: sceneX, y: sceneY } = viewportCoordsToSceneCoords(
        { clientX: event.clientX, clientY: event.clientY },
        appState,
      )
      const sceneElements = api.getSceneElements()
      const selectedIds = Object.entries(appState.selectedElementIds)
        .filter(([, selected]) => Boolean(selected))
        .map(([id]) => id)

      let hit: FormulaImageElement | null = null
      if (selectedIds.length === 1) {
        const selectedElement = sceneElements.find((element) => element.id === selectedIds[0])
        const zoomValue = appState.zoom?.value > 0 ? appState.zoom.value : 1
        const selectionTolerance = 10 / zoomValue
        if (
          isFormulaElement(selectedElement) &&
          isPointInRotatedElementBox(sceneX, sceneY, selectedElement, selectionTolerance)
        ) {
          hit = selectedElement
        }
      }
      if (!hit) {
        hit = hitTestFormulaElement(sceneX, sceneY, sceneElements)
      }
      if (!hit) {
        return
      }

      event.preventDefault()
      event.stopPropagation()
      requestTokenRef.current += 1
      setFormulaState({
        mode: 'edit',
        elementId: hit.id,
        initialLatex: hit.customData.latex,
      })
    },
    [api],
  )

  const handleFormulaSubmit = useCallback(
    async (latex: string) => {
      if (!api || !formulaState) {
        return
      }
      const current = formulaState
      const token = ++requestTokenRef.current

      let compiled: CompiledFormulaSvg
      try {
        compiled = await compileLatexToSvg(latex)
      } catch (error) {
        if (!mountedRef.current || requestTokenRef.current !== token) {
          return
        }
        throw error
      }

      if (!mountedRef.current || requestTokenRef.current !== token) {
        return
      }

      if (current.mode === 'create') {
        const created = insertFormulaElement(api, compiled)
        if (!created) {
          throw new Error('插入公式元素失败')
        }
        setFormulaState(null)
        return
      }

      const updated = updateFormulaElement(api, current.elementId, compiled)
      if (!updated) {
        onError(new Error('原公式元素已被删除，无法更新'))
        setFormulaState(null)
        return
      }
      setFormulaState(null)
    },
    [api, formulaState, onError],
  )

  return (
    <div className="draw-canvas" onDoubleClickCapture={handleCanvasDoubleClickCapture}>
      <Excalidraw
        excalidrawAPI={setApi}
        initialData={initialData}
        onChange={handleChange}
        renderTopRightUI={renderTopRightUI}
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
      <FormulaDialog
        open={formulaState !== null}
        mode={formulaState?.mode ?? 'create'}
        initialLatex={formulaState?.initialLatex ?? ''}
        onSubmit={handleFormulaSubmit}
        onClose={closeFormulaDialog}
      />
    </div>
  )
}
