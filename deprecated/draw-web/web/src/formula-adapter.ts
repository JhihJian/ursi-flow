import {
  CaptureUpdateAction,
  convertToExcalidrawElements,
  newElementWith,
} from '@excalidraw/excalidraw'
import type {
  ExcalidrawElement,
  ExcalidrawImageElement,
  FileId,
} from '@excalidraw/excalidraw/element/types'
import type {
  AppState,
  BinaryFileData,
  DataURL,
  ExcalidrawImperativeAPI,
} from '@excalidraw/excalidraw/types'

export interface FormulaSvgPayload {
  latex: string
  dataUrl: string
  width: number
  height: number
  mimeType: 'image/svg+xml'
}

export type FormulaImageElement = ExcalidrawImageElement & {
  customData: { latex: string; [key: string]: unknown }
}

export function isFormulaElement(
  element: ExcalidrawElement | null | undefined,
): element is FormulaImageElement {
  return Boolean(
    element &&
      !element.isDeleted &&
      element.type === 'image' &&
      typeof element.customData?.latex === 'string',
  )
}

export function getFormulaLatex(element: ExcalidrawElement | null | undefined): string | null {
  return isFormulaElement(element) ? element.customData.latex : null
}

export function isPointInRotatedElementBox(
  sceneX: number,
  sceneY: number,
  element: Pick<ExcalidrawElement, 'x' | 'y' | 'width' | 'height' | 'angle'>,
  padding = 0,
): boolean {
  const safePadding = Number.isFinite(padding) && padding > 0 ? padding : 0
  const minX = Math.min(element.x, element.x + element.width) - safePadding
  const maxX = Math.max(element.x, element.x + element.width) + safePadding
  const minY = Math.min(element.y, element.y + element.height) - safePadding
  const maxY = Math.max(element.y, element.y + element.height) + safePadding

  if (!element.angle) {
    return sceneX >= minX && sceneX <= maxX && sceneY >= minY && sceneY <= maxY
  }

  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const dx = sceneX - cx
  const dy = sceneY - cy
  const cos = Math.cos(-element.angle)
  const sin = Math.sin(-element.angle)
  const localX = cx + dx * cos - dy * sin
  const localY = cy + dx * sin + dy * cos

  return localX >= minX && localX <= maxX && localY >= minY && localY <= maxY
}

function shouldSkipForHitTest(element: ExcalidrawElement): boolean {
  if (element.isDeleted || element.locked) {
    return true
  }
  if (
    element.type === 'frame' ||
    element.type === 'magicframe' ||
    element.type === 'selection' ||
    element.type === 'line' ||
    element.type === 'arrow' ||
    element.type === 'freedraw'
  ) {
    return true
  }
  if (
    (element.type === 'rectangle' ||
      element.type === 'diamond' ||
      element.type === 'ellipse') &&
    element.backgroundColor === 'transparent'
  ) {
    return true
  }
  return false
}

export function hitTestFormulaElement(
  sceneX: number,
  sceneY: number,
  elements: readonly ExcalidrawElement[],
): FormulaImageElement | null {
  for (let i = elements.length - 1; i >= 0; i -= 1) {
    const element = elements[i]
    if (!element || shouldSkipForHitTest(element)) {
      continue
    }
    if (!isPointInRotatedElementBox(sceneX, sceneY, element)) {
      continue
    }
    return isFormulaElement(element) ? element : null
  }
  return null
}

export function computeViewportCenterPosition(
  appState: Pick<AppState, 'scrollX' | 'scrollY' | 'width' | 'height' | 'zoom'>,
  width: number,
  height: number,
): { x: number; y: number } {
  const zoomValue = appState.zoom.value > 0 ? appState.zoom.value : 1
  const centerX = appState.width / (2 * zoomValue) - appState.scrollX
  const centerY = appState.height / (2 * zoomValue) - appState.scrollY
  return {
    x: centerX - width / 2,
    y: centerY - height / 2,
  }
}

function generateFileId(): FileId {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID() as FileId
  }
  return `formula_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}` as FileId
}

export function createFormulaFileData(
  payload: FormulaSvgPayload,
  id: FileId = generateFileId(),
): BinaryFileData {
  const now = Date.now()
  return {
    id,
    mimeType: payload.mimeType,
    dataURL: payload.dataUrl as DataURL,
    created: now,
    lastRetrieved: now,
  }
}

export function insertFormulaElement(
  api: Pick<
    ExcalidrawImperativeAPI,
    'addFiles' | 'updateScene' | 'getSceneElementsIncludingDeleted' | 'getAppState'
  >,
  payload: FormulaSvgPayload,
): FormulaImageElement | null {
  const fileData = createFormulaFileData(payload)
  api.addFiles([fileData])

  const { x, y } = computeViewportCenterPosition(api.getAppState(), payload.width, payload.height)
  const [created] = convertToExcalidrawElements([
    {
      type: 'image',
      x,
      y,
      width: payload.width,
      height: payload.height,
      fileId: fileData.id,
      status: 'saved',
      customData: { latex: payload.latex },
    },
  ])

  if (!created || !isFormulaElement(created)) {
    return null
  }

  const existing = api.getSceneElementsIncludingDeleted()
  api.updateScene({
    elements: [...existing, created],
    appState: {
      selectedElementIds: { [created.id]: true },
    },
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  })

  return created
}

export function updateFormulaElement(
  api: Pick<
    ExcalidrawImperativeAPI,
    'addFiles' | 'updateScene' | 'getSceneElementsIncludingDeleted'
  >,
  elementId: string,
  payload: FormulaSvgPayload,
): boolean {
  const elements = api.getSceneElementsIncludingDeleted()
  const targetIndex = elements.findIndex((element) => element.id === elementId)
  if (targetIndex < 0) {
    return false
  }
  const target = elements[targetIndex]
  if (!target || target.isDeleted || target.type !== 'image') {
    return false
  }

  const newFileData = createFormulaFileData(payload)
  api.addFiles([newFileData])

  const updated = newElementWith(target, {
    fileId: newFileData.id,
    status: 'saved',
    width: payload.width,
    height: payload.height,
    crop: null,
    customData: {
      ...(target.customData ?? {}),
      latex: payload.latex,
    },
  })

  const nextElements = elements.slice()
  nextElements[targetIndex] = updated
  api.updateScene({
    elements: nextElements,
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  })

  return true
}
