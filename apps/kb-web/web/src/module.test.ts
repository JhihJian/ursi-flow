import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  countCardWords,
  countInlineWords,
  parseDraftSelectionId,
  SAMPLE_SVG_TEMPLATE,
  sanitizeSvgMarkup,
  toDraftSelectionId,
} from './card-utils'
import { createKbModule, KB_ENTRY_KIND } from './module'

const HERE = path.dirname(fileURLToPath(import.meta.url))

describe('kb-web 卡片盒工具与模块契约', () => {
  it('混合字数统计严格豁免内联 SVG，并准确统计中日韩单字与英文/数字词元', () => {
    expect(countInlineWords('虚拟地址映射反查')).toBe(8)
    expect(countInlineWords('FakeIP无状态反查')).toBe(6)
    expect(countInlineWords('透明代理DNS防污染机制超长标题')).toBeGreaterThan(9)

    const prose =
      '在透明代理网关中，客户端发起域名解析请求时，控制面可立即返回保留网段 198.18.0.0/15 内的虚拟地址并建立双向映射表。'
    const baseCount = countCardWords(prose)
    expect(baseCount.svgCount).toBe(0)
    expect(baseCount.hasUnclosedSvg).toBe(false)

    const withSvg = `${prose}\n\n${SAMPLE_SVG_TEMPLATE}`
    const svgStats = countCardWords(withSvg)
    expect(svgStats.svgCount).toBe(1)
    expect(svgStats.hasUnclosedSvg).toBe(false)
    // 内嵌整张 SVG 不增加任何正文字数统计
    expect(svgStats.total).toBe(baseCount.total)

    const withTwoSvgs = `${prose}\n${SAMPLE_SVG_TEMPLATE}\n${SAMPLE_SVG_TEMPLATE}`
    expect(countCardWords(withTwoSvgs).svgCount).toBe(2)

    const unclosed = `${prose}\n<svg viewBox="0 0 10 10"><rect width="5" height="5"/>`
    expect(countCardWords(unclosed).hasUnclosedSvg).toBe(true)
  })

  it('安全清洗内联 SVG，移除脚本、foreignObject 与内联事件属性', () => {
    const dirty = `<svg onload="alert(1)" viewBox="0 0 100 40"><script>evil()</script><a href="javascript:xss()"><text onclick="steal()">节点A</text></a></svg>`
    const clean = sanitizeSvgMarkup(dirty)
    expect(clean).not.toContain('<script')
    expect(clean).not.toContain('onload=')
    expect(clean).not.toContain('onclick=')
    expect(clean).not.toContain('javascript:')
    expect(clean).toContain('<text>节点A</text>')
  })

  it('草稿选中标识编解码对称且不污染正式卡片编号', () => {
    const sel = toDraftSelectionId('draft_12ab34cd')
    expect(sel).toBe('draft:draft_12ab34cd')
    expect(parseDraftSelectionId(sel)).toBe('draft_12ab34cd')
    expect(parseDraftSelectionId('42')).toBeNull()
    expect(parseDraftSelectionId('S3')).toBeNull()
  })

  it('导出符合 MODULE-CONTRACT 规范的 WorkspaceModule 与样式作用域', () => {
    const mod = createKbModule({ apiBaseUrl: '/api/kb-web' })
    expect(mod.id).toBe('kb')
    expect(mod.title).toBe('知识库')
    expect(mod.context.kind).toBe(KB_ENTRY_KIND)
    expect(typeof mod.commands.openCard).toBe('function')
    expect(typeof mod.commands.openEntry).toBe('function')
    expect(typeof mod.commands.search).toBe('function')
    expect(typeof mod.commands.query).toBe('function')
    expect(typeof mod.commands.getForest).toBe('function')
    expect(typeof mod.commands.getCard).toBe('function')
    expect(mod.actions?.map((a) => a.id)).toEqual([
      'kb.approve',
      'kb.copy-markdown',
      'kb.open-in-files',
      'kb.delete-card',
    ])

    const css = readFileSync(path.join(HERE, 'module.css'), 'utf8')
    const strippedComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(strippedComments).not.toMatch(/(?:^|\n)\s*(?:html|body|:root|#root)\b/)
    expect(strippedComments).not.toContain('position: fixed')
  })
})
