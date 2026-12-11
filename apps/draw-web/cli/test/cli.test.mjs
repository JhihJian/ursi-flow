import assert from 'node:assert/strict'
import http from 'node:http'
import { describe, it } from 'node:test'
import { createDrawClient, resolveBaseUrl } from '../src/client.mjs'
import { normalizeAndValidateScene } from '../src/scene.mjs'

describe('scene normalizeAndValidateScene', () => {
  it('自动补全元素默认字段、容器居中文本与双向 boundElements', () => {
    const input = {
      elements: [
        { id: 'box1', type: 'rectangle', x: 100, y: 100, width: 200, height: 80 },
        { id: 'lbl1', type: 'text', containerId: 'box1', text: 'Query' },
        { id: 'box2', type: 'rectangle', x: 400, y: 100, width: 200, height: 80 },
        {
          id: 'arr1',
          type: 'arrow',
          x: 300,
          y: 140,
          points: [[0, 0], [100, 0]],
          startBinding: { elementId: 'box1', focus: 0, gap: 4 },
          endBinding: { elementId: 'box2', focus: 0, gap: 4 },
        },
      ],
    }

    const res = normalizeAndValidateScene(input)
    assert.equal(res.errors.length, 0)
    assert.equal(res.elementCount, 4)
    const box1 = res.scene.elements.find((e) => e.id === 'box1')
    const box2 = res.scene.elements.find((e) => e.id === 'box2')
    const lbl1 = res.scene.elements.find((e) => e.id === 'lbl1')
    assert.equal(box1.roughness, 1)
    assert.equal(lbl1.textAlign, 'center')
    assert.ok(lbl1.x > box1.x && lbl1.x < box1.x + box1.width)
    assert.deepEqual(
      box1.boundElements.map((b) => b.id).sort(),
      ['arr1', 'lbl1'],
    )
    assert.deepEqual(box2.boundElements, [{ id: 'arr1', type: 'arrow' }])
  })

  it('校验不存在的 containerId 与重复 id', () => {
    const res = normalizeAndValidateScene({
      elements: [
        { id: 'a', type: 'rectangle', x: 0, y: 0 },
        { id: 'a', type: 'ellipse', x: 10, y: 10 },
        { id: 't', type: 'text', containerId: 'missing', text: 'oops' },
      ],
    })
    assert.equal(res.errors.length, 2)
  })

  it('编译 type=formula 为 draw-web 兼容的矢量 image 元素与 files 条目', () => {
    const res = normalizeAndValidateScene({
      elements: [
        {
          id: 'eq1',
          type: 'formula',
          x: 100,
          y: 100,
          latex: '\\frac{QK^\\top}{\\sqrt{d_k}}',
          exToPx: 10,
        },
      ],
    })
    assert.equal(res.errors.length, 0)
    assert.equal(res.elementCount, 1)
    const el = res.scene.elements[0]
    assert.equal(el.type, 'image')
    assert.equal(el.customData.latex, '\\frac{QK^\\top}{\\sqrt{d_k}}')
    assert.ok(el.fileId && res.scene.files[el.fileId])
    assert.equal(res.scene.files[el.fileId].mimeType, 'image/svg+xml')
    assert.ok(res.scene.files[el.fileId].dataURL.startsWith('data:image/svg+xml;base64,'))
  })

  it('非法或空 LaTeX 公式在校验阶段报错拦截', () => {
    const res = normalizeAndValidateScene({
      elements: [{ id: 'bad_eq', type: 'formula', x: 0, y: 0, latex: '\\frac{1}{' }],
    })
    assert.equal(res.errors.length, 1)
  })
})

describe('draw HTTP client', () => {
  it('自动探测 /api/draw-web 前缀并完成集合与画布请求', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/api/draw-web/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, dbPath: '/tmp/draw.db' }))
        return
      }
      if (req.url === '/api/draw-web/collections' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ collections: [{ id: 'col_1', name: '未分组', boardCount: 1 }] }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const rootUrl = `http://127.0.0.1:${addr.port}`

    try {
      const resolved = await resolveBaseUrl(rootUrl)
      assert.equal(resolved, `${rootUrl}/api/draw-web`)
      const client = createDrawClient(resolved)
      const cols = await client.listCollections()
      assert.equal(cols.length, 1)
      assert.equal(cols[0].name, '未分组')
    } finally {
      server.close()
    }
  })
})
