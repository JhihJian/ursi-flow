// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

const doubleClickHarness = vi.hoisted(() => ({
  bubbleDoubleClickSpy: vi.fn(),
  appStateOverrides: {} as Record<string, unknown>,
}))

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

vi.mock('@excalidraw/excalidraw', async () => {
  const actual = await vi.importActual<typeof import('@excalidraw/excalidraw')>(
    '@excalidraw/excalidraw',
  )
  const React = await import('react')

  function MockExcalidraw({
    excalidrawAPI,
    initialData,
  }: {
    excalidrawAPI?: (api: ExcalidrawImperativeAPI) => void
    initialData?: { elements?: readonly ExcalidrawElement[]; files?: BinaryFiles } | null
  }) {
    const elementsRef = React.useRef<readonly ExcalidrawElement[]>(initialData?.elements ?? [])
    const filesRef = React.useRef<BinaryFiles>(initialData?.files ?? {})
    React.useEffect(() => {
      const baseAppState = {
        viewModeEnabled: false,
        activeTool: { type: 'selection', customType: null, lastActiveTool: null, locked: false },
        scrollX: 0,
        scrollY: 0,
        offsetLeft: 0,
        offsetTop: 0,
        width: 800,
        height: 600,
        zoom: { value: 1 as AppState['zoom']['value'] },
        selectedElementIds: {},
        ...doubleClickHarness.appStateOverrides,
      } as unknown as AppState

      excalidrawAPI?.({
        addFiles: (items: BinaryFileData[]) => {
          for (const item of items) filesRef.current[item.id] = item
        },
        updateScene: vi.fn(),
        getSceneElements: () => elementsRef.current.filter((el) => !el.isDeleted) as never,
        getSceneElementsIncludingDeleted: () => elementsRef.current as never,
        getAppState: () => baseAppState,
        getFiles: () => filesRef.current,
      } as unknown as ExcalidrawImperativeAPI)
    }, [excalidrawAPI])

    return (
      <div className="excalidraw" onDoubleClick={doubleClickHarness.bubbleDoubleClickSpy}>
        <canvas className="excalidraw__canvas" width={800} height={600} />
      </div>
    )
  }

  return {
    ...actual,
    Excalidraw: MockExcalidraw,
  }
})

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { convertToExcalidrawElements, exportToSvg, newElementWith } from '@excalidraw/excalidraw'
import type { ExcalidrawElement, FileId } from '@excalidraw/excalidraw/element/types'
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from '@excalidraw/excalidraw/types'
import ExcalidrawCanvas from './canvas.tsx'
import {
  hitTestFormulaElement,
  insertFormulaElement,
  updateFormulaElement,
} from './formula-adapter.ts'
import { compileLatexToSvg, LatexCompileError } from './latex-svg.ts'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  doubleClickHarness.bubbleDoubleClickSpy.mockClear()
  doubleClickHarness.appStateOverrides = {}
})

