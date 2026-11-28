// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { copyText } from '../src/copy-text'

/** jsdom 没有异步剪贴板与 execCommand，用可编程的假件补上。 */
interface FakeClipboard {
  writeText: (text: string) => Promise<void>
}

function installClipboard(writeText?: (text: string) => Promise<void>): void {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true })
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: writeText ? { writeText } : undefined,
  })
}

function markInsecure(): void {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
}

/** jsdom 没有 execCommand，直接定义一个可断言的假件。 */
function stubExecCommand(result: boolean): ReturnType<typeof vi.fn> {
  const execCommand = vi.fn(() => result)
  Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand })
  return execCommand
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.textContent = ''
})

beforeEach(() => {
  markInsecure()
})

test('安全上下文走 navigator.clipboard.writeText', async () => {
  const writeText = vi.fn(async () => {})
  installClipboard(writeText as FakeClipboard['writeText'])
  await copyText('hello')
  expect(writeText).toHaveBeenCalledWith('hello')
})

test('非安全上下文退回文本域：选中隐藏文本域并 execCommand 复制', async () => {
  markInsecure()
  const execCommand = stubExecCommand(true)
  await copyText('会话 id')
  expect(execCommand).toHaveBeenCalledWith('copy')
  // 文本域用完即删，页面上不留元素。
  expect(document.body.querySelector('textarea')).toBeNull()
})

test('非安全上下文 execCommand 返回 false 时 reject', async () => {
  markInsecure()
  stubExecCommand(false)
  await expect(copyText('x')).rejects.toThrow('浏览器未允许写入剪贴板')
  expect(document.body.querySelector('textarea')).toBeNull()
})

test('安全上下文但 clipboard 为 undefined 时也走文本域兜底', async () => {
  installClipboard(undefined)
  const execCommand = stubExecCommand(true)
  await copyText('fallback')
  expect(execCommand).toHaveBeenCalledWith('copy')
})

test('安全上下文 writeText 被拒时异常原样抛出，不吞错误', async () => {
  installClipboard(async () => {
    throw new Error('NotAllowedError')
  })
  await expect(copyText('x')).rejects.toThrow('NotAllowedError')
})
