// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(async () => {
  if (typeof HTMLCanvasElement !== 'undefined') {
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      filter: '',
      font: '16px sans-serif',
      fillStyle: '#000',
      strokeStyle: '#000',
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      drawImage: vi.fn(),
      measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
      fillText: vi.fn(),
      setLineDash: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext
  }
  const { existsSync, readFileSync } = await import('node:fs')
  const { createRequire, registerHooks } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const req = createRequire(process.cwd() + '/package.json')
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@excalidraw/laser-pointer') {
        return {
          url: pathToFileURL(req.resolve('@excalidraw/laser-pointer/dist/esm.js')).href,
          shortCircuit: true,
        }
      }
      if (specifier.startsWith('roughjs/bin/') && !specifier.endsWith('.js')) {
        return {
          url: pathToFileURL(req.resolve(`${specifier}.js`)).href,
          shortCircuit: true,
        }
      }
      if (
        context.parentURL?.includes('/node_modules/roughjs/bin/') &&
        specifier.startsWith('.') &&
        !specifier.endsWith('.js')
      ) {
        const candidate = new URL(`${specifier}.js`, context.parentURL)
        if (existsSync(candidate)) {
          return { url: candidate.href, shortCircuit: true }
        }
        const indexCandidate = new URL(`${specifier}/index.js`, context.parentURL)
        if (existsSync(indexCandidate)) {
          return { url: indexCandidate.href, shortCircuit: true }
        }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url.endsWith('/@excalidraw/laser-pointer/dist/esm.js')) {
        return {
          format: 'module',
          source: readFileSync(new URL(url), 'utf8'),
          shortCircuit: true,
        }
      }
      if (url.endsWith('.json') && context.importAttributes?.type !== 'json') {
        const jsonText = readFileSync(new URL(url), 'utf8')
        return {
          format: 'module',
          source: `export default ${jsonText};`,
          shortCircuit: true,
        }
      }
      return nextLoad(url, context)
    },
  })
})

import {
  CaptureUpdateAction,
  convertToExcalidrawElements,
  exportToSvg,
  newElementWith,
  restore,
  serializeAsJSON,
} from '@excalidraw/excalidraw'
import type {
  ExcalidrawElement,
  FileId,
  OrderedExcalidrawElement,
} from '@excalidraw/excalidraw/element/types'
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from '@excalidraw/excalidraw/types'
import {
  computeViewportCenterPosition,
  createFormulaFileData,
  getFormulaLatex,
  hitTestFormulaElement,
  insertFormulaElement,
  isFormulaElement,
  isPointInRotatedElementBox,
  updateFormulaElement,
  type FormulaSvgPayload,
} from './formula-adapter.ts'
import { compileLatexToSvg } from './latex-svg.ts'

function makePayload(overrides: Partial<FormulaSvgPayload> = {}): FormulaSvgPayload {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40" viewBox="0 0 100 40" color="#1e1e1e"><path d="M0 0h100v40H0z"/></svg>'
  return {
    latex: 'E = mc^2',
    dataUrl: `data:image/svg+xml;base64,${btoa(svg)}`,
    width: 100,
    height: 40,
    mimeType: 'image/svg+xml',
    ...overrides,
  }
}

function makeFakeApi(initialElements: ExcalidrawElement[] = []) {
  let elements = initialElements
  const files: BinaryFiles = {}
  const appState = {
    scrollX: 100,
    scrollY: 50,
    width: 800,
    height: 600,
    zoom: { value: 2 as AppState['zoom']['value'] },
    selectedElementIds: {} as AppState['selectedElementIds'],
  }

  const addFiles = vi.fn((data: BinaryFileData[]) => {
    for (const item of data) {
      files[item.id] = item
    }
  })

  const updateScene = vi.fn(
    (sceneData: {
      elements?: readonly ExcalidrawElement[] | null
      appState?: Partial<AppState> | null
    }) => {
      if (sceneData.elements) {
        elements = [...sceneData.elements]
      }
      if (sceneData.appState?.selectedElementIds) {
        appState.selectedElementIds = sceneData.appState.selectedElementIds
      }
    },
  )

  return {
    api: {
      addFiles,
      updateScene: updateScene as unknown as ExcalidrawImperativeAPI['updateScene'],
      getSceneElementsIncludingDeleted: () => elements as unknown as readonly OrderedExcalidrawElement[],
      getAppState: () => appState as unknown as AppState,
    },
    getElements: () => elements,
    getFiles: () => files,
    getAppState: () => appState,
    addFiles,
    updateScene,
  }
}

