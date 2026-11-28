// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { parentOf, parse } from '@ursi/location'
import type { DirListing } from '@ursi/location/listing'
import { DirCompleter } from './dir-completer'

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
  if (target.includes('://')) return target
  if (target === '~') return 'file:///home/u'
  if (target.startsWith('~/')) return `file:///home/u${target.slice(1)}`
  return `file://${target}`
}

/** 键是请求目标；首屏用 `~` 简写，之后组件以服务端回包里的规范位置为基底，键就是 URI。 */
const TREE: Record<string, string[]> = {
  '~': ['work', 'docs'],
  'file:///home/u/work/': ['repo'],
  '/data': ['dev', 'tmp'],
  'file:///data/dev/': ['api', 'web'],
  'ssh://nm105/': ['srv'],
}

const DEVICES = [{ device: 'nm105' }, { device: 'nuc' }]

function inputOf(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[aria-label="目录路径"]')
  if (!(input instanceof HTMLInputElement)) throw new Error('没有输入框')
  return input
}

function rowNames(container: HTMLElement): Array<string | undefined> {
  return Array.from(container.querySelectorAll('.dp-completer-row')).map(
    (row) => row.querySelector('.dp-completer-name')?.textContent ?? undefined,
  )
}

function rowOf(container: HTMLElement, name: string): HTMLElement {
  const row = Array.from(container.querySelectorAll<HTMLElement>('.dp-completer-row')).find(
    (candidate) => candidate.querySelector('.dp-completer-name')?.textContent === name,
  )
  if (!row) throw new Error(`没有名为 ${name} 的行`)
  return row
}

function activeName(container: HTMLElement): string {
  return container.querySelector('.dp-completer-row--active')?.textContent ?? ''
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
  // 进入目录后输入框写的是服务端规范化过的位置，`~` 不再出现在输入框里。
  expect(input.value).toBe('file:///home/u/work/')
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
  expect(input.value).toBe('file:///data/dev/')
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
  expect(input.value).toBe('file:///home/u/work/')
  expect(picked).toEqual([])

  // 双击：单击被取消，直接选中该位置。
  fireEvent.change(input, { target: { value: '~' } })
  await waitFor(() => expect(rowNames(container)).toEqual(['work', 'docs']))
  fireEvent.click(rowOf(container, 'docs'))
  fireEvent.doubleClick(rowOf(container, 'docs'))
  // 选中给的是规范 URI，调用方不用自己展开 `~`。
  expect(picked).toEqual(['file:///home/u/docs/'])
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

/** 左栏设备名（按显示顺序）。 */
function deviceNames(container: HTMLElement): Array<string | undefined> {
  return Array.from(container.querySelectorAll('.dp-completer-device .dp-completer-name')).map(
    (node) => node.textContent ?? undefined,
  )
}

function searchOf(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[aria-label="检索设备"]')
  if (!(input instanceof HTMLInputElement)) throw new Error('没有检索框')
  return input
}

test('左栏列出本机与全部设备，点一下切到那台设备的根', async () => {
  const { listDir, calls } = fakeListDir(TREE)
  const { container } = render(<DirCompleter listDir={listDir} devices={DEVICES} onPick={() => {}} />)

  // 本机固定第一项，之后是全部设备；不截断，不靠输入框过滤。
  expect(deviceNames(container)).toEqual(['本机', 'nm105', 'nuc'])
  await waitFor(() => expect(calls).toEqual(['~']))

  fireEvent.click(rowOfDevice(container, 'nm105'))
  expect(inputOf(container).value).toBe('ssh://nm105/')
  await waitFor(() => expect(calls).toEqual(['~', 'ssh://nm105/']))
  expect(container.querySelector('.dp-completer-device.is-active .dp-completer-name')?.textContent).toBe('nm105')

  fireEvent.click(rowOfDevice(container, '本机'))
  // 本机用 `~/` 简写起手，与 initial 一致；清单回来后再进入就以规范 URI 为基底。
  expect(inputOf(container).value).toBe('~/')
})

test('没有登记设备时不出左栏，单栏占满', () => {
  const { listDir } = fakeListDir(TREE)
  const { container } = render(<DirCompleter listDir={listDir} onPick={() => {}} />)
  expect(container.querySelector('.dp-completer-devices')).toBeNull()
  expect(container.querySelector('.dp-completer-body--single')).not.toBeNull()
  expect(container.querySelector('input[aria-label="检索设备"]')).toBeNull()
})

test('左栏检索按名称或命令过滤，Enter 选中高亮项，Esc 清空检索', async () => {
  const { listDir } = fakeListDir(TREE)
  const commands: Record<string, string> = { nm105: 'ssh -p 10000 nm105', nuc: 'ssh nuc' }
  const { container } = render(
    <DirCompleter listDir={listDir} devices={DEVICES} deviceCommandOf={(device) => commands[device]} onPick={() => {}} />,
  )

  // 按命令里的片段也能搜到：端口 10000 只在 nm105 上。
  fireEvent.change(searchOf(container), { target: { value: '10000' } })
  expect(deviceNames(container)).toEqual(['nm105'])

  fireEvent.change(searchOf(container), { target: { value: 'nu' } })
  expect(deviceNames(container)).toEqual(['nuc'])
  fireEvent.keyDown(searchOf(container), { key: 'Enter' })
  expect(inputOf(container).value).toBe('ssh://nuc/')
  // 选中后检索框清空，列表恢复完整。
  expect(searchOf(container).value).toBe('')
  expect(deviceNames(container)).toEqual(['本机', 'nm105', 'nuc'])
})

function rowOfDevice(container: HTMLElement, name: string): HTMLElement {
  const row = Array.from(container.querySelectorAll<HTMLElement>('.dp-completer-device')).find(
    (candidate) => candidate.querySelector('.dp-completer-name')?.textContent === name,
  )
  if (!row) throw new Error(`左栏没有名为 ${name} 的设备`)
  return row
}

/** 新建目录的注入桩：记录调用并按脚本决定成功还是失败。 */
function fakeCreateDir(fail: (target: string, name: string) => string | null = () => null): {
  createDir: (target: string, name: string) => Promise<void>
  calls: Array<{ target: string; name: string }>
} {
  const calls: Array<{ target: string; name: string }> = []
  const createDir = async (target: string, name: string): Promise<void> => {
    calls.push({ target, name })
    const reason = fail(target, name)
    if (reason) throw new Error(reason)
  }
  return { createDir, calls }
}

function createEntry(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[aria-label="新文件夹名称"]')
  if (!(input instanceof HTMLInputElement)) throw new Error('没有新建目录输入框')
  return input
}

function createEntryOrNull(container: HTMLElement): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>('input[aria-label="新文件夹名称"]')
}

