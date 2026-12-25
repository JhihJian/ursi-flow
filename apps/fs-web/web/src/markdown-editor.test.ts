// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { renderTexToSvg } from './latex.ts'
import { isMermaidParams } from './mermaid.ts'
import { createEditorView, parser, resolveMarkdownImageSrc, serializer } from './markdown-editor.ts'

describe('renderTexToSvg', () => {
  it('将合法 LaTeX 公式离线渲染为 SVG，空输入或语法错误时返回可降级错误', async () => {
    const inline = await renderTexToSvg('E = mc^2', false)
    expect(inline.ok).toBe(true)
    if (inline.ok) expect(inline.svg).toContain('<svg')

    const block = await renderTexToSvg('\\frac{a}{b}', true)
    expect(block.ok).toBe(true)
    if (block.ok) expect(block.svg).toContain('<svg')

    const empty = await renderTexToSvg('   ', false)
    expect(empty.ok).toBe(false)

    const invalid = await renderTexToSvg('\\frac{1', false)
    expect(invalid.ok).toBe(false)
  })
})

async function waitForSvg(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error('等待异步 LaTeX SVG 渲染超时')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('markdown-editor LaTeX 与表格', () => {
  it('支持行内公式、块级公式与 GFM 表格的解析与序列化往返', () => {
    const md = [
      '行内公式 $E=mc^2$ 测试。',
      '',
      '$$',
      '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}',
      '$$',
      '',
      '| 名称 | 值 |',
      '| --- | --- |',
      '| alpha | 1 |',
    ].join('\n')

    const doc = parser.parse(md)
    const out = serializer.serialize(doc)
    expect(out).toContain('$E=mc^2$')
    expect(out).toContain('$$\n\\sum_{i=1}^n i = \\frac{n(n+1)}{2}\n$$')
    expect(out).toContain('| 名称    | 值   |')
    expect(out).toContain('| alpha | 1   |')
  })

  it('在编辑器视图中将 LaTeX 公式渲染为 SVG 节点', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const view = createEditorView(host, {
      value: '质能方程 $E=mc^2$\n\n$$\nx^2 + y^2 = z^2\n$$',
      onChange: () => {},
    })

    await waitForSvg(
      () =>
        host.querySelector('.wsx-md-math-inline svg') !== null &&
        host.querySelector('.wsx-md-math-block svg') !== null,
    )
    expect(host.querySelector('.wsx-md-math-inline svg')).not.toBeNull()
    expect(host.querySelector('.wsx-md-math-block svg')).not.toBeNull()
    view.destroy()
    host.remove()
  })

  it('列表项和段落后紧跟（无空行）的块级公式也能中断段落并渲染', async () => {
    const md = [
      '1. **输入字母表收敛**：',
      '   $$',
      '   \\Sigma = \\mathrm{Inst}(\\mathit{origin}, \\mathit{dedup\\_id}?) \\mid \\mathrm{ToolRes}(\\mathit{call\\_id}, \\mathit{outcome})',
      '   $$',
      '2. **单行块公式**：',
      '   $$ a + b = c $$',
      '3. **选择性接收**：',
      '   $$',
      '   \\mathrm{next}(s, q) = \\begin{cases} q[0] & s = \\mathrm{Idle} \\end{cases}',
      '   $$',
      '   后续说明文本。',
    ].join('\n')

    const doc = parser.parse(md)
    const out = serializer.serialize(doc)
    expect(out).toContain('\\Sigma = \\mathrm{Inst}')
    expect(out).toContain('a + b = c')
    expect(out).toContain('\\mathrm{next}(s, q)')

    const host = document.createElement('div')
    document.body.appendChild(host)
    const view = createEditorView(host, {
      value: md,
      onChange: () => {},
    })

    await waitForSvg(() => host.querySelectorAll('.wsx-md-math-block svg').length === 3)
    const blocks = host.querySelectorAll('.wsx-md-math-block svg')
    expect(blocks).toHaveLength(3)
    expect(host.querySelectorAll('.wsx-md-math-error')).toHaveLength(0)
    view.destroy()
    host.remove()
  })
})

