export type LatexRenderResult =
  | { ok: true; svg: string }
  | { ok: false; error: string }

interface MathJaxRenderer {
  convert: (source: string, display: boolean) => string
}

let mathJaxLoader: Promise<MathJaxRenderer> | null = null

function loadMathJax(): Promise<MathJaxRenderer> {
  if (!mathJaxLoader) {
    mathJaxLoader = Promise.all([
      import('mathjax-full/js/mathjax.js'),
      import('mathjax-full/js/input/tex.js'),
      import('mathjax-full/js/output/svg.js'),
      import('mathjax-full/js/adaptors/liteAdaptor.js'),
      import('mathjax-full/js/handlers/html.js'),
      import('mathjax-full/js/input/tex/AllPackages.js'),
    ]).then(([
      { mathjax },
      { TeX },
      { SVG },
      { liteAdaptor },
      { RegisterHTMLHandler },
      { AllPackages },
    ]) => {
      const adaptor = liteAdaptor()
      RegisterHTMLHandler(adaptor)

      const texInput = new TeX({
        packages: AllPackages.filter((pkg) => pkg !== 'noundefined' && pkg !== 'noerrors'),
        formatError: (_jax: unknown, err: unknown) => {
          throw err
        },
      })

      const svgOutput = new SVG({
        fontCache: 'none',
      })

      const mathDocument = mathjax.document('', {
        InputJax: texInput,
        OutputJax: svgOutput,
      })

      return {
        convert(source: string, display: boolean): string {
          const container = mathDocument.convert(source, { display })
          const svgNodes = adaptor.tags(container, 'svg')
          const svgNode = svgNodes[0] ?? adaptor.firstChild(container)
          return svgNode && adaptor.kind(svgNode) === 'svg'
            ? adaptor.outerHTML(svgNode)
            : adaptor.innerHTML(container)
        },
      }
    })
  }
  return mathJaxLoader
}

/** 按需异步加载 MathJax 并将 LaTeX 公式渲染为离线 SVG（不依赖 CDN 字体）；语法错误时返回错误信息供降级展示。 */
export async function renderTexToSvg(tex: string, display: boolean): Promise<LatexRenderResult> {
  const source = tex.trim()
  if (!source) return { ok: false, error: '空公式' }
  try {
    const renderer = await loadMathJax()
    const svg = renderer.convert(source, display)
    return { ok: true, svg }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