function createButtonOf(container: HTMLElement, cls: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`.${cls}`)
  if (!(button instanceof HTMLButtonElement)) throw new Error(`没有 .${cls}`)
  return button
}

test('没注入 createDir 就不出新建入口', () => {
  const { listDir } = fakeListDir(TREE)
  const { container } = render(<DirCompleter listDir={listDir} onPick={() => {}} />)
  expect(container.querySelector('.dp-completer-new')).toBeNull()
})

test('新建文件夹：在当前位置建目录，成功后进入它', async () => {
  const { listDir, calls: listCalls } = fakeListDir(TREE)
  const { createDir, calls } = fakeCreateDir()
  const { container } = render(<DirCompleter listDir={listDir} createDir={createDir} onPick={() => {}} />)

  await waitFor(() => expect(rowNames(container)).toEqual(['work', 'docs']))
  fireEvent.click(container.querySelector<HTMLButtonElement>('.dp-completer-new')!)
  const nameInput = createEntry(container)
  expect(document.activeElement).toBe(nameInput)

  // 名称含 / 不能提交。
  fireEvent.change(nameInput, { target: { value: 'a/b' } })
  expect(createButtonOf(container, 'dp-completer-create-ok').disabled).toBe(true)

  fireEvent.change(nameInput, { target: { value: 'newbox' } })
  fireEvent.click(createButtonOf(container, 'dp-completer-create-ok'))
  expect(calls).toEqual([{ target: 'file:///home/u', name: 'newbox' }])
  // 成功后进入新目录：输入框换位并请求新目录的清单，表单收起。
  await waitFor(() => expect(inputOf(container).value).toBe('file:///home/u/newbox/'))
  await waitFor(() => expect(listCalls.length).toBe(2))
  await waitFor(() => expect(createEntryOrNull(container)).toBeNull())
})

test('新建失败就地显示，可重试；Esc 关闭表单', async () => {
  const { listDir } = fakeListDir(TREE)
  const { createDir } = fakeCreateDir((_target, name) => (name === 'bad' ? '已存在同名条目' : null))
  const { container } = render(<DirCompleter listDir={listDir} createDir={createDir} onPick={() => {}} />)

  await waitFor(() => expect(rowNames(container)).toEqual(['work', 'docs']))
  fireEvent.click(container.querySelector<HTMLButtonElement>('.dp-completer-new')!)
  fireEvent.change(createEntry(container), { target: { value: 'bad' } })
  fireEvent.click(createButtonOf(container, 'dp-completer-create-ok'))
  await waitFor(() => expect(container.querySelector('.dp-completer-error')?.textContent).toBe('已存在同名条目'))
  // 失败后表单仍在，改名重试。
  fireEvent.change(createEntry(container), { target: { value: 'good' } })
  fireEvent.click(createButtonOf(container, 'dp-completer-create-ok'))
  await waitFor(() => expect(createEntryOrNull(container)).toBeNull())
  expect(container.querySelector('.dp-completer-error')).toBeNull()

  // 再开再关：Esc 关闭表单。
  fireEvent.click(container.querySelector<HTMLButtonElement>('.dp-completer-new')!)
  fireEvent.keyDown(createEntry(container), { key: 'Escape' })
  expect(createEntryOrNull(container)).toBeNull()
})

test('底部按钮对当前输入提交，空输入与提交中禁用，error 就地显示', async () => {
  const { listDir } = fakeListDir(TREE)
  const picked: string[] = []
  const pick = (uri: string): void => {
    picked.push(uri)
  }
  const { container, rerender } = render(<DirCompleter listDir={listDir} onPick={pick} />)
  const input = inputOf(container)
  const submit = () => container.querySelector<HTMLButtonElement>('.dp-completer-submit')!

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
  expect(container.querySelector('.dp-completer-error')?.textContent).toBe('目录已在清单中')
})
