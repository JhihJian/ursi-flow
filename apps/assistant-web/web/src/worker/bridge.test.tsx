import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { Agent, type StreamFn } from '../core/index.ts'
import { createBrowserTools, createDomBridge } from '../tools/index.ts'
import { attachDomBridgeHost, createRemoteDomBridge } from './index.ts'

afterEach(() => {
  cleanup()
})

function MiniNotePage() {
  const [note, setNote] = useState('')
  const [saved, setSaved] = useState('')
  return (
    <main aria-label="笔记页">
      <label htmlFor="note-input">笔记内容</label>
      <input
        id="note-input"
        type="text"
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      <button type="button" onClick={() => setSaved(note)}>
        保存笔记
      </button>
      {saved ? <p role="status">已保存:{saved}</p> : null}
    </main>
  )
}

describe('Worker <-> Main MessageChannel integration', () => {
  it('drives a React controlled page across MessageChannel via Agent + BrowserTools', async () => {
    render(<MiniNotePage />)

    const channel = new MessageChannel()
    const domBridge = createDomBridge()
    const detachHost = attachDomBridgeHost(channel.port2, domBridge)
    const remoteBridge = createRemoteDomBridge(channel.port1)
    channel.port1.start()
    channel.port2.start()

    let step = 0
    const scriptedStream: StreamFn = async function* (req) {
      step += 1
      if (step === 1) {
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c1', name: 'snapshot', args: {} }],
            stopReason: 'tool_calls',
            timestamp: 1,
          },
        }
        return
      }
      if (step === 2) {
        const snapMsg = req.messages[req.messages.length - 1]
        const text =
          snapMsg.role === 'toolResult'
            ? (JSON.parse(snapMsg.content) as { text: string }).text
            : ''
        // 从快照文本中提取 textbox 的 ref
        const inputRef = text.match(/textbox "笔记内容" \[ref=(r\d+)\]/)?.[1] ?? ''
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'c2', name: 'fill', args: { ref: inputRef, value: 'Worker 写入测试' } },
            ],
            stopReason: 'tool_calls',
            timestamp: 2,
          },
        }
        return
      }
      if (step === 3) {
        const snapMsg = req.messages.find(
          (m) => m.role === 'toolResult' && m.toolName === 'snapshot',
        )
        const text =
          snapMsg?.role === 'toolResult'
            ? (JSON.parse(snapMsg.content) as { text: string }).text
            : ''
        const btnRef = text.match(/button "保存笔记" \[ref=(r\d+)\]/)?.[1] ?? ''
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c3', name: 'click', args: { ref: btnRef } }],
            stopReason: 'tool_calls',
            timestamp: 3,
          },
        }
        return
      }
      yield {
        type: 'done',
        message: {
          role: 'assistant',
          content: '已在页面中填写并保存笔记',
          stopReason: 'stop',
          timestamp: 3,
        },
      }
    }

    const agent = new Agent({
      tools: createBrowserTools(remoteBridge),
      streamFn: scriptedStream,
      batchIntervalMs: 0,
    })

    const messages = await agent.prompt('帮我记一条笔记')
    expect(messages[messages.length - 1]).toMatchObject({
      role: 'assistant',
      content: '已在页面中填写并保存笔记',
    })
    expect(screen.getByRole('status').textContent).toBe('已保存:Worker 写入测试')

    remoteBridge.dispose()
    detachHost()
    domBridge.dispose()
    channel.port1.close()
    channel.port2.close()
  })
})
