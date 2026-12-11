import { mathjax } from 'mathjax-full/js/mathjax.js'
import { TeX } from 'mathjax-full/js/input/tex.js'
import { SVG } from 'mathjax-full/js/output/svg.js'
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js'
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js'
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages.js'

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

export type LatexRenderResult =
  | { ok: true; svg: string }
  | { ok: false; error: string }

/** 将 LaTeX 公式渲染为离线 SVG（不依赖 CDN 字体）；语法错误时返回错误信息供降级展示。 */
export function renderTexToSvg(tex: string, display: boolean): LatexRenderResult {
  const source = tex.trim()
  if (!source) return { ok: false, error: '空公式' }
  try {
    const container = mathDocument.convert(source, { display })
    const svgNodes = adaptor.tags(container, 'svg')
    const svgNode = svgNodes[0] ?? adaptor.firstChild(container)
    const svg = svgNode && adaptor.kind(svgNode) === 'svg'
      ? adaptor.outerHTML(svgNode)
      : adaptor.innerHTML(container)
    return { ok: true, svg }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