describe('Gate 2 实证回归检查', () => {
  it('复杂公式（cases、中文、xrightarrow、mathbb）可编译并通过 Excalidraw exportToSvg 导出', async () => {
    const complexFormulas = [
      '\\begin{cases} x^2, & x \\ge 0 \\\\ -x, & x < 0 \\end{cases}',
      '\\text{中文} + x^2',
      'A \\xrightarrow{a} B',
      '\\mathbb{R}^n',
    ]

    let elements: ExcalidrawElement[] = []
    const files: BinaryFiles = {}
    const api = {
      addFiles: (items) => {
        for (const f of items) files[f.id] = f
      },
      updateScene: ({ elements: next }) => {
        if (next) elements = [...next]
      },
      getSceneElementsIncludingDeleted: () => elements as never,
      getAppState: () =>
        ({
          scrollX: 0,
          scrollY: 0,
          width: 1000,
          height: 800,
          zoom: { value: 1 },
        }) as unknown as AppState,
    } as Pick<
      ExcalidrawImperativeAPI,
      'addFiles' | 'updateScene' | 'getSceneElementsIncludingDeleted' | 'getAppState'
    >

    for (const latex of complexFormulas) {
      const compiled = await compileLatexToSvg(latex)
      const created = insertFormulaElement(api, compiled)
      expect(created).not.toBeNull()
    }

    const exportedSvg = await exportToSvg({
      elements,
      appState: { exportBackground: true },
      files,
      skipInliningFonts: true,
    })

    const imageNodes = Array.from(exportedSvg.querySelectorAll('image')) as Element[]
    expect(imageNodes).toHaveLength(complexFormulas.length)
    for (const node of imageNodes) {
      const href = node.getAttribute('href') ?? ''
      expect(href).toMatch(/^data:image\/svg\+xml;base64,/)
    }
  })

  it('hitTestFormulaElement 兼容镜像翻转 (scale: [-1, 1])、透明椭圆、箭头、自由绘制与 frame 内部公式', () => {
    const [flippedFormula, arrowEl, hollowEllipse, frameEl] =
      convertToExcalidrawElements(
        [
          {
            type: 'image',
            id: 'flipped-formula',
            x: 100,
            y: 100,
            width: 120,
            height: 40,
            scale: [-1, 1],
            fileId: 'f1' as FileId,
            status: 'saved',
            customData: { latex: 'x^2' },
          },
          {
            type: 'arrow',
            id: 'arrow-over',
            x: 100,
            y: 100,
            width: 120,
            height: 40,
          },
          {
            type: 'ellipse',
            id: 'hollow-ellipse',
            x: 90,
            y: 90,
            width: 140,
            height: 60,
            backgroundColor: 'transparent',
          },
          {
            type: 'frame',
            id: 'frame-wrap',
            x: 50,
            y: 50,
            width: 240,
            height: 160,
            children: ['flipped-formula'],
          },
        ],
        { regenerateIds: false },
      )

    const freedrawEl = newElementWith(flippedFormula!, {
      type: 'freedraw',
      id: 'freedraw-over',
    } as never) as ExcalidrawElement

    const scene = [flippedFormula!, frameEl!, hollowEllipse!, arrowEl!, freedrawEl]
    expect(hitTestFormulaElement(150, 120, scene)?.id).toBe('flipped-formula')

    // updateFormulaElement 保留 scale: [-1, 1]
    let updatedElements: readonly ExcalidrawElement[] = [flippedFormula!]
    const ok = updateFormulaElement(
      {
        addFiles: vi.fn(),
        updateScene: ({ elements }) => {
          if (elements) updatedElements = [...elements]
        },
        getSceneElementsIncludingDeleted: () => updatedElements as never,
      },
      'flipped-formula',
      {
        latex: 'y^2',
        dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
        width: 140,
        height: 44,
        mimeType: 'image/svg+xml',
      },
    )
    expect(ok).toBe(true)
    expect((updatedElements[0] as { scale?: [number, number] }).scale).toEqual([-1, 1])

    const locked = newElementWith(flippedFormula!, { locked: true })
    expect(hitTestFormulaElement(150, 120, [locked])).toBeNull()
  })

  it('回归 Bug 1：compileLatexToSvg 应保留 MathJax TexError 的具体语法错误原因而非退化为通用文案', async () => {
    await expect(compileLatexToSvg('\\invalidcmd')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof LatexCompileError &&
        err.code === 'SYNTAX_ERROR' &&
        err.message.includes('Undefined control sequence'),
    )
    await expect(compileLatexToSvg('{unclosed')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof LatexCompileError &&
        err.code === 'SYNTAX_ERROR' &&
        err.message.includes('Extra open brace or missing close brace'),
    )
    await expect(compileLatexToSvg('\\left(')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof LatexCompileError &&
        err.code === 'SYNTAX_ERROR' &&
        err.message.includes('\\left'),
    )
  })

  it('回归 Bug 2：compileLatexToSvg 不得放行协议相对外链、javascript: 或 data: 超链接', async () => {
    for (const dangerous of [
      '\\href{//evil.com/x}{x}',
      '\\href{javascript:alert(1)}{x}',
      '\\href{data:text/html,<script>alert(1)</script>}{x}',
      '\\style{background:url(//evil.com/bg.png)}{x}',
    ]) {
      await expect(compileLatexToSvg(dangerous)).rejects.toSatisfy(
        (err: unknown) => err instanceof LatexCompileError && err.code === 'INVALID_SVG_OUTPUT',
      )
    }
  })

  it('回归 Bug 3：单选公式元素后双击其 10px 选中边界容差内（如左侧 4px）应拦截 Excalidraw 图片裁剪并编辑公式', () => {
    const [formulaEl] = convertToExcalidrawElements(
      [
        {
          type: 'image',
          id: 'selected-formula-1',
          x: 100,
          y: 100,
          width: 120,
          height: 40,
          fileId: 'f1' as FileId,
          status: 'saved',
          customData: { latex: 'E = mc^2' },
        },
      ],
      { regenerateIds: false },
    )

    doubleClickHarness.appStateOverrides = {
      selectedElementIds: { 'selected-formula-1': true },
    }

    const { container } = render(
      <ExcalidrawCanvas
        boardId="b-crop-leak"
        scene={JSON.stringify({ elements: [formulaEl], files: {} })}
        onQueue={vi.fn()}
        onError={vi.fn()}
      />,
    )

    const canvasEl = container.querySelector('.excalidraw__canvas')!
    // (96, 120) 位于 x=100 左侧 4px，在 Excalidraw hitElement 10px 命中阈值与选中框内
    fireEvent.doubleClick(canvasEl, { clientX: 96, clientY: 120 })

    expect(doubleClickHarness.bubbleDoubleClickSpy).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: '编辑 LaTeX 公式' })).toBeTruthy()
  })

  it('Bug 3 扩展探针：zoom != 1、offsetLeft/offsetTop 非零且旋转 45 度时单选公式 10px 视口容差双击仍正确拦截', () => {
    const [formulaEl] = convertToExcalidrawElements(
      [
        {
          type: 'image',
          id: 'zoom-rot-formula',
          x: 100,
          y: 100,
          width: 120,
          height: 40,
          angle: (Math.PI / 4) as ExcalidrawElement['angle'],
          fileId: 'f1' as FileId,
          status: 'saved',
          customData: { latex: 'x^2 + y^2' },
        },
      ],
      { regenerateIds: false },
    )

    doubleClickHarness.appStateOverrides = {
      zoom: { value: 2 },
      scrollX: 50,
      scrollY: -20,
      offsetLeft: 40,
      offsetTop: 60,
      selectedElementIds: { 'zoom-rot-formula': true },
    }

    const { container } = render(
      <ExcalidrawCanvas
        boardId="b-zoom-rot"
        scene={JSON.stringify({ elements: [formulaEl], files: {} })}
        onQueue={vi.fn()}
        onError={vi.fn()}
      />,
    )

    const canvasEl = container.querySelector('.excalidraw__canvas')!
    // 元素中心 (160, 120)，半宽 60，沿旋转后 +X 轴 64px（超出包围盒 4 scene px = 8 viewport px < 10px 容差）
    const sceneX = 160 + 64 * Math.cos(Math.PI / 4)
    const sceneY = 120 + 64 * Math.sin(Math.PI / 4)
    const clientX = (sceneX + 50) * 2 + 40
    const clientY = (sceneY - 20) * 2 + 60

    fireEvent.doubleClick(canvasEl, { clientX, clientY })
    expect(doubleClickHarness.bubbleDoubleClickSpy).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: '编辑 LaTeX 公式' })).toBeTruthy()
  })

  it('扩展探针：大型矩阵与含中文/XML特殊字符公式可无损通过 DOMParser、Base64 UTF-8 往返及 exportToSvg', async () => {
    const formulas = [
      '\\text{中文公式 <a \\& b> "引号"}',
      '\\begin{bmatrix} 1 & 2 & 3 & 4 \\\\ 5 & 6 & 7 & 8 \\\\ 9 & 10 & 11 & 12 \\\\ 13 & 14 & 15 & 16 \\end{bmatrix}',
    ]
    for (const tex of formulas) {
      const compiled = await compileLatexToSvg(tex)
      const doc = new DOMParser().parseFromString(compiled.svg, 'image/svg+xml')
      expect(doc.querySelector('parsererror')).toBeNull()
      expect(doc.querySelector('svg')).not.toBeNull()

      const b64 = compiled.dataUrl.replace('data:image/svg+xml;base64,', '')
      const bin = atob(b64)
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
      expect(new TextDecoder().decode(bytes)).toBe(compiled.svg)
    }
  })

  it('回归 Bug 2 绕过：compileLatexToSvg 不得放行 \\style 中的 CSS 十六进制转义 url() 或 image-set() 外链及非法 XML 属性', async () => {
    for (const bypass of [
      '\\style{background:\\75rl(https://evil.com/x)}{x}',
      '\\style{background:u\\72l(//evil.com/x)}{x}',
      "\\style{background-image:image-set('https://evil.com/x' 1x)}{x}",
      '\\style{background-image:image-set("https://evil.com/x" 1x)}{x}',
    ]) {
      await expect(compileLatexToSvg(bypass)).rejects.toSatisfy(
        (err: unknown) => err instanceof LatexCompileError && err.code === 'INVALID_SVG_OUTPUT',
      )
    }
  })
})
