export type MermaidRenderResult =
  | { ok: true; svg: string }
  | { ok: false; error: string }

interface MermaidApi {
  initialize: (config: Record<string, unknown>) => void
  render: (id: string, text: string) => Promise<{ svg: string }>
}

let mermaidLoader: Promise<MermaidApi> | null = null
let renderCounter = 0

function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidLoader) {
    mermaidLoader = import('mermaid').then((mod) => {
      const api = mod.default as unknown as MermaidApi
      api.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'neutral',
        themeVariables: {
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif',
          fontSize: '13px',
        },
      })
      return api
    })
  }
  return mermaidLoader
}

/** 判断代码块语言标识是否为 mermaid。 */
export function isMermaidParams(params: unknown): boolean {
  if (typeof params !== 'string') return false
  return params.trim().split(/\s+/)[0]?.toLowerCase() === 'mermaid'
}

/** 异步将 Mermaid 源码（含 flowchart LR 等）渲染为 SVG；语法错误时返回可降级错误信息。 */
export async function renderMermaidToSvg(code: string): Promise<MermaidRenderResult> {
  const source = code.trim()
  if (!source) return { ok: false, error: '空图表' }
  const id = `ursi-mermaid-${++renderCounter}`
  try {
    const mermaid = await loadMermaid()
    const { svg } = await mermaid.render(id, source)
    return { ok: true, svg }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    // Mermaid 渲染失败时可能向 document.body 残留临时节点，这里主动清理。
    document.getElementById(`d${id}`)?.remove()
    document.getElementById(id)?.remove()
  }
}
