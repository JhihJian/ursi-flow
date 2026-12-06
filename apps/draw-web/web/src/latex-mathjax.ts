import { mathjax } from 'mathjax-full/js/mathjax.js'
import { TeX } from 'mathjax-full/js/input/tex.js'
import { SVG } from 'mathjax-full/js/output/svg.js'
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js'
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js'
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages.js'

const adaptor = liteAdaptor()
RegisterHTMLHandler(adaptor)

const tex = new TeX({
  packages: AllPackages.filter((pkg) => pkg !== 'noundefined' && pkg !== 'noerrors'),
  formatError: (_jax: unknown, err: unknown) => {
    throw err
  },
})

const svgOutput = new SVG({
  fontCache: 'none',
})

const mathDocument = mathjax.document('', {
  InputJax: tex,
  OutputJax: svgOutput,
})

export interface RenderedSvgNode {
  svg: string
  rawWidth: string
  rawHeight: string
  viewBox: string
}

export function renderTexToSvgNode(latex: string, display: boolean): RenderedSvgNode {
  const container = mathDocument.convert(latex, { display })
  const svgNodes = adaptor.tags(container, 'svg')
  const svgNode = svgNodes[0] ?? adaptor.firstChild(container)
  if (!svgNode || adaptor.kind(svgNode) !== 'svg') {
    return {
      svg: adaptor.innerHTML(container),
      rawWidth: '',
      rawHeight: '',
      viewBox: '',
    }
  }
  return {
    svg: adaptor.outerHTML(svgNode),
    rawWidth: String(adaptor.getAttribute(svgNode, 'width') ?? ''),
    rawHeight: String(adaptor.getAttribute(svgNode, 'height') ?? ''),
    viewBox: String(adaptor.getAttribute(svgNode, 'viewBox') ?? ''),
  }
}
