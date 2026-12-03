import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { createBrowserTools, createDomBridge, ToolBridgeError } from './index.ts'

afterEach(() => {
  cleanup()
})

function ControlledFormFixture() {
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState('standalone')
  const [submitted, setSubmitted] = useState<string | null>(null)
  const [showExtra, setShowExtra] = useState(true)

  return (
    <main aria-label="测试工作区">
      <form
        aria-label="卡片表单"
        onSubmit={(e) => {
          e.preventDefault()
          setSubmitted(`${kind}:${title}`)
        }}
      >
        <label htmlFor="f-kind">归属</label>
        <select id="f-kind" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="standalone">独立</option>
          <option value="adjacent">相邻</option>
        </select>

        <label htmlFor="f-title">标题</label>
        <input
          id="f-title"
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />

        <button type="submit">提交</button>
      </form>

      {showExtra ? (
        <button type="button" onClick={() => setShowExtra(false)}>
          一次性按钮
        </button>
      ) : null}

      {submitted ? <div role="status">{submitted}</div> : null}
    </main>
  )
}

describe('DomBridge & BrowserTools', () => {
  it('caches clean snapshots, updates React controlled state via fill, and detects STALE_REF', async () => {
    render(<ControlledFormFixture />)
    const bridge = createDomBridge({
      dispatchers: {
        navigate: async (args) => ({ navigatedTo: args.module }),
      },
    })

    const snap1 = await bridge.snapshot()
    const snap2 = await bridge.snapshot()
    // 未发生 DOM 变更时命中缓存，version 不递增
    expect(snap2.version).toBe(snap1.version)
    expect(snap1.text).toContain('combobox "归属"')
    expect(snap1.text).toContain('textbox "标题"')
    expect(snap1.text).toContain('button "提交"')

    const matches = await bridge.find({ role: 'textbox', name: '标题' })
    expect(matches).toHaveLength(1)
    const titleRef = matches[0].ref

    const kindMatch = await bridge.find({ role: 'combobox', name: '归属' })
    const kindRead = await bridge.read(kindMatch[0].ref)
    expect(kindRead.options?.map((o) => o.value)).toEqual(['standalone', 'adjacent'])

    await bridge.fill(kindMatch[0].ref, 'adjacent')
    await bridge.fill(titleRef, 'TLB 预取')

    const submitMatch = await bridge.find({ role: 'button', name: '提交' })
    await bridge.click(submitMatch[0].ref)

    await bridge.wait({ role: 'status', text: 'adjacent:TLB 预取', timeoutMs: 1000 })

    // 点击一次性按钮使其卸载，再使用旧 ref 必须返回 STALE_REF
    const onceMatch = await bridge.find({ role: 'button', name: '一次性按钮' })
    await bridge.click(onceMatch[0].ref)
    await expect(bridge.click(onceMatch[0].ref)).rejects.toMatchObject({
      code: 'STALE_REF',
    })

    // dispatch 白名单校验
    await expect(bridge.dispatch('navigate', { module: 'kb-web' })).resolves.toEqual({
      navigatedTo: 'kb-web',
    })
    await expect(bridge.dispatch('eval_js', {})).rejects.toBeInstanceOf(ToolBridgeError)

    const tools = createBrowserTools(bridge)
    expect(tools).toHaveLength(8)

    bridge.dispose()
  })

  it('truncates large sibling lists per maxItemsPerGroup', async () => {
    render(
      <ul aria-label="大列表">
        {Array.from({ length: 12 }, (_, i) => (
          <li key={i}>
            <button type="button">项 {i}</button>
          </li>
        ))}
      </ul>,
    )
    const bridge = createDomBridge({ defaultMaxItemsPerGroup: 5 })
    const snap = await bridge.snapshot()
    expect(snap.text).toContain('... 还有 7 项（请用 find 检索）')
    bridge.dispose()
  })
})
