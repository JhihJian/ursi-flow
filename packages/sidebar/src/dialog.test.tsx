// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { Dialog, type DialogProps } from './dialog'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

/** 默认带一个输入框和一个按钮：面板内就有多个可聚焦元素，方便验焦点循环。 */
function mount(props: Partial<DialogProps> = {}) {
  const onClose = vi.fn()
  const view = render(
    <Dialog open title="重命名" onClose={onClose} {...props}>
      <input aria-label="名称" />
      <button type="button">确定</button>
    </Dialog>,
  )
  return { onClose, ...view }
}

const panelOf = () => document.body.querySelector<HTMLElement>('.sb-dialog')
const backdropOf = () => document.body.querySelector<HTMLElement>('.sb-dialog-backdrop')

test('open 为 false 时什么都不渲染', () => {
  const { container } = mount({ open: false })
  expect(container.childElementCount).toBe(0)
  expect(document.body.querySelector('.sb-dialog')).toBeNull()
})

test('open 为 true 时 portal 到 document.body，带 role=dialog 与 aria', () => {
  const { container } = mount()
  // 组件自己的位置（render 容器）里没有节点，全部进了 body 下的 portal。
  expect(container.childElementCount).toBe(0)
  const panel = panelOf()!
  expect(panel).not.toBeNull()
  expect(panel.getAttribute('role')).toBe('dialog')
  expect(panel.getAttribute('aria-modal')).toBe('true')
  expect(panel.getAttribute('aria-label')).toBe('重命名')
  expect(panel.style.width).toBe('420px')
  expect(panel.querySelector('.sb-dialog-title')!.textContent).toBe('重命名')
  expect(panel.querySelector<HTMLElement>('.sb-dialog-body')!.textContent).toContain('确定')
  expect(panel.getAttribute('tabindex')).toBe('-1')
})

test('width 可覆盖默认宽度', () => {
  mount({ width: 640 })
  expect(panelOf()!.style.width).toBe('640px')
})

test('点关闭按钮触发 onClose', () => {
  const { onClose } = mount()
  fireEvent.click(panelOf()!.querySelector('[aria-label="关闭"]')!)
  expect(onClose).toHaveBeenCalledTimes(1)
})

test('Esc 触发 onClose', () => {
  const { onClose } = mount()
  fireEvent.keyDown(window, { key: 'a' })
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(onClose).toHaveBeenCalledTimes(1)
})

test('点遮罩触发 onClose，点面板内不触发', () => {
  const { onClose } = mount()
  fireEvent.click(panelOf()!)
  fireEvent.click(panelOf()!.querySelector('.sb-dialog-body')!)
  fireEvent.click(panelOf()!.querySelector('input')!)
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.click(backdropOf()!)
  expect(onClose).toHaveBeenCalledTimes(1)
})

test('关闭后监听被移除，Esc 不再触发 onClose', () => {
  const { onClose, rerender } = mount()
  rerender(
    <Dialog open={false} title="重命名" onClose={onClose}>
      <input aria-label="名称" />
    </Dialog>,
  )
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(onClose).not.toHaveBeenCalled()
})

test('打开时焦点进面板内第一个可聚焦元素（标题行的关闭按钮）', () => {
  mount()
  expect(document.activeElement).toBe(panelOf()!.querySelector('[aria-label="关闭"]'))
})

test('关闭后焦点还给打开前的元素，再次打开重记一次', () => {
  const opener = document.createElement('button')
  opener.textContent = '打开'
  document.body.appendChild(opener)
  opener.focus()

  const onClose = vi.fn()
  const view = render(
    <Dialog open title="重命名" onClose={onClose}>
      <input aria-label="名称" />
    </Dialog>,
  )
  expect(document.activeElement).not.toBe(opener)

  view.rerender(
    <Dialog open={false} title="重命名" onClose={onClose}>
      <input aria-label="名称" />
    </Dialog>,
  )
  expect(document.activeElement).toBe(opener)

  // 第二次打开时焦点在别的元素上，归还目标要跟着换。
  const other = document.createElement('button')
  other.textContent = '另一个'
  document.body.appendChild(other)
  other.focus()
  view.rerender(
    <Dialog open title="重命名" onClose={onClose}>
      <input aria-label="名称" />
    </Dialog>,
  )
  view.rerender(
    <Dialog open={false} title="重命名" onClose={onClose}>
      <input aria-label="名称" />
    </Dialog>,
  )
  expect(document.activeElement).toBe(other)
})

test('Tab 不跑出面板：最后一项 Tab 回第一项，第一项 Shift+Tab 到最后一项', () => {
  mount()
  const panel = panelOf()!
  const items = Array.from(panel.querySelectorAll<HTMLElement>('button, input'))
  const first = items[0]!
  const last = items[items.length - 1]!

  last.focus()
  fireEvent.keyDown(last, { key: 'Tab' })
  expect(document.activeElement).toBe(first)

  fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
  expect(document.activeElement).toBe(last)

  // 中间项不拦，交回浏览器默认行为。
  const middle = items[1]!
  middle.focus()
  fireEvent.keyDown(middle, { key: 'Tab' })
  expect(document.activeElement).toBe(middle)
})
