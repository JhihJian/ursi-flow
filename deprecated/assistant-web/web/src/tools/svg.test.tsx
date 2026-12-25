import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'
import { createBrowserTools, createDomBridge, createSvgGallery } from './index.ts'

afterEach(() => {
  cleanup()
})

const GOOD_SVG_V1 =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" width="100" height="50"><rect width="100" height="50" fill="#4a90d9"/></svg>'
const GOOD_SVG_V2 =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" width="100" height="50"><circle cx="50" cy="25" r="20" fill="#4a90d9"/></svg>'

describe('presentSvg 原语', () => {
  it('新图形自动分配 id 并成为 v1', async () => {
    const bridge = createDomBridge()
    const res = await bridge.presentSvg({ svg: GOOD_SVG_V1 })
    expect(res.ok).toBe(true)
    expect(res.version).toBe(1)
    expect(res.totalVersions).toBe(1)
    expect(res.artifactId).toMatch(/^svg-\d+$/)
    expect(res.width).toBe(100)
    expect(res.height).toBe(50)
    bridge.dispose()
  })

  it('同一 id 重复调用产生递增版本链，内容相互独立', async () => {
    const gallery = createSvgGallery()
    const bridge = createDomBridge({ svgGallery: gallery })

    const v1 = await bridge.presentSvg({ svg: GOOD_SVG_V1, id: 'login-flow', title: '登录流程' })
    const v2 = await bridge.presentSvg({
      svg: GOOD_SVG_V2,
      id: 'login-flow',
      title: '登录流程',
      note: '改为圆形节点',
    })

    expect(v1.version).toBe(1)
    expect(v2.version).toBe(2)
    expect(v2.totalVersions).toBe(2)

    const history = gallery.get('login-flow')
    expect(history).toHaveLength(2)
    expect(history[0].svg).toContain('<rect')
    expect(history[1].svg).toContain('<circle')
    expect(history[1].note).toBe('改为圆形节点')
    expect(gallery.list()).toEqual([
      { artifactId: 'login-flow', latestVersion: 2, count: 2 },
    ])
    bridge.dispose()
  })

  it('校验非法 SVG、非 svg 根元素与非法 id，返回结构化错误码', async () => {
    const bridge = createDomBridge()

    await expect(
      bridge.presentSvg({ svg: '<svg><unclosed' }),
    ).rejects.toMatchObject({ code: 'INVALID_SVG' })
    await expect(
      bridge.presentSvg({ svg: '<div>not svg</div>' }),
    ).rejects.toMatchObject({ code: 'INVALID_SVG' })
    await expect(bridge.presentSvg({ svg: '   ' })).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    })
    await expect(
      bridge.presentSvg({ svg: GOOD_SVG_V1, id: '!!!' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' })

    bridge.dispose()
  })

  it('subscribe 通知每次新版本，clear 清空版本库', async () => {
    const gallery = createSvgGallery()
    const seen: string[] = []
    gallery.subscribe((a) => seen.push(`${a.artifactId}#${a.version}`))

    const bridge = createDomBridge({ svgGallery: gallery })
    await bridge.presentSvg({ svg: GOOD_SVG_V1, id: 'a' })
    await bridge.presentSvg({ svg: GOOD_SVG_V2, id: 'a' })
    await bridge.presentSvg({ svg: GOOD_SVG_V1, id: 'b' })

    expect(seen).toEqual(['a#1', 'a#2', 'b#1'])

    gallery.clear()
    expect(gallery.list()).toEqual([])
    bridge.dispose()
  })
})

describe('createBrowserTools present_svg 工具', () => {
  it('透传 svg/id/title/note 并返回结构化结果', async () => {
    const gallery = createSvgGallery()
    const bridge = createDomBridge({ svgGallery: gallery })
    const tools = createBrowserTools(bridge)
    const tool = tools.find((t) => t.name === 'present_svg')
    expect(tool).toBeDefined()

    const result = (await tool!.execute(
      't1',
      {
        svg: GOOD_SVG_V1,
        id: 'arch-overview',
        title: '架构总览',
      },
      new AbortController().signal,
    )) as { ok: boolean; artifactId: string; version: number }

    expect(result.ok).toBe(true)
    expect(result.artifactId).toBe('arch-overview')
    expect(gallery.latest('arch-overview')?.title).toBe('架构总览')
    bridge.dispose()
  })

  it('工具数从 8 变为 9', async () => {
    const bridge = createDomBridge()
    expect(createBrowserTools(bridge)).toHaveLength(9)
    bridge.dispose()
  })
})

describe('SvgGallery 裁剪', () => {
  it('超出上限时裁掉最旧版本', async () => {
    const gallery = createSvgGallery(3)
    const bridge = createDomBridge({ svgGallery: gallery })
    for (let i = 0; i < 5; i++) {
      await bridge.presentSvg({ svg: GOOD_SVG_V1, id: 'x', note: `第${i}版` })
    }
    const history = gallery.get('x')
    expect(history).toHaveLength(3)
    expect(history.map((v) => v.version)).toEqual([3, 4, 5])
    bridge.dispose()
  })
})

describe('archiveSvgToolResults 上下文归档', () => {
  it('只归档超出保留窗口的旧版本，非 SVG 消息原样保留', async () => {
    const { archiveSvgToolResults } = await import('./index.ts')
    const gallery = createSvgGallery()
    const getHistory = (id: string) => gallery.get(id)
    const bridge = createDomBridge({ svgGallery: gallery })
    for (let i = 0; i < 4; i++) {
      await bridge.presentSvg({ svg: GOOD_SVG_V1, id: 'flow', note: `第${i}版` })
    }
    expect(getHistory('flow')).toHaveLength(4)

    const messages = [
      { role: 'user', content: '画一张流程图' },
      { role: 'assistant', content: '' },
      { role: 'toolResult', toolName: 'present_svg', content: JSON.stringify({ ok: true, artifactId: 'flow', version: 1 }) },
      { role: 'user', content: '把圆角改大' },
      { role: 'toolResult', toolName: 'present_svg', content: JSON.stringify({ ok: true, artifactId: 'flow', version: 2 }) },
      { role: 'toolResult', toolName: 'snapshot', content: '{"text":"..."}' },
      { role: 'toolResult', toolName: 'present_svg', content: JSON.stringify({ ok: true, artifactId: 'flow', version: 3 }) },
      { role: 'toolResult', toolName: 'present_svg', content: JSON.stringify({ ok: true, artifactId: 'flow', version: 4 }) },
    ]

    const out = archiveSvgToolResults(messages, 2)
    expect(out[0].content).toBe('画一张流程图')
    expect(out[2].content).toContain('[已归档]')
    expect(out[2].content).toContain('v1')
    expect(out[4].content).toContain('[已归档]')
    expect(JSON.parse(out[6].content).version).toBe(3)
    expect(JSON.parse(out[7].content).version).toBe(4)
    expect(out[5].toolName).toBe('snapshot')
    bridge.dispose()
  })
})
