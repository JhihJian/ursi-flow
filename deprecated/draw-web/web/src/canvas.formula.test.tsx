// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ExcalidrawElement, FileId } from '@excalidraw/excalidraw/element/types'
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  ExcalidrawImperativeAPI,
  ExcalidrawProps,
  UIAppState,
} from '@excalidraw/excalidraw/types'

const testHarness = vi.hoisted(() => ({
  mathjaxLoadSpy: vi.fn(),
  bubbleDoubleClickSpy: vi.fn(),
  appStateOverrides: {} as Partial<AppState>,
  latestApi: null as ExcalidrawImperativeAPI | null,
  latestElements: [] as ExcalidrawElement[],
  latestFiles: {} as BinaryFiles,
  addFilesSpy: vi.fn(),
  updateSceneSpy: vi.fn(),
  compileDelay: null as {
    wait: () => Promise<void>
    resolve: () => void
  } | null,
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
  const { existsSync: fsExists, readFileSync: fsRead } = await import('node:fs')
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
        if (fsExists(candidate)) {
          return { url: candidate.href, shortCircuit: true }
        }
        const indexCandidate = new URL(`${specifier}/index.js`, context.parentURL)
        if (fsExists(indexCandidate)) {
          return { url: indexCandidate.href, shortCircuit: true }
        }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url.endsWith('/@excalidraw/laser-pointer/dist/esm.js')) {
        return {
          format: 'module',
          source: fsRead(new URL(url), 'utf8'),
          shortCircuit: true,
        }
      }
      if (url.endsWith('.json') && context.importAttributes?.type !== 'json') {
        const jsonText = fsRead(new URL(url), 'utf8')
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

vi.mock('./latex-mathjax.ts', async () => {
  testHarness.mathjaxLoadSpy()
  return {
    renderTexToSvgNode: (latex: string) => {
      if (latex.includes('\\invalidcmd') || latex.includes('{unclosed')) {
        throw new Error(`Undefined control sequence in ${latex}`)
      }
      return {
        svg: `<svg xmlns="http://www.w3.org/2000/svg" width="6ex" height="2ex" viewBox="0 0 60 20"><path d="M0 0h60v20H0z" data-latex="${latex.replace(/"/g, '&quot;')}"/></svg>`,
        rawWidth: '6ex',
        rawHeight: '2ex',
        viewBox: '0 0 60 20',
      }
    },
  }
})

vi.mock('@excalidraw/excalidraw', async () => {
  const actual = await vi.importActual<typeof import('@excalidraw/excalidraw')>(
    '@excalidraw/excalidraw',
  )
  const React = await import('react')

  function MockExcalidraw({
    excalidrawAPI,
    initialData,
    renderTopRightUI,
    onChange,
  }: ExcalidrawProps) {
    const initialized = React.useRef(false)
    const [tick, setTick] = React.useState(0)

    if (!initialized.current) {
      initialized.current = true
      const resolvedInitial =
        typeof initialData === 'function' ? undefined : (initialData as {
          elements?: readonly ExcalidrawElement[]
          files?: BinaryFiles
        } | null)
      testHarness.latestElements = [...(resolvedInitial?.elements ?? [])]
      testHarness.latestFiles = { ...(resolvedInitial?.files ?? {}) }
    }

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
      ...testHarness.appStateOverrides,
    } as unknown as AppState

    React.useEffect(() => {
      const api = {
        addFiles: (files: BinaryFileData[]) => {
          testHarness.addFilesSpy(files)
          for (const file of files) {
            testHarness.latestFiles[file.id] = file
          }
        },
        updateScene: (sceneData: {
          elements?: readonly ExcalidrawElement[]
          appState?: Partial<AppState>
        }) => {
          testHarness.updateSceneSpy(sceneData)
          if (sceneData.elements) {
            testHarness.latestElements = [...sceneData.elements]
          }
          if (sceneData.appState?.selectedElementIds) {
            testHarness.appStateOverrides = {
              ...testHarness.appStateOverrides,
              selectedElementIds: sceneData.appState.selectedElementIds,
            }
          }
          setTick((n) => n + 1)
          onChange?.(
            testHarness.latestElements as unknown as Parameters<NonNullable<ExcalidrawProps['onChange']>>[0],
            { ...baseAppState, ...testHarness.appStateOverrides } as AppState,
            testHarness.latestFiles,
          )
        },
        getSceneElements: () =>
          testHarness.latestElements.filter((el) => !el.isDeleted) as ReturnType<
            ExcalidrawImperativeAPI['getSceneElements']
          >,
        getSceneElementsIncludingDeleted: () =>
          testHarness.latestElements as ReturnType<
            ExcalidrawImperativeAPI['getSceneElementsIncludingDeleted']
          >,
        getAppState: () => ({ ...baseAppState, ...testHarness.appStateOverrides } as AppState),
        getFiles: () => testHarness.latestFiles,
      } as unknown as ExcalidrawImperativeAPI

      testHarness.latestApi = api
      excalidrawAPI?.(api)
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    void tick
    const currentAppState = { ...baseAppState, ...testHarness.appStateOverrides } as UIAppState
    return (
      <div className="excalidraw" onDoubleClick={testHarness.bubbleDoubleClickSpy}>
        <div className="excalidraw-top-right">{renderTopRightUI?.(false, currentAppState)}</div>
        <canvas className="excalidraw__canvas" width={800} height={600} />
      </div>
    )
  }

  return {
    ...actual,
    Excalidraw: MockExcalidraw,
  }
})

import { convertToExcalidrawElements } from '@excalidraw/excalidraw'
import ExcalidrawCanvas from './canvas.tsx'

function readLocalSource(filename: string): string {
  if (import.meta.url.startsWith('file:')) {
    const candidate = fileURLToPath(new URL(`./${filename}`, import.meta.url))
    if (existsSync(candidate)) {
      return readFileSync(candidate, 'utf8')
    }
  }
  const fromWorkspace = resolve(process.cwd(), 'src', filename)
  if (existsSync(fromWorkspace)) {
    return readFileSync(fromWorkspace, 'utf8')
  }
  return readFileSync(resolve(process.cwd(), 'apps/draw-web/web/src', filename), 'utf8')
}

beforeEach(() => {
  testHarness.mathjaxLoadSpy.mockClear()
  testHarness.bubbleDoubleClickSpy.mockClear()
  testHarness.addFilesSpy.mockClear()
  testHarness.updateSceneSpy.mockClear()
  testHarness.appStateOverrides = {}
  testHarness.latestApi = null
  testHarness.latestElements = []
  testHarness.latestFiles = {}
  testHarness.compileDelay = null
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('ExcalidrawCanvas LaTeX 公式集成', () => {
  it('未触发公式编译时不加载 MathJax，打开弹窗也不预加载，插入后写入 customData.latex 并保存', async () => {
    const onQueue = vi.fn()
    const onError = vi.fn()

    render(<ExcalidrawCanvas boardId="b1" scene="{}" onQueue={onQueue} onError={onError} />)

    const insertBtn = screen.getByRole('button', { name: '插入公式' })
    expect(insertBtn.className).toContain('draw-formula-btn')
    expect(testHarness.mathjaxLoadSpy).not.toHaveBeenCalled()

    // 打开弹窗仍不触发 MathJax 加载
    fireEvent.click(insertBtn)
    expect(screen.getByRole('dialog', { name: '插入 LaTeX 公式' })).toBeTruthy()
    expect(testHarness.mathjaxLoadSpy).not.toHaveBeenCalled()

    // 空输入校验不触发 MathJax
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    expect(screen.getByRole('alert').textContent).toBe('请输入 LaTeX 公式')
    expect(testHarness.mathjaxLoadSpy).not.toHaveBeenCalled()

    // 真正提交后才按需加载 MathJax 并插入元素
    fireEvent.change(screen.getByLabelText('LaTeX 公式'), { target: { value: 'E = mc^2' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '确定' }))
    })

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(testHarness.mathjaxLoadSpy).toHaveBeenCalledTimes(1)
    expect(testHarness.addFilesSpy).toHaveBeenCalledTimes(1)
    expect(testHarness.updateSceneSpy).toHaveBeenCalledTimes(1)

    const inserted = testHarness.latestElements[0]!
    expect(inserted.type).toBe('image')
    expect(inserted.customData).toEqual({ latex: 'E = mc^2' })
    if (inserted.type === 'image') {
      expect(inserted.status).toBe('saved')
      expect(testHarness.latestFiles[inserted.fileId!]?.dataURL).toMatch(
        /^data:image\/svg\+xml;base64,/,
      )
    }
    expect(onQueue).toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('viewModeEnabled 为 true 时隐藏顶栏「插入公式」按钮', () => {
    testHarness.appStateOverrides = { viewModeEnabled: true }
    render(<ExcalidrawCanvas boardId="b1" scene="{}" onQueue={vi.fn()} onError={vi.fn()} />)
    expect(screen.queryByRole('button', { name: '插入公式' })).toBeNull()
  })

  it('无效 LaTeX 语法展示错误提示，且不调用 addFiles / updateScene', async () => {
    render(<ExcalidrawCanvas boardId="b1" scene="{}" onQueue={vi.fn()} onError={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: '插入公式' }))
    const textarea = screen.getByLabelText('LaTeX 公式') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '\\invalidcmd' } })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '确定' }))
    })

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Undefined control sequence')
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(textarea.value).toBe('\\invalidcmd')
    expect(testHarness.addFilesSpy).not.toHaveBeenCalled()
    expect(testHarness.updateSceneSpy).not.toHaveBeenCalled()
  })

  it('双击公式元素时拦截裁剪事件、回填源码并原地更新元素；双击空白或非公式图片不拦截', async () => {
    const oldFileId = 'old-formula-file' as FileId
    const [formulaEl, plainImg] = convertToExcalidrawElements(
      [
        {
          type: 'image',
          id: 'formula-edit-1',
          x: 100,
          y: 120,
          width: 120,
          height: 40,
          fileId: oldFileId,
          status: 'saved',
          customData: { latex: 'a + b' },
        },
        {
          type: 'image',
          id: 'plain-img-1',
          x: 400,
          y: 120,
          width: 100,
          height: 80,
          fileId: 'plain-file' as FileId,
          status: 'saved',
        },
      ],
      { regenerateIds: false },
    )

    const initialScene = JSON.stringify({
      elements: [formulaEl, plainImg],
      files: {},
    })

    const { container } = render(
      <ExcalidrawCanvas boardId="b2" scene={initialScene} onQueue={vi.fn()} onError={vi.fn()} />,
    )

    const canvasEl = container.querySelector('.excalidraw__canvas')!

    // 双击空白处：不弹窗且事件冒泡到 Excalidraw
    fireEvent.doubleClick(canvasEl, { clientX: 20, clientY: 20 })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(testHarness.bubbleDoubleClickSpy).toHaveBeenCalledTimes(1)

    // 双击普通图片：不弹窗且事件冒泡到 Excalidraw（保留裁剪能力）
    fireEvent.doubleClick(canvasEl, { clientX: 430, clientY: 150 })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(testHarness.bubbleDoubleClickSpy).toHaveBeenCalledTimes(2)

    // 双击非 canvas 节点：不拦截（冒泡到 excalidraw 容器）
    fireEvent.doubleClick(screen.getByRole('button', { name: '插入公式' }), {
      clientX: 150,
      clientY: 140,
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(testHarness.bubbleDoubleClickSpy).toHaveBeenCalledTimes(3)

    // 双击公式元素（即使已单选该元素）：拦截冒泡（阻止图片裁剪，计数仍为 3）并打开编辑弹窗回填源码
    testHarness.appStateOverrides = {
      selectedElementIds: { 'formula-edit-1': true },
    }
    fireEvent.doubleClick(canvasEl, { clientX: 150, clientY: 140 })
    expect(testHarness.bubbleDoubleClickSpy).toHaveBeenCalledTimes(3)

    expect(screen.getByRole('dialog', { name: '编辑 LaTeX 公式' })).toBeTruthy()
    const textarea = screen.getByLabelText('LaTeX 公式') as HTMLTextAreaElement
    expect(textarea.value).toBe('a + b')

    fireEvent.change(textarea, { target: { value: 'x^2 + y^2' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '确定' }))
    })

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    const updated = testHarness.latestElements.find((el) => el.id === 'formula-edit-1')!
    expect(updated.id).toBe('formula-edit-1')
    expect(updated.x).toBe(100)
    expect(updated.y).toBe(120)
    expect(updated.version).toBe(formulaEl!.version + 1)
    expect(updated.customData).toEqual({ latex: 'x^2 + y^2' })
    if (updated.type === 'image') {
      expect(updated.fileId).not.toBe(oldFileId)
    }
  })

  it('编译进行中组件卸载或关闭弹窗时丢弃过期结果；编辑期间目标元素被删则安全报错关闭', async () => {
    vi.resetModules()

    let resolveCompile!: (value: {
      latex: string
      svg: string
      dataUrl: string
      width: number
      height: number
      mimeType: 'image/svg+xml'
    }) => void

    const compileMock = vi.fn(
      () =>
        new Promise<{
          latex: string
          svg: string
          dataUrl: string
          width: number
          height: number
          mimeType: 'image/svg+xml'
        }>((resolve) => {
          resolveCompile = resolve
        }),
    )

    vi.doMock('./latex-svg.ts', () => ({
      compileLatexToSvg: compileMock,
    }))

    const { default: IsolatedCanvas } = await import('./canvas.tsx')
    const onError = vi.fn()
    const view = render(
      <IsolatedCanvas boardId="b-race" scene="{}" onQueue={vi.fn()} onError={onError} />,
    )

    // 1. 卸载防竞态
    fireEvent.click(screen.getByRole('button', { name: '插入公式' }))
    fireEvent.change(screen.getByLabelText('LaTeX 公式'), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    expect(compileMock).toHaveBeenCalledTimes(1)

    view.unmount()
    await act(async () => {
      resolveCompile({
        latex: 'x',
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><path d="M0 0"/></svg>',
        dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
        width: 12,
        height: 12,
        mimeType: 'image/svg+xml',
      })
    })
    expect(testHarness.addFilesSpy).not.toHaveBeenCalled()
    expect(testHarness.updateSceneSpy).not.toHaveBeenCalled()

    // 2. 编辑时目标元素在异步编译期间被删除
    const [formulaEl] = convertToExcalidrawElements(
      [
        {
          type: 'image',
          id: 'target-to-delete',
          x: 50,
          y: 50,
          width: 100,
          height: 40,
          fileId: 'f1' as FileId,
          status: 'saved',
          customData: { latex: 'y' },
        },
      ],
      { regenerateIds: false },
    )
    const { container } = render(
      <IsolatedCanvas
        boardId="b-del"
        scene={JSON.stringify({ elements: [formulaEl], files: {} })}
        onQueue={vi.fn()}
        onError={onError}
      />,
    )
    fireEvent.doubleClick(container.querySelector('.excalidraw__canvas')!, {
      clientX: 80,
      clientY: 70,
    })
    fireEvent.change(screen.getByLabelText('LaTeX 公式'), { target: { value: 'z' } })
    fireEvent.click(screen.getByRole('button', { name: '确定' }))

    // 模拟画布元素在编译等待期间被删
    testHarness.latestElements = []
    await act(async () => {
      resolveCompile({
        latex: 'z',
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><path d="M0 0"/></svg>',
        dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
        width: 12,
        height: 12,
        mimeType: 'image/svg+xml',
      })
    })
    expect(testHarness.addFilesSpy).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()

    vi.doUnmock('./latex-svg.ts')
    vi.resetModules()
  })

  it('静态解耦边界：formula-dialog 不依赖 Excalidraw/MathJax，canvas 不直接导入 mathjax-full', () => {
    const dialogSrc = readLocalSource('formula-dialog.tsx')
    const canvasSrc = readLocalSource('canvas.tsx')

    expect(dialogSrc).not.toMatch(/['"]@excalidraw\//)
    expect(dialogSrc).not.toMatch(/['"]mathjax-full(?:\/|['"])/)
    expect(dialogSrc).not.toMatch(/['"]\.\/latex-svg(?:\.ts)?['"]/)

    expect(canvasSrc).not.toMatch(/['"]mathjax-full(?:\/|['"])/)
    expect(canvasSrc).not.toMatch(/['"]\.\/latex-mathjax(?:\.ts)?['"]/)
  })
})
