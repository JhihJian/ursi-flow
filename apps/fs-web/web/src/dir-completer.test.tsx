// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { parentOf, parse } from '@ursi/location'
import type { DirListing } from '@ursi/location/listing'
import { DirCompleter } from './dir-completer.tsx'

afterEach(() => {
  cleanup()
})

/** 位置 + 子目录名 → 清单；`location` 与 `parent` 交给位置契约推导，测试不自己拼路径。 */
function listingOf(uri: string, names: string[]): DirListing {
  const location = parse(uri)
  return { location, parent: parentOf(location), entries: names.map((name) => ({ name })) }
}

/**
 * 一棵固定目录树。没登记的目录返回空清单：测试只关心请求了哪些目录，
 * 以及界面上出现了哪些行，不关心路径真的存在。
 */
function fakeListDir(tree: Record<string, string[]>): {
  listDir: (target: string) => Promise<DirListing>
  calls: string[]
} {
  const calls: string[] = []
  const listDir = async (target: string): Promise<DirListing> => {
    calls.push(target)
    return listingOf(uriOfTarget(target), tree[target] ?? [])
  }
  return { listDir, calls }
}

/** 请求目标是本机简写时换算成 URI：`~/x` 落在 home 下。 */
function uriOfTarget(target: string): string {
  if (target.startsWith('ssh://')) return target
  if (target === '~') return 'file:///home/u'
  if (target.startsWith('~/')) return `file:///home/u${target.slice(1)}`
  return `file://${target}`
}

const TREE: Record<string, string[]> = {
  '~': ['work', 'docs'],
  '~/work/': ['repo'],
  '/data': ['dev', 'tmp'],
  '/data/dev': ['api', 'web'],
  'ssh://nm105/': ['srv'],
}

const DEVICES = [{ device: 'nm105' }, { device: 'nuc' }]

function inputOf(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector('input')
  if (!(input instanceof HTMLInputElement)) throw new Error('没有输入框')
  return input
}

function rowNames(container: HTMLElement): Array<string | undefined> {
  return Array.from(container.querySelectorAll('.wsx-completer-row')).map(
    (row) => row.querySelector('.wsx-completer-name')?.textContent ?? undefined,
  )
}

function rowOf(container: HTMLElement, name: string): HTMLElement {
  const row = Array.from(container.querySelectorAll<HTMLElement>('.wsx-completer-row')).find(
    (candidate) => candidate.querySelector('.wsx-completer-name')?.textContent === name,
  )
  if (!row) throw new Error(`没有名为 ${name} 的行`)
  return row
}

function activeName(container: HTMLElement): string {
  return container.querySelector('.wsx-completer-row--active')?.textContent ?? ''
}

/** 等防抖窗口过去，并让 React 把期间的状态更新刷掉。 */
async function settle(ms = 320): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

test('挂载时输入 `~` 并全选，只请求一次根目录', async () => {
  const { listDir, calls } = fakeListDir(TREE)
  const { container } = render(<DirCompleter listDir={listDir} onPick={() => {}} />)
  const input = inputOf(container)

  expect(input.value).toBe('~')
  expect(document.activeElement).toBe(input)
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, 1])

  await waitFor(() => expect(rowNames(container)).toEqual(['work', 'docs']))
  await settle()
  expect(calls).toEqual(['~'])
})

test('目录没变时只本地过滤，不重发请求', async () => {
  const { listDir, calls } = fakeListDir(TREE)
  const { container } = render(<DirCompleter listDir={listDir} onPick={() => {}} />)
  const input = inputOf(container)

  await waitFor(() => expect(calls).toEqual(['~']))

  fireEvent.change(input, { target: { value: '/data/de' } })
  await waitFor(() => expect(calls).toEqual(['~', '/data']))
  await waitFor(() => expect(rowNames(container)).toEqual(['dev']))

  // 过滤文字再变，目录还是 /data：不发新请求，只重算列表。
  fireEvent.change(input, { target: { value: '/data/dev' } })
  await settle()
  expect(calls).toEqual(['~', '/data'])
  expect(rowNames(container)).toEqual(['dev'])
})

test('↑↓ 移高亮，回车进入高亮目录', async () => {
  const { listDir, calls } = fakeListDir(TREE)
  const { container } = render(<DirCompleter listDir={listDir} onPick={() => {}} />)
  const input = inputOf(container)

  await waitFor(() => expect(calls).toEqual(['~']))

  fireEvent.keyDown(input, { key: 'ArrowDown' })
  expect(activeName(container)).toBe('work')
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  expect(activeName(container)).toBe('docs')
  fireEvent.keyDown(input, { key: 'ArrowUp' })
  expect(activeName(container)).toBe('work')

  fireEvent.keyDown(input, { key: 'Enter' })
  expect(input.value).toBe('~/work/')
  await waitFor(() => expect(rowNames(container)).toEqual(['repo']))
})

test('Tab 补全唯一命中', async () => {
  const { listDir, calls } = fakeListDir(TREE)
  const { container } = render(<DirCompleter listDir={listDir} onPick={() => {}} />)
  const input = inputOf(container)

  await waitFor(() => expect(calls).toEqual(['~']))
  fireEvent.change(input, { target: { value: '/data/de' } })
  await waitFor(() => expect(rowNames(container)).toEqual(['dev']))

  fireEvent.keyDown(input, { key: 'Tab' })
  expect(input.value).toBe('/data/dev/')
})