describe('formula-adapter 元素识别与几何命中', () => {
  it('isFormulaElement 与 getFormulaLatex 严格校验 image + customData.latex + !isDeleted', () => {
    const [img, rawDeletedImg, rect] = convertToExcalidrawElements([
      {
        type: 'image',
        x: 0,
        y: 0,
        width: 100,
        height: 40,
        fileId: 'f1' as FileId,
        status: 'saved',
        customData: { latex: 'x^2' },
      },
      {
        type: 'image',
        x: 0,
        y: 0,
        width: 100,
        height: 40,
        fileId: 'f2' as FileId,
        status: 'saved',
        customData: { latex: 'y^2' },
      },
      {
        type: 'rectangle',
        x: 0,
        y: 0,
        width: 100,
        height: 40,
        customData: { latex: 'z^2' },
      },
    ])
    const deletedImg = newElementWith(rawDeletedImg!, { isDeleted: true })

    expect(isFormulaElement(img)).toBe(true)
    expect(getFormulaLatex(img)).toBe('x^2')
    expect(isFormulaElement(deletedImg)).toBe(false)
    expect(getFormulaLatex(deletedImg)).toBeNull()
    expect(isFormulaElement(rect)).toBe(false)
    expect(getFormulaLatex(rect)).toBeNull()
    expect(isFormulaElement(null)).toBe(false)
  })

  it('hitTestFormulaElement 支持未旋转、旋转、frame、透明框、线条、锁定与遮挡检测', () => {
    const [
      formulaBase,
      formulaTop,
      transparentRect,
      solidRect,
      frameEl,
      lockedRect,
      lineEl,
      rawDeletedRect,
    ] = convertToExcalidrawElements(
      [
        {
          type: 'image',
          id: 'formula-base',
          x: 100,
          y: 100,
          width: 100,
          height: 40,
          fileId: 'f1' as FileId,
          status: 'saved',
          customData: { latex: 'a + b' },
        },
        {
          type: 'image',
          id: 'formula-rotated',
          x: 300,
          y: 100,
          width: 120,
          height: 40,
          angle: (Math.PI / 4) as ExcalidrawElement['angle'],
          fileId: 'f2' as FileId,
          status: 'saved',
          customData: { latex: '\\sqrt{2}' },
        },
        {
          type: 'rectangle',
          id: 'hollow-rect',
          x: 90,
          y: 90,
          width: 140,
          height: 80,
          backgroundColor: 'transparent',
        },
        {
          type: 'rectangle',
          id: 'solid-rect',
          x: 150,
          y: 100,
          width: 80,
          height: 80,
          backgroundColor: '#ffec99',
        },
        {
          type: 'frame',
          id: 'frame-1',
          x: 0,
          y: 0,
          width: 600,
          height: 400,
          children: ['formula-base'],
        },
        {
          type: 'rectangle',
          id: 'locked-rect',
          x: 100,
          y: 100,
          width: 40,
          height: 40,
          backgroundColor: '#ffffff',
          locked: true,
        },
        {
          type: 'line',
          id: 'line-1',
          x: 100,
          y: 100,
          width: 100,
          height: 40,
        },
        {
          type: 'rectangle',
          id: 'deleted-rect',
          x: 100,
          y: 100,
          width: 50,
          height: 50,
          backgroundColor: '#ffffff',
        },
      ],
      { regenerateIds: false },
    )
    const deletedRect = newElementWith(rawDeletedRect!, { isDeleted: true })

    const scene: ExcalidrawElement[] = [
      formulaBase!,
      formulaTop!,
      transparentRect!,
      lineEl!,
      lockedRect!,
      deletedRect!,
      frameEl!,
    ]

    // 位于 frame、空心透明框、线条、锁定与已删除元素之下仍可命中
    expect(hitTestFormulaElement(120, 120, scene)?.id).toBe('formula-base')
    expect(hitTestFormulaElement(50, 50, scene)).toBeNull()

    // 上层叠加实心填充矩形时遮挡公式
    const occludedScene = [...scene, solidRect!]
    expect(hitTestFormulaElement(170, 120, occludedScene)).toBeNull()
    expect(hitTestFormulaElement(120, 120, occludedScene)?.id).toBe('formula-base')

    // 旋转 45 度元素：中心 (360, 120)，未旋转右上角 (418, 102) 已离开旋转后包围盒，而旋转后沿 45 度轴点 (395, 155) 命中
    expect(hitTestFormulaElement(360, 120, scene)?.id).toBe('formula-rotated')
    expect(hitTestFormulaElement(418, 102, scene)).toBeNull()
    expect(hitTestFormulaElement(395, 155, scene)?.id).toBe('formula-rotated')
    expect(isPointInRotatedElementBox(395, 155, formulaTop!)).toBe(true)
  })
})

