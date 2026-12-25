import { mathjax } from 'mathjax-full/js/mathjax.js'
import { TeX } from 'mathjax-full/js/input/tex.js'
import { SVG } from 'mathjax-full/js/output/svg.js'
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js'
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js'
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages.js'

const DEFAULT_EX_TO_PX = 12
const DEFAULT_COLOR = '#1f2937'
const SVG_XMLNS = 'http://www.w3.org/2000/svg'

let cachedDocument = null
let cachedAdaptor = null

function getMathJax() {
  if (!cachedDocument) {
    cachedAdaptor = liteAdaptor()
    RegisterHTMLHandler(cachedAdaptor)
    const tex = new TeX({
      packages: AllPackages.filter((pkg) => pkg !== 'noundefined' && pkg !== 'noerrors'),
      formatError: (_jax, err) => {
        throw err
      },
    })
    const svgOutput = new SVG({ fontCache: 'none' })
    cachedDocument = mathjax.document('', { InputJax: tex, OutputJax: svgOutput })
  }
  return { doc: cachedDocument, adaptor: cachedAdaptor }
}

function parseLengthToPx(raw, exToPx) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(ex|em|px)?$/i.exec(trimmed)
  if (!match) return null
  const numeric = Number(match[1])
  if (!Number.isFinite(numeric) || numeric < 0) return null
  const unit = (match[2] ?? 'px').toLowerCase()
  if (unit === 'ex') return numeric * exToPx
  if (unit === 'em') return numeric * 2 * exToPx
  return numeric
}

function parseViewBoxSize(viewBox) {
  const parts = String(viewBox ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null
  if (parts[2] <= 0 || parts[3] <= 0) return null
  return { width: parts[2], height: parts[3] }
}

function resolveDimensions(rawWidth, rawHeight, viewBox, exToPx) {
  let widthPx = parseLengthToPx(rawWidth, exToPx)
  let heightPx = parseLengthToPx(rawHeight, exToPx)
  const vb = parseViewBoxSize(viewBox)
  if (widthPx === null && heightPx !== null && vb) {
    widthPx = heightPx * (vb.width / vb.height)
  } else if (heightPx === null && widthPx !== null && vb) {
    heightPx = widthPx * (vb.height / vb.width)
  } else if (widthPx === null && heightPx === null && vb) {
    widthPx = Math.max(1, vb.width / 40)
    heightPx = Math.max(1, vb.height / 40)
  }
  return {
    width: Math.max(1, Math.round((widthPx ?? 120) * 100) / 100),
    height: Math.max(1, Math.round((heightPx ?? 40) * 100) / 100),
  }
}

function rewriteRootSvg(svg, width, height, color) {
  return svg.replace(/<svg\b([^>]*)>/i, (_full, rawAttrs) => {
    let attrs = rawAttrs
      .replace(/\s+width\s*=\s*(['"]).*?\1/gi, '')
      .replace(/\s+height\s*=\s*(['"]).*?\1/gi, '')
      .replace(/\s+style\s*=\s*(['"]).*?\1/gi, '')
    if (!/\sxmlns\s*=/i.test(attrs)) attrs += ` xmlns="${SVG_XMLNS}"`
    if (!/\scolor\s*=/i.test(attrs)) attrs += ` color="${color}"`
    return `<svg${attrs} width="${width}px" height="${height}px">`
  })
}

/**
 * 将 LaTeX 公式编译为 draw-web 兼容的纯矢量 SVG DataURL 与像素尺寸。
 */
export function compileLatexToSvg(rawLatex, options = {}) {
  const latex = typeof rawLatex === 'string' ? rawLatex.trim() : ''
  if (!latex) {
    throw new Error('LaTeX 公式不能为空')
  }
  const display = options.display !== undefined ? Boolean(options.display) : true
  const exToPx =
    typeof options.exToPx === 'number' && Number.isFinite(options.exToPx) && options.exToPx > 0
      ? options.exToPx
      : DEFAULT_EX_TO_PX
  const color = typeof options.color === 'string' && options.color.trim() ? options.color.trim() : DEFAULT_COLOR

  const { doc, adaptor } = getMathJax()
  const container = doc.convert(latex, { display })
  const svgNodes = adaptor.tags(container, 'svg')
  const svgNode = svgNodes[0] ?? adaptor.firstChild(container)
  if (!svgNode || adaptor.kind(svgNode) !== 'svg') {
    throw new Error('LaTeX 未能生成有效 SVG')
  }
  const rawSvg = adaptor.outerHTML(svgNode)
  const rawWidth = String(adaptor.getAttribute(svgNode, 'width') ?? '')
  const rawHeight = String(adaptor.getAttribute(svgNode, 'height') ?? '')
  const viewBox = String(adaptor.getAttribute(svgNode, 'viewBox') ?? '')
  const { width, height } = resolveDimensions(rawWidth, rawHeight, viewBox, exToPx)
  const svg = rewriteRootSvg(rawSvg, width, height, color)
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`

  return {
    latex,
    svg,
    dataUrl,
    width,
    height,
    mimeType: 'image/svg+xml',
  }
}
