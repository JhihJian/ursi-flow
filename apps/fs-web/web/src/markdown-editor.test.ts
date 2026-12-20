// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { renderTexToSvg } from './latex.ts'
import { isMermaidParams } from './mermaid.ts'
import { createEditorView, parser, serializer } from './markdown-editor.ts'

describe('renderTexToSvg', () => {
  it('将合法 LaTeX 公式离线渲染为 SVG，空输入或语法错误时返回可降级错误', () => {
    const inline = renderTexToSvg('E = mc^2', false)
    expect(inline.ok).toBe(true)
    if (inline.ok) expect(inline.svg).toContain('<svg')

    const block = renderTexToSvg('\\frac{a}{b}', true)
    expect(block.ok).toBe(true)
    if (block.ok) expect(block.svg).toContain('<svg')

    const empty = renderTexToSvg('   ', false)
    expect(empty.ok).toBe(false)

    const invalid = renderTexToSvg('\\frac{1', false)
    expect(invalid.ok).toBe(false)
  })
})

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

  it('在编辑器视图中将 LaTeX 公式渲染为 SVG 节点', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const view = createEditorView(host, {
      value: '质能方程 $E=mc^2$\n\n$$\nx^2 + y^2 = z^2\n$$',
      onChange: () => {},
    })

    expect(host.querySelector('.wsx-md-math-inline svg')).not.toBeNull()
    expect(host.querySelector('.wsx-md-math-block svg')).not.toBeNull()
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