describe('markdown-editor Mermaid 代码块', () => {
  it('正确识别 mermaid 语言标识并保留 flowchart LR 往返序列化', () => {
    expect(isMermaidParams('mermaid')).toBe(true)
    expect(isMermaidParams('MERMAID title="flow"')).toBe(true)
    expect(isMermaidParams('typescript')).toBe(false)
    expect(isMermaidParams('')).toBe(false)

    const md = [
      '```mermaid',
      'flowchart LR',
      '  A[开始] --> B[结束]',
      '```',
    ].join('\n')

    const doc = parser.parse(md)
    const out = serializer.serialize(doc)
    expect(out).toContain('```mermaid')
    expect(out).toContain('flowchart LR')
    expect(out).toContain('A[开始] --> B[结束]')
  })

  it('在编辑器视图中将 mermaid 代码块挂载为图表节点且普通代码块保持 pre/code', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const view = createEditorView(host, {
      value: [
        '```mermaid',
        'flowchart LR',
        '  A --> B',
        '```',
        '',
        '```ts',
        'const x = 1',
        '```',
      ].join('\n'),
      onChange: () => {},
    })

    expect(host.querySelector('.wsx-md-mermaid-block')).not.toBeNull()
    expect(host.querySelector('pre[data-params="ts"] > code')?.textContent).toBe('const x = 1')
    view.destroy()
    host.remove()
  })
})

describe('markdown-editor 图片与 SVG 链接渲染', () => {
  const resolveAsset = (segments: string[]) =>
    `/api/fs-web/raw/ws1/${segments.map((s) => encodeURIComponent(s)).join('/')}`

  it('按文档目录解析相对路径、根相对路径与 URL 编码，保留 query/hash 与外链', () => {
    expect(resolveMarkdownImageSrc('./arch.svg', ['docs'], resolveAsset))
      .toBe('/api/fs-web/raw/ws1/docs/arch.svg')
    expect(resolveMarkdownImageSrc('diagram.svg', ['docs', 'sub'], resolveAsset))
      .toBe('/api/fs-web/raw/ws1/docs/sub/diagram.svg')
    expect(resolveMarkdownImageSrc('../assets/架构%20图.svg?v=1#top', ['docs', 'sub'], resolveAsset))
      .toBe('/api/fs-web/raw/ws1/docs/assets/%E6%9E%B6%E6%9E%84%20%E5%9B%BE.svg?v=1#top')
    expect(resolveMarkdownImageSrc('/images/root.svg', ['docs'], resolveAsset))
      .toBe('/api/fs-web/raw/ws1/images/root.svg')
    expect(resolveMarkdownImageSrc('https://example.com/a.svg', ['docs'], resolveAsset))
      .toBe('https://example.com/a.svg')
    expect(resolveMarkdownImageSrc('data:image/svg+xml;utf8,<svg/>', ['docs'], resolveAsset))
      .toBe('data:image/svg+xml;utf8,<svg/>')
    expect(resolveMarkdownImageSrc('../../escape.svg', ['docs'], resolveAsset))
      .toBe('../../escape.svg')
  })

  it('在编辑器视图中渲染相对 SVG 图片链接并在序列化时保留原始路径', () => {
    const md = '![系统架构](./arch.svg "架构图")'
    const doc = parser.parse(md)
    expect(serializer.serialize(doc)).toBe(md)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const view = createEditorView(host, {
      value: md,
      onChange: () => {},
      baseDir: ['docs'],
      resolveImageUrl: resolveAsset,
    })

    const img = host.querySelector('.wsx-md-image img') as HTMLImageElement | null
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe('/api/fs-web/raw/ws1/docs/arch.svg')
    expect(img?.getAttribute('alt')).toBe('系统架构')
    expect(img?.getAttribute('title')).toBe('架构图')

    img?.dispatchEvent(new Event('error'))
    const err = host.querySelector('.wsx-md-image-error')
    expect(err?.textContent).toBe('图片加载失败：系统架构')

    view.destroy()
    host.remove()
  })
})
