// @vitest-environment jsdom
import { useEffect } from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

/**
 * 项目里没有 @testing-library/react-hooks：一个够用的 renderHook。
 * 状态更新包在 act 里、由调用方负责；返回的 result 引用每次渲染后更新。
 */
export function renderHook<T>(render: () => T): {
  result: { current: T }
  rerender: () => void
  unmount: () => void
} {
  const container = document.createElement('div')
  const result: { current: T } = { current: undefined as unknown as T }
  function Probe() {
    result.current = render()
    return null
  }
  const root = createRoot(container)
  act(() => root.render(<Probe />))
  return {
    result,
    rerender: () => act(() => root.render(<Probe />)),
    unmount: () => act(() => root.unmount()),
  }
}

void useEffect