describe('formula-adapter 插入、原地更新、序列化与 SVG 导出', () => {
  it('computeViewportCenterPosition 与 insertFormulaElement 正确计算居中并注册文件', () => {
    const { api, getElements, getFiles, getAppState, addFiles, updateScene } = makeFakeApi()
    const payload = makePayload({ latex: 'a^2 + b^2 = c^2', width: 120, height: 40 })

    const pos = computeViewportCenterPosition(api.getAppState(), 120, 40)
    // width=800, zoom=2 => viewportCenterX = 800/(2*2) - 100 = 100; x = 100 - 60 = 40
    // height=600, zoom=2 => viewportCenterY = 600/(2*2) - 50 = 100; y = 100 - 20 = 80
    expect(pos).toEqual({ x: 40, y: 80 })

    const created = insertFormulaElement(api, payload)
    expect(created).not.toBeNull()
    expect(created!.type).toBe('image')
    expect(created!.status).toBe('saved')
    expect(created!.x).toBe(40)
    expect(created!.y).toBe(80)
    expect(created!.width).toBe(120)
    expect(created!.height).toBe(40)
    expect(created!.customData).toEqual({ latex: 'a^2 + b^2 = c^2' })

    expect(addFiles).toHaveBeenCalledTimes(1)
    expect(getFiles()[created!.fileId!]?.dataURL).toBe(payload.dataUrl)
    expect(getElements()).toHaveLength(1)
    expect(getAppState().selectedElementIds).toEqual({ [created!.id]: true })
    expect(updateScene).toHaveBeenCalledWith(
      expect.objectContaining({
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      }),
    )
  })

  it('updateFormulaElement 保留原位置与身份属性，更新 fileId/宽高/latex 并递增 version', () => {
    const oldFileId = 'old-file-id' as FileId
    const [initial] = convertToExcalidrawElements(
      [
        {
          type: 'image',
          id: 'formula-1',
          x: 220,
          y: 180,
          width: 80,
          height: 30,
          angle: 0.35 as ExcalidrawElement['angle'],
          groupIds: ['grp-1'],
          fileId: oldFileId,
          status: 'saved',
          customData: { latex: 'x', extraFlag: true },
        },
      ],
      { regenerateIds: false },
    )
    const { api, getElements, getFiles, addFiles, updateScene } = makeFakeApi([initial!])
    addFiles([createFormulaFileData(makePayload({ latex: 'x' }), oldFileId)])
    addFiles.mockClear()
    updateScene.mockClear()

    const nextPayload = makePayload({ latex: '\\frac{1}{2}', width: 140, height: 64 })
    const ok = updateFormulaElement(api, 'formula-1', nextPayload)
    expect(ok).toBe(true)

    const updated = getElements()[0]!
    expect(updated.id).toBe('formula-1')
    expect(updated.x).toBe(220)
    expect(updated.y).toBe(180)
    expect(updated.angle).toBe(0.35)
    expect(updated.groupIds).toEqual(['grp-1'])
    expect(updated.version).toBe(initial!.version + 1)
    if (updated.type === 'image') {
      expect(updated.fileId).not.toBe(oldFileId)
      expect(updated.crop).toBeNull()
      expect(updated.width).toBe(140)
      expect(updated.height).toBe(64)
      expect(updated.customData).toEqual({ latex: '\\frac{1}{2}', extraFlag: true })
      expect(getFiles()[updated.fileId!]?.dataURL).toBe(nextPayload.dataUrl)
    }

    expect(updateScene).toHaveBeenCalledWith(
      expect.objectContaining({
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      }),
    )
  })

  it('updateFormulaElement 在目标缺失或已删除时返回 false 且不写入文件', () => {
    const [rawDeleted] = convertToExcalidrawElements(
      [
        {
          type: 'image',
          id: 'deleted-formula',
          x: 0,
          y: 0,
          width: 50,
          height: 20,
          fileId: 'f1' as FileId,
          status: 'saved',
          customData: { latex: 'a' },
        },
      ],
      { regenerateIds: false },
    )
    const deleted = newElementWith(rawDeleted!, { isDeleted: true })
    const { api, addFiles, updateScene } = makeFakeApi([deleted])

    expect(updateFormulaElement(api, 'missing-id', makePayload())).toBe(false)
    expect(updateFormulaElement(api, 'deleted-formula', makePayload())).toBe(false)
    expect(addFiles).not.toHaveBeenCalled()
    expect(updateScene).not.toHaveBeenCalled()
  })

  it('真实编译公式经 serializeAsJSON + restore 往返与 Excalidraw exportToSvg 完全兼容', async () => {
    const compiled = await compileLatexToSvg('\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}')
    const { api, getElements, getFiles, getAppState } = makeFakeApi()
    const created = insertFormulaElement(api, compiled)
    expect(created).not.toBeNull()

    // 序列化与 restore 往返持久化验证
    const json = serializeAsJSON(
      getElements() as unknown as Parameters<typeof serializeAsJSON>[0],
      getAppState() as unknown as AppState,
      getFiles(),
      'local',
    )
    const parsed = JSON.parse(json) as {
      elements: ExcalidrawElement[]
      appState: Partial<AppState>
      files: BinaryFiles
    }
    const restored = restore(
      {
        elements: parsed.elements,
        appState: parsed.appState,
        files: parsed.files,
      },
      null,
      null,
    )

    expect(restored.elements).toHaveLength(1)
    const restoredEl = restored.elements[0]!
    expect(isFormulaElement(restoredEl)).toBe(true)
    expect(getFormulaLatex(restoredEl)).toBe('\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}')
    if (restoredEl.type === 'image') {
      expect(restored.files[restoredEl.fileId!]?.dataURL).toBe(compiled.dataUrl)
    }

    // 原地更新后再次 serializeAsJSON，验证旧 fileId 被自动过滤
    const recompiled = await compileLatexToSvg('E = mc^2')
    const oldFileId = created!.fileId!
    expect(updateFormulaElement(api, created!.id, recompiled)).toBe(true)
    const jsonAfterUpdate = serializeAsJSON(
      getElements() as unknown as Parameters<typeof serializeAsJSON>[0],
      getAppState() as unknown as AppState,
      getFiles(),
      'local',
    )
    const parsedAfterUpdate = JSON.parse(jsonAfterUpdate) as { files: BinaryFiles }
    expect(parsedAfterUpdate.files[oldFileId]).toBeUndefined()
    const currentFileId = (getElements()[0] as { fileId: string }).fileId
    expect(parsedAfterUpdate.files[currentFileId]?.dataURL).toBe(recompiled.dataUrl)

    // Excalidraw exportToSvg 导出验证
    const exportedSvg = await exportToSvg({
      elements: getElements(),
      appState: { exportBackground: true },
      files: getFiles(),
      skipInliningFonts: true,
    })

    const imageNodes = Array.from(exportedSvg.querySelectorAll('image')) as Element[]
    expect(imageNodes.length).toBeGreaterThanOrEqual(1)
    const matchedImage = imageNodes.find(
      (node) =>
        node.getAttribute('href') === recompiled.dataUrl ||
        node.getAttribute('xlink:href') === recompiled.dataUrl,
    )
    expect(matchedImage).toBeTruthy()
    expect(matchedImage!.getAttribute('href')).toMatch(/^data:image\/svg\+xml;base64,/)
  })
})
