import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { compileLatexToSvg, LatexCompileError } from './latex-svg.ts'

function decodeBase64DataUrl(dataUrl: string): string {
  const prefix = 'data:image/svg+xml;base64,'
  expect(dataUrl.startsWith(prefix)).toBe(true)
  const base64 = dataUrl.slice(prefix.length)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new TextDecoder().decode(bytes)
}

function assertCleanSvgOutput(svg: string, width: number, height: number, color = '#1e1e1e'): void {
  expect(svg).toContain('<svg')
  expect(svg).toContain('<path')
  expect(svg).not.toMatch(/<use\b/i)

  const strippedEmptyDefs = svg
    .replace(/<defs\b[^>]*\/\s*>/gi, '')
    .replace(/<defs\b[^>]*>\s*<\/defs>/gi, '')
  expect(strippedEmptyDefs).not.toMatch(/<defs\b/i)

  expect(svg).not.toMatch(/\b(?:xlink:)?href\s*=\s*["']?\s*https?:\/\//i)
  expect(svg).not.toMatch(/\bsrc\s*=\s*["']?\s*https?:\/\//i)
  expect(svg).not.toMatch(/url\(\s*["']?\s*https?:\/\//i)

  expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"')
  expect(svg).toContain(`width="${width}"`)
  expect(svg).toContain(`height="${height}"`)
  expect(svg).toContain(`color="${color}"`)
  expect(width).toBeGreaterThan(0)
  expect(height).toBeGreaterThan(0)
}

describe('latex-svg 真实 MathJax 编译', () => {
  const formulas = [
    { name: '爱因斯坦质能方程', latex: '  E = mc^2  ', expectedTrimmed: 'E = mc^2' },
    {
      name: '一元二次求根公式',
      latex: '\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
      expectedTrimmed: '\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
    },
    {
      name: '矩阵',
      latex: '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}',
      expectedTrimmed: '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}',
    },
    {
      name: '高斯积分',
      latex: '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}',
      expectedTrimmed: '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}',
    },
    {
      name: 'Greek 命令公式',
      latex: '\\alpha + \\beta = \\gamma',
      expectedTrimmed: '\\alpha + \\beta = \\gamma',
    },
    {
      name: 'Unicode 希腊字母公式',
      latex: 'α + β = γ',
      expectedTrimmed: 'α + β = γ',
    },
  ]

  it.each(formulas)('编译 $name 为纯路径 SVG 并支持 Base64 DataURL 无损往返', async ({
    latex,
    expectedTrimmed,
  }) => {
    const result = await compileLatexToSvg(latex)
    expect(result.latex).toBe(expectedTrimmed)
    expect(result.mimeType).toBe('image/svg+xml')
    assertCleanSvgOutput(result.svg, result.width, result.height)
    expect(decodeBase64DataUrl(result.dataUrl)).toBe(result.svg)
  })

  it('支持自定义 exToPx、color 与 display 模式并夹取最小尺寸为 1', async () => {
    const defaultResult = await compileLatexToSvg('\\sum_{i=1}^n i')
    const scaledResult = await compileLatexToSvg('\\sum_{i=1}^n i', {
      exToPx: 24,
      color: '#0f172a',
      display: false,
    })

    assertCleanSvgOutput(scaledResult.svg, scaledResult.width, scaledResult.height, '#0f172a')
    expect(scaledResult.width).not.toBe(defaultResult.width)

    const tinyResult = await compileLatexToSvg('\\quad', { exToPx: 1 })
    expect(tinyResult.width).toBeGreaterThanOrEqual(1)
    expect(tinyResult.height).toBeGreaterThanOrEqual(1)
  })

  it('并发调用 compileLatexToSvg 全部成功且返回一致结果', async () => {
    const [a, b, c] = await Promise.all([
      compileLatexToSvg('E = mc^2'),
      compileLatexToSvg('a^2 + b^2 = c^2'),
      compileLatexToSvg('\\int_0^1 x\\,dx'),
    ])
    expect(a.svg).toContain('<path')
    expect(b.svg).toContain('<path')
    expect(c.svg).toContain('<path')
  })

  it('空串与空白输入抛出 EMPTY_LATEX', async () => {
    for (const empty of ['', '   ', '\n\t  ']) {
      await expect(compileLatexToSvg(empty)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof LatexCompileError && err.code === 'EMPTY_LATEX' && err.message.length > 0,
      )
    }
  })

  it.each([
    { badLatex: '\\invalidcmd', expectedFragment: 'Undefined control sequence' },
    { badLatex: '{unclosed', expectedFragment: 'Extra open brace or missing close brace' },
    { badLatex: '\\frac{1}{', expectedFragment: 'Missing' },
  ])(
    '非法语法 $badLatex 抛出 SYNTAX_ERROR 且保留具体错误信息',
    async ({ badLatex, expectedFragment }) => {
      await expect(compileLatexToSvg(badLatex)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof LatexCompileError &&
          err.code === 'SYNTAX_ERROR' &&
          err.message.includes(expectedFragment),
      )
    },
  )

  it.each([
    '\\href{//evil.com/x}{x}',
    '\\href{javascript:alert(1)}{x}',
    '\\href{data:text/html,<script>alert(1)</script>}{x}',
    '\\style{background:url(//evil.com/bg.png)}{x}',
    '\\style{background:\\75rl(https://evil.com/x)}{x}',
    '\\style{background:u\\72l(//evil.com/x)}{x}',
    '\\style{background:\\000075rl(https://evil.com/x)}{x}',
    '\\style{background:\\75 rl(https://evil.com/x)}{x}',
    "\\style{background-image:image-set('https://evil.com/x' 1x)}{x}",
    '\\style{background-image:image-set("https://evil.com/x" 1x)}{x}',
    "\\style{background-image:-webkit-image-set('https://evil.com/x' 1x)}{x}",
    '\\style{color:red" onclick="alert(1)}{x}',
    '\\style{color:red"><script>alert(1)</script><g a="}{x}',
  ])('拒绝危险链接与外部资源：%s', async (dangerous) => {
    await expect(compileLatexToSvg(dangerous)).rejects.toSatisfy(
      (err: unknown) => err instanceof LatexCompileError && err.code === 'INVALID_SVG_OUTPUT',
    )
  })

  it('允许含中文、引号与 XML 特殊字符的合法 \\text 公式通过编译', async () => {
    const result = await compileLatexToSvg('\\text{中文 "引号" <a \\& b>}')
    assertCleanSvgOutput(result.svg, result.width, result.height)
    expect(result.svg).toContain('<text')
    expect(decodeBase64DataUrl(result.dataUrl)).toBe(result.svg)
  })
})

describe('latex-svg 懒加载、并发共享、失败重试与输出守卫', () => {
  afterEach(() => {
    vi.doUnmock('./latex-mathjax.ts')
    vi.resetModules()
  })

  it('仅导入 latex-svg.ts 与空输入报错时不触发加载 latex-mathjax.ts', async () => {
    vi.resetModules()
    const runtimeLoaded = vi.fn()
    const renderTexToSvgNode = vi.fn()

    vi.doMock('./latex-mathjax.ts', () => {
      runtimeLoaded()
      return { renderTexToSvgNode }
    })

    const { compileLatexToSvg: lazyCompile, LatexCompileError: LazyError } = await import(
      './latex-svg.ts'
    )
    expect(runtimeLoaded).not.toHaveBeenCalled()

    await expect(lazyCompile('   ')).rejects.toBeInstanceOf(LazyError)
    expect(runtimeLoaded).not.toHaveBeenCalled()
    expect(renderTexToSvgNode).not.toHaveBeenCalled()

    renderTexToSvgNode.mockReturnValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="4ex" height="2ex" viewBox="0 0 400 200"><path d="M0 0"/></svg>',
      rawWidth: '4ex',
      rawHeight: '2ex',
      viewBox: '0 0 400 200',
    })

    const res = await lazyCompile('x')
    expect(runtimeLoaded).toHaveBeenCalledTimes(1)
    expect(renderTexToSvgNode).toHaveBeenCalledTimes(1)
    expect(res.width).toBe(48)
    expect(res.height).toBe(24)
  })

  it('并发首次调用共享单次运行时初始化', async () => {
    vi.resetModules()
    const runtimeLoaded = vi.fn()
    const renderTexToSvgNode = vi.fn((latex: string) => ({
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="2em" height="10" viewBox="0 0 20 10"><path d="M0 0" data-src="${latex}"/></svg>`,
      rawWidth: '2em',
      rawHeight: '10',
      viewBox: '0 0 20 10',
    }))

    vi.doMock('./latex-mathjax.ts', () => {
      runtimeLoaded()
      return { renderTexToSvgNode }
    })

    const { compileLatexToSvg: lazyCompile } = await import('./latex-svg.ts')
    const results = await Promise.all([lazyCompile('a'), lazyCompile('b'), lazyCompile('c')])

    expect(runtimeLoaded).toHaveBeenCalledTimes(1)
    expect(renderTexToSvgNode).toHaveBeenCalledTimes(3)
    // 2em = 2 * (2 * 12) = 48px
    expect(results[0]!.width).toBe(48)
    expect(results[0]!.height).toBe(10)
  })

  it('动态加载失败时重置 runtimePromise，后续调用可成功重试', async () => {
    vi.resetModules()
    let attempts = 0
    const renderTexToSvgNode = vi.fn(() => ({
      svg: '<svg viewBox="0 0 120 45"><path d="M0 0"/></svg>',
      rawWidth: '',
      rawHeight: '',
      viewBox: '0 0 120 45',
    }))

    vi.doMock('./latex-mathjax.ts', async () => {
      attempts += 1
      if (attempts === 1) {
        throw new Error('chunk load error')
      }
      return { renderTexToSvgNode }
    })

    const { compileLatexToSvg: lazyCompile } = await import('./latex-svg.ts')
    await expect(lazyCompile('x')).rejects.toThrow()
    expect(attempts).toBe(1)

    const retried = await lazyCompile('x')
    expect(attempts).toBe(2)
    expect(retried.width).toBe(120)
    expect(retried.height).toBe(45)
    expect(retried.svg).toContain('xmlns="http://www.w3.org/2000/svg"')
  })

  it('拒绝 <use>、非空 <defs>、外部资源引用与 merror，允许空 <defs/> 与 xmlns 声明', async () => {
    vi.resetModules()
    const renderTexToSvgNode = vi.fn()
    vi.doMock('./latex-mathjax.ts', () => ({ renderTexToSvgNode }))

    const { compileLatexToSvg: lazyCompile, LatexCompileError: LazyError } = await import(
      './latex-svg.ts'
    )

    renderTexToSvgNode.mockReturnValueOnce({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10ex" height="2ex"><use href="#x"/></svg>',
      rawWidth: '10ex',
      rawHeight: '2ex',
      viewBox: '',
    })
    await expect(lazyCompile('x')).rejects.toSatisfy(
      (err: unknown) => err instanceof LazyError && err.code === 'INVALID_SVG_OUTPUT',
    )

    renderTexToSvgNode.mockReturnValueOnce({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10ex" height="2ex"><defs><path id="p" d="M0 0"/></defs></svg>',
      rawWidth: '10ex',
      rawHeight: '2ex',
      viewBox: '',
    })
    await expect(lazyCompile('x')).rejects.toSatisfy(
      (err: unknown) => err instanceof LazyError && err.code === 'INVALID_SVG_OUTPUT',
    )

    for (const badAttr of [
      'href="https://cdn.example.com/font.svg"',
      'xlink:href="http://cdn.example.com/font.svg"',
      'src="https://cdn.example.com/img.png"',
      'style="background: url(https://cdn.example.com/bg.png)"',
      'style="background: \\75rl(https://cdn.example.com/bg.png)"',
      'style="background: u\\72l(//cdn.example.com/bg.png)"',
      'style="background: \\000075rl(https://cdn.example.com/bg.png)"',
      'style="background: \\u\\r\\l(https://cdn.example.com/bg.png)"',
      'style="background: u/**/rl(https://cdn.example.com/bg.png)"',
      'style="background: &#117;rl(https://cdn.example.com/bg.png)"',
      'style="background: u&#x72;l(https://cdn.example.com/bg.png)"',
      'style="background: &#x5c;75rl(https://cdn.example.com/bg.png)"',
      "style=\"background-image: image-set('https://cdn.example.com/bg.png' 1x)\"",
      "style=\"background-image: -webkit-image-set('https://cdn.example.com/bg.png' 1x)\"",
      'style="background-image: image-set("https://cdn.example.com/bg.png" 1x)"',
      'style="width: expression(alert(1))"',
      'style="color: red" onclick="alert(1)"',
      'style="@import \'https://cdn.example.com/evil.css\'"',
      'style="color: red; font-family: "Times New Roman";"',
    ]) {
      renderTexToSvgNode.mockReturnValueOnce({
        svg: `<svg xmlns="http://www.w3.org/2000/svg" width="10ex" height="2ex"><g ${badAttr}><path d="M0 0"/></g></svg>`,
        rawWidth: '10ex',
        rawHeight: '2ex',
        viewBox: '',
      })
      await expect(lazyCompile('x')).rejects.toSatisfy(
        (err: unknown) => err instanceof LazyError && err.code === 'INVALID_SVG_OUTPUT',
      )
    }

    for (const badBody of [
      '<script>alert(1)</script>',
      '<image href="https://cdn.example.com/x.png"/>',
      '<feImage xlink:href="https://cdn.example.com/x.png"/>',
      '<foreignObject><div/></foreignObject>',
      '<iframe src="https://cdn.example.com"/>',
      '<style>@import url(https://cdn.example.com/x.css);</style>',
      '<style>@\\69mport "https://cdn.example.com/x.css";</style>',
    ]) {
      renderTexToSvgNode.mockReturnValueOnce({
        svg: `<svg xmlns="http://www.w3.org/2000/svg" width="10ex" height="2ex">${badBody}<path d="M0 0"/></svg>`,
        rawWidth: '10ex',
        rawHeight: '2ex',
        viewBox: '',
      })
      await expect(lazyCompile('x')).rejects.toSatisfy(
        (err: unknown) => err instanceof LazyError && err.code === 'INVALID_SVG_OUTPUT',
      )
    }

    renderTexToSvgNode.mockReturnValueOnce({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10ex" height="2ex"><g data-mml-node="merror"></g></svg>',
      rawWidth: '10ex',
      rawHeight: '2ex',
      viewBox: '',
    })
    await expect(lazyCompile('x')).rejects.toSatisfy(
      (err: unknown) => err instanceof LazyError && err.code === 'SYNTAX_ERROR',
    )

    renderTexToSvgNode.mockReturnValueOnce({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="5ex" height="2ex"><defs/><defs></defs><text>中文 "引号" &lt;a &amp; b&gt;</text><path d="M0 0"/></svg>',
      rawWidth: '5ex',
      rawHeight: '2ex',
      viewBox: '',
    })
    const allowed = await lazyCompile('x')
    expect(allowed.width).toBe(60)
    expect(allowed.height).toBe(24)
  })
})

describe('latex-svg 与 latex-mathjax 静态解耦边界', () => {
  it('不依赖 @excalidraw/*、react、react-dom、@ursi/* 或浏览器全局 window/document', () => {
    const svgSrc = readFileSync(fileURLToPath(new URL('./latex-svg.ts', import.meta.url)), 'utf8')
    const mathjaxSrc = readFileSync(
      fileURLToPath(new URL('./latex-mathjax.ts', import.meta.url)),
      'utf8',
    )

    for (const source of [svgSrc, mathjaxSrc]) {
      expect(source).not.toMatch(/['"]@excalidraw\//)
      expect(source).not.toMatch(/['"]react(?:-dom)?['"]/)
      expect(source).not.toMatch(/['"]@ursi\//)
      expect(source).not.toMatch(/(?<![.\w$])(?:window|document)\b/)
    }
  })
})