test('单击行进入目录，双击行直接选中', async () => {
  const { listDir } = fakeListDir(TREE)
  const picked: string[] = []
  const { container } = render(<DirCompleter listDir={listDir} onPick={(uri) => picked.push(uri)} />)
  const input = inputOf(container)

  await waitFor(() => expect(rowNames(container)).toEqual(['work', 'docs']))

  // 单击先等一小会儿才进入，留出双击的窗口。
  fireEvent.click(rowOf(container, 'work'))
  await settle(300)
  expect(input.value).toBe('~/work/')
  expect(picked).toEqual([])

  // 双击：单击被取消，直接选中该位置。
  fireEvent.change(input, { target: { value: '~' } })
  await waitFor(() => expect(rowNames(container)).toEqual(['work', 'docs']))
  fireEvent.click(rowOf(container, 'docs'))
  fireEvent.doubleClick(rowOf(container, 'docs'))
  expect(picked).toEqual(['~/docs/'])
  await settle(300)
  expect(input.value).toBe('~')
})

test('Esc 先清过滤，没有过滤了才取消', async () => {
  const { listDir, calls } = fakeListDir(TREE)
  const onCancel = vi.fn()
  const { container } = render(<DirCompleter listDir={listDir} onPick={() => {}} onCancel={onCancel} />)
  const input = inputOf(container)

  await waitFor(() => expect(calls).toEqual(['~']))
  fireEvent.change(input, { target: { value: '/data/de' } })
  await waitFor(() => expect(calls).toEqual(['~', '/data']))

  fireEvent.keyDown(input, { key: 'Escape' })
  expect(input.value).toBe('/data/')
  expect(onCancel).not.toHaveBeenCalled()

  fireEvent.keyDown(input, { key: 'Escape' })
  expect(onCancel).toHaveBeenCalledTimes(1)
})

test('请求竞态只认最后一次回包', async () => {
  const pending: Array<{ dir: string; resolve: (listing: DirListing) => void }> = []
  const listDir = (target: string): Promise<DirListing> =>
    new Promise((resolve) => {
      pending.push({ dir: target, resolve })
    })
  const { container } = render(<DirCompleter listDir={listDir} onPick={() => {}} />)
  const input = inputOf(container)
  const requested = () => pending.map((item) => item.dir)

  await waitFor(() => expect(requested()).toEqual(['~']))

  // 输入以斜杠结尾，前缀为空：列表就是该目录的全部子项。
  fireEvent.change(input, { target: { value: '/srv/one/' } })
  await waitFor(() => expect(requested()).toEqual(['~', '/srv/one/']))
  fireEvent.change(input, { target: { value: '/srv/two/' } })
  await waitFor(() => expect(requested()).toEqual(['~', '/srv/one/', '/srv/two/']))

  // 后发先回、先发后回：界面只认最后一次请求的目录。
  await act(async () => {
    pending[2]!.resolve(listingOf('file:///srv/two', ['from-two']))
  })
  await act(async () => {
    pending[1]!.resolve(listingOf('file:///srv/one', ['from-one']))
  })
  expect(rowNames(container)).toEqual(['from-two'])
})

test('ssh:// 阶段按前缀联想设备，选中补成 ssh://设备/', async () => {
  const { listDir, calls } = fakeListDir(TREE)
  const { container } = render(<DirCompleter listDir={listDir} devices={DEVICES} onPick={() => {}} />)
  const input = inputOf(container)

  await waitFor(() => expect(calls).toEqual(['~']))

  // 半截设备名不发请求，直接按设备清单过滤。
  fireEvent.change(input, { target: { value: 'ssh://nm' } })
  await settle(60)
  expect(calls).toEqual(['~'])
  expect(rowNames(container)).toEqual(['nm105'])

  fireEvent.keyDown(input, { key: 'Tab' })
  expect(input.value).toBe('ssh://nm105/')
  await waitFor(() => expect(rowNames(container)).toEqual(['srv']))
})

test('底部按钮对当前输入提交，空输入与提交中禁用，error 就地显示', async () => {
  const { listDir } = fakeListDir(TREE)
  const picked: string[] = []
  const pick = (uri: string): void => {
    picked.push(uri)
  }
  const { container, rerender } = render(<DirCompleter listDir={listDir} onPick={pick} />)
  const input = inputOf(container)
  const submit = () => container.querySelector<HTMLButtonElement>('.wsx-completer-submit')!

  fireEvent.click(submit())
  expect(picked).toEqual(['~'])

  fireEvent.change(input, { target: { value: '' } })
  expect(submit().disabled).toBe(true)
  fireEvent.change(input, { target: { value: '~/work' } })
  fireEvent.click(submit())
  expect(picked).toEqual(['~', '~/work'])

  rerender(<DirCompleter listDir={listDir} onPick={pick} pending />)
  expect(submit().disabled).toBe(true)

  rerender(<DirCompleter listDir={listDir} onPick={pick} error="目录已在清单中" />)
  expect(container.querySelector('.wsx-completer-error')?.textContent).toBe('目录已在清单中')
})
