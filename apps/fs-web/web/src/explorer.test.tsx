// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ApiClientError, WorkspaceApi, makeKey, type EntryDto, type WorkspaceInfo } from './api.ts'
import { FileExplorer } from './explorer.tsx'
import { useGitStore } from './git-store.ts'
import { resolveSelectedLocationUri, useTreeStore } from './tree-store.ts'

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeRect(width: number, height: number): DOMRect {
  return {
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    width,
    height,
    right: width,
    bottom: height,
    toJSON: () => ({}),
  }
}

function createMockApi(initialWorkspaces: WorkspaceInfo[], initialTree: Record<string, EntryDto[]>) {
  const tree = new Map<string, EntryDto[]>(Object.entries(initialTree))

  const api = {
    baseUrl: '/api/fs-web',
    workspaces: vi.fn(async () => initialWorkspaces),
    list: vi.fn(async (workspaceId: string, path: string[]) => {
      const key = makeKey(workspaceId, path)
      return { entries: tree.get(key) ?? [] }
    }),
    write: vi.fn(async (workspaceId: string, path: string[], _content: string) => {
      const parentKey = makeKey(workspaceId, path.slice(0, -1))
      const name = path[path.length - 1]!
      const list = tree.get(parentKey) ?? []
      if (list.some((item) => item.name === name)) {
        throw new ApiClientError('conflict', 409, `文件已存在：${name}`)
      }
      tree.set(parentKey, [...list, { name, type: 'file', size: 0, mtime: 100 }])
      return { mtime: 100 }
    }),
    upload: vi.fn(async (workspaceId: string, path: string[], content: Blob | ArrayBuffer | Uint8Array) => {
      const parentKey = makeKey(workspaceId, path.slice(0, -1))
      const name = path[path.length - 1]!
      const list = tree.get(parentKey) ?? []
      if (list.some((item) => item.name === name)) {
        throw new ApiClientError('conflict', 409, `文件已存在：${name}`)
      }
      const size = content instanceof Blob ? content.size : content.byteLength
      tree.set(parentKey, [...list, { name, type: 'file', size, mtime: 200 }])
      return { mtime: 200 }
    }),
    mkdir: vi.fn(async (workspaceId: string, path: string[]) => {
      const parentKey = makeKey(workspaceId, path.slice(0, -1))
      const name = path[path.length - 1]!
      const list = tree.get(parentKey) ?? []
      const entry: EntryDto = { name, type: 'dir', size: 0, mtime: 100 }
      tree.set(parentKey, [...list, entry])
      tree.set(makeKey(workspaceId, path), [])
      return entry
    }),
    rename: vi.fn(async (workspaceId: string, path: string[], newName: string) => {
      const parentKey = makeKey(workspaceId, path.slice(0, -1))
      const oldName = path[path.length - 1]!
      const list = tree.get(parentKey) ?? []
      const updated = list.map((item) => (item.name === oldName ? { ...item, name: newName } : item))
      tree.set(parentKey, updated)
      return updated.find((item) => item.name === newName)!
    }),
    gitStatus: vi.fn(async () => ({
      isRepo: true,
      root: '/tmp/proj-a',
      branch: 'main',
      ahead: 0,
      behind: 0,
      latestCommitTitle: 'feat: 最新提交',
      changes: [],
      ignored: [['dist']],
      additions: 0,
      deletions: 0,
    })),
    gitLog: vi.fn(async () => ({
      isRepo: true,
      commits: [
        {
          hash: 'abcdef1234567890',
          shortHash: 'abcdef1',
          author: 'Alice',
          date: '2026-12-11T10:00:00+08:00',
          subject: 'feat: 最新提交',
          body: '补充详细说明第一行\n补充详细说明第二行',
        },
      ],
    })),
  }

  return api as unknown as WorkspaceApi & {
    write: ReturnType<typeof vi.fn>
    upload: ReturnType<typeof vi.fn>
    mkdir: ReturnType<typeof vi.fn>
    rename: ReturnType<typeof vi.fn>
  }
}

describe('FileExplorer 界面集成测试', () => {
  const workspaces: WorkspaceInfo[] = [
    {
      id: 'ws-a',
      label: 'proj-a',
      root: 'file:///tmp/proj-a',
      provider: 'file',
      ready: true,
    },
    {
      id: 'ws-b',
      label: 'proj-b',
      root: 'ssh://nm105/srv/proj-b',
      provider: 'ssh',
      ready: true,
    },
  ]

  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', MockResizeObserver)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('wsx-explorer')) return makeRect(420, 600)
      if (this.classList.contains('wsx-tree')) return makeRect(260, 480)
      return makeRect(200, 24)
    })
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 480 })
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 260 })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 480 })
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 260 })

    window.localStorage.clear()
    useGitStore.getState().reset()
    useTreeStore.setState({
      workspaces: [],
      workspaceError: undefined,
      activeWorkspaceId: null,
      dirs: {},
      openDirs: [],
      selectedDirKey: null,
      lastError: null,
      panelVisible: true,
      dock: 'left',
      followTarget: null,
      followLoading: false,
      followError: null,
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('右键目录行新建文件：内联输入保持焦点，回车创建并打开新文件', async () => {
    const rootA = makeKey('ws-a', [])
    const srcKey = makeKey('ws-a', ['src'])
    const api = createMockApi(workspaces, {
      [rootA]: [
        { name: 'src', type: 'dir', size: 0, mtime: 1 },
        { name: 'README.md', type: 'file', size: 10, mtime: 1 },
      ],
      [srcKey]: [],
    })
    const onOpenFile = vi.fn()

    render(
      <FileExplorer
        api={api}
        onOpenFile={onOpenFile}
        onFileDeleted={vi.fn()}
        onWorkspaceRemoved={vi.fn()}
      />,
    )

    const srcRow = await screen.findByRole('button', { name: /src/ })
    srcRow.focus()
    fireEvent.contextMenu(srcRow, { clientX: 50, clientY: 50 })

    const newFileItem = await screen.findByRole('menuitem', { name: '新建文件' })
    fireEvent.click(newFileItem)

    const input = await screen.findByPlaceholderText('在「src」下新建文件')
    expect(document.activeElement).toBe(input)

    fireEvent.change(input, { target: { value: 'index.ts' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    const expectedKey = makeKey('ws-a', ['src', 'index.ts'])
    await waitFor(() => {
      expect(api.write).toHaveBeenCalledWith('ws-a', ['src', 'index.ts'], '', { overwrite: false })
      expect(onOpenFile).toHaveBeenCalledWith(expectedKey)
    })
    expect(screen.queryByPlaceholderText('在「src」下新建文件')).toBeNull()
    expect(await screen.findByRole('button', { name: /index\.ts/ })).toBeTruthy()
  })

  it('右键文件行与空白区新建文件分别落在父目录与当前选中目录', async () => {
    const rootA = makeKey('ws-a', [])
    const api = createMockApi(workspaces, {
      [rootA]: [{ name: 'README.md', type: 'file', size: 10, mtime: 1 }],
    })
    const onOpenFile = vi.fn()

    const { container } = render(
      <FileExplorer
        api={api}
        onOpenFile={onOpenFile}
        onFileDeleted={vi.fn()}
        onWorkspaceRemoved={vi.fn()}
      />,
    )

    // 1. 右键文件行 -> 在其父目录（根）下创建
    const fileRow = await screen.findByRole('button', { name: /README\.md/ })
    fireEvent.contextMenu(fileRow, { clientX: 40, clientY: 40 })
    fireEvent.click(await screen.findByRole('menuitem', { name: '新建文件' }))

    const inputFromRow = await screen.findByPlaceholderText('在「proj-a」下新建文件')
    fireEvent.change(inputFromRow, { target: { value: 'notes.md' } })
    fireEvent.click(screen.getByRole('button', { name: '确定' }))

    await waitFor(() => {
      expect(api.write).toHaveBeenCalledWith('ws-a', ['notes.md'], '', { overwrite: false })
    })

    // 2. 右键空白区域 -> 在当前目录（根）下创建
    const treeEl = container.querySelector('.wsx-tree')!
    fireEvent.contextMenu(treeEl, { clientX: 60, clientY: 200 })
    fireEvent.click(await screen.findByRole('menuitem', { name: '新建文件' }))

    const inputFromBlank = await screen.findByPlaceholderText('在「proj-a」下新建文件')
    fireEvent.change(inputFromBlank, { target: { value: 'todo.txt' } })
    fireEvent.keyDown(inputFromBlank, { key: 'Enter' })

    await waitFor(() => {
      expect(api.write).toHaveBeenCalledWith('ws-a', ['todo.txt'], '', { overwrite: false })
    })
  })

  it('新建文件重名失败时保留输入条并展示错误，改名后可重试成功', async () => {
    const rootA = makeKey('ws-a', [])
    const api = createMockApi(workspaces, {
      [rootA]: [{ name: 'README.md', type: 'file', size: 10, mtime: 1 }],
    })
    const onOpenFile = vi.fn()

    const { container } = render(
      <FileExplorer
        api={api}
        onOpenFile={onOpenFile}
        onFileDeleted={vi.fn()}
        onWorkspaceRemoved={vi.fn()}
      />,
    )

    await waitFor(() => expect(container.querySelector('.wsx-tree')).not.toBeNull())
    const treeEl = container.querySelector('.wsx-tree') as HTMLElement
    const rootRow = await within(treeEl).findByRole('button', { name: 'proj-a' })
    fireEvent.contextMenu(rootRow, { clientX: 30, clientY: 30 })
    fireEvent.click(await screen.findByRole('menuitem', { name: '新建文件' }))

    const input = await screen.findByPlaceholderText('在「proj-a」下新建文件')
    fireEvent.change(input, { target: { value: 'README.md' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(await screen.findByText(/文件已存在：README\.md/)).toBeTruthy()
    expect(screen.getByPlaceholderText('在「proj-a」下新建文件')).toBeTruthy()
    expect(onOpenFile).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'GUIDE.md' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => {
      expect(onOpenFile).toHaveBeenCalledWith(makeKey('ws-a', ['GUIDE.md']))
    })
  })

  it('右键重命名与新建目录：输入框保持焦点并能正常提交', async () => {
    const rootA = makeKey('ws-a', [])
    const api = createMockApi(workspaces, {
      [rootA]: [{ name: 'old.txt', type: 'file', size: 10, mtime: 1 }],
    })

    const { container } = render(
      <FileExplorer
        api={api}
        onOpenFile={vi.fn()}
        onFileDeleted={vi.fn()}
        onWorkspaceRemoved={vi.fn()}
      />,
    )

    // 重命名
    await waitFor(() => expect(container.querySelector('.wsx-tree')).not.toBeNull())
    const treeEl = container.querySelector('.wsx-tree') as HTMLElement
    const fileRow = await within(treeEl).findByRole('button', { name: /old\.txt/ })
    fileRow.focus()
    fireEvent.contextMenu(fileRow, { clientX: 40, clientY: 40 })
    fireEvent.click(await screen.findByRole('menuitem', { name: '重命名' }))

    const renameInput = await screen.findByDisplayValue('old.txt')
    expect(document.activeElement).toBe(renameInput)
    fireEvent.change(renameInput, { target: { value: 'renamed.txt' } })
    fireEvent.keyDown(renameInput, { key: 'Enter' })

    await waitFor(() => {
      expect(api.rename).toHaveBeenCalledWith('ws-a', ['old.txt'], 'renamed.txt')
    })

    // 新建目录
    const rootRow = await within(treeEl).findByRole('button', { name: 'proj-a' })
    fireEvent.contextMenu(rootRow, { clientX: 30, clientY: 30 })
    fireEvent.click(await screen.findByRole('menuitem', { name: '新建目录' }))

    const dirInput = await screen.findByPlaceholderText('在「proj-a」下新建目录')
    expect(document.activeElement).toBe(dirInput)
    fireEvent.change(dirInput, { target: { value: 'docs' } })
    fireEvent.keyDown(dirInput, { key: 'Enter' })

    await waitFor(() => {
      expect(api.mkdir).toHaveBeenCalledWith('ws-a', ['docs'])
    })
  })

  it('只有目录与设备面板切换影响全局位置上下文，文件树内选中不影响', async () => {
    const rootA = makeKey('ws-a', [])
    const subA = makeKey('ws-a', ['src'])
    const rootB = makeKey('ws-b', [])
    const api = createMockApi(workspaces, {
      [rootA]: [
        { name: 'src', type: 'dir', size: 0, mtime: 1 },
        { name: 'README.md', type: 'file', size: 10, mtime: 1 },
      ],
      [subA]: [],
      [rootB]: [{ name: 'app.ts', type: 'file', size: 5, mtime: 1 }],
    })

    const observed: Array<string | null> = []
    let lastUri = resolveSelectedLocationUri(useTreeStore.getState())
    const unsubscribe = useTreeStore.subscribe((state) => {
      const nextUri = resolveSelectedLocationUri(state)
      if (nextUri !== lastUri) {
        lastUri = nextUri
        observed.push(nextUri)
      }
    })

    const { container } = render(
      <FileExplorer
        api={api}
        onOpenFile={vi.fn()}
        onFileDeleted={vi.fn()}
        onWorkspaceRemoved={vi.fn()}
      />,
    )

    // 初始激活目录 proj-a 推入全局上下文
    await waitFor(() => {
      expect(resolveSelectedLocationUri(useTreeStore.getState())).toBe('file:///tmp/proj-a')
    })

    // 在文件树侧面板点击子目录和文件，不应影响全局上下文
    const treeEl = container.querySelector('.wsx-tree') as HTMLElement
    const srcRow = await within(treeEl).findByRole('button', { name: /src/ })
    await act(async () => {
      fireEvent.click(srcRow)
    })
    expect(useTreeStore.getState().selectedDirKey).toBe(subA)
    expect(resolveSelectedLocationUri(useTreeStore.getState())).toBe('file:///tmp/proj-a')

    const readmeRow = await within(treeEl).findByRole('button', { name: /README\.md/ })
    await act(async () => {
      fireEvent.click(readmeRow)
    })
    expect(resolveSelectedLocationUri(useTreeStore.getState())).toBe('file:///tmp/proj-a')

    // 在目录和设备选中面板切换到 proj-b，应更新全局上下文为 ssh://nm105/srv/proj-b
    const wsListEl = container.querySelector('.wsx-wslist') as HTMLElement
    const wsB = await within(wsListEl).findByRole('button', { name: /proj-b/ })
    await act(async () => {
      fireEvent.click(wsB)
    })
    expect(resolveSelectedLocationUri(useTreeStore.getState())).toBe('ssh://nm105/srv/proj-b')
    expect(observed).toEqual(['file:///tmp/proj-a', 'ssh://nm105/srv/proj-b'])

    unsubscribe()
  })

  it('git 忽略目录带淡显类，点击提交标题可查看 commit 历史与完整提交信息', async () => {
    const rootA = makeKey('ws-a', [])
    const distKey = makeKey('ws-a', ['dist'])
    const api = createMockApi(workspaces, {
      [rootA]: [
        { name: 'dist', type: 'dir', size: 0, mtime: 1 },
        { name: 'README.md', type: 'file', size: 10, mtime: 1 },
      ],
      [distKey]: [],
    })

    const { container } = render(
      <FileExplorer
        api={api}
        onOpenFile={vi.fn()}
        onFileDeleted={vi.fn()}
        onWorkspaceRemoved={vi.fn()}
      />,
    )

    await waitFor(() => expect(container.querySelector('.wsx-tree')).not.toBeNull())
    const treeEl = container.querySelector('.wsx-tree') as HTMLElement
    const distBtn = await within(treeEl).findByRole('button', { name: /dist/ })
    expect(distBtn.closest('.wsx-tree-row')?.classList.contains('wsx-tree-row--ignored')).toBe(true)

    const commitTitleBtn = await screen.findByRole('button', { name: 'feat: 最新提交' })
    fireEvent.click(commitTitleBtn)

    expect(await screen.findByText('提交历史（1 条）')).toBeTruthy()
    const popoverRow = await screen.findByRole('button', { name: /feat: 最新提交.*abcdef1/ })
    fireEvent.click(popoverRow)

    expect(await screen.findByText('Alice')).toBeTruthy()
    expect(await screen.findByText(/补充详细说明第一行/)).toBeTruthy()
  })

  it('拖拽文件到目录行、文件行和空白区分别上传到对应目录，并能展示同名冲突错误', async () => {
    const rootA = makeKey('ws-a', [])
    const srcKey = makeKey('ws-a', ['src'])
    const api = createMockApi(workspaces, {
      [rootA]: [
        { name: 'src', type: 'dir', size: 0, mtime: 1 },
        { name: 'README.md', type: 'file', size: 10, mtime: 1 },
      ],
      [srcKey]: [],
    })

    const { container } = render(
      <FileExplorer
        api={api}
        onOpenFile={vi.fn()}
        onFileDeleted={vi.fn()}
        onWorkspaceRemoved={vi.fn()}
      />,
    )

    await waitFor(() => expect(container.querySelector('.wsx-tree')).not.toBeNull())
    const treeEl = container.querySelector('.wsx-tree') as HTMLElement
    const srcBtn = await within(treeEl).findByRole('button', { name: /src/ })
    const srcRow = srcBtn.closest('.wsx-tree-row') as HTMLElement

    // 1. 拖到子目录行 -> 提示高亮并上传到 src/
    const file1 = new File(['hello'], 'a.txt', { type: 'text/plain' })
    fireEvent.dragEnter(treeEl, { dataTransfer: { types: ['Files'], files: [file1] } })
    fireEvent.dragOver(srcRow, { dataTransfer: { types: ['Files'], files: [file1] } })
    expect(await screen.findByText('释放以上传到「src」')).toBeTruthy()
    expect(srcRow.classList.contains('wsx-tree-row--drop-target')).toBe(true)

    fireEvent.drop(srcRow, { dataTransfer: { types: ['Files'], files: [file1] } })
    await waitFor(() => {
      expect(api.upload).toHaveBeenCalledWith('ws-a', ['src', 'a.txt'], file1, { overwrite: false })
      expect(screen.getByRole('button', { name: /a\.txt/ })).toBeTruthy()
    })

    // 2. 拖到文件行 -> 上传到其父目录（根目录）
    const readmeBtn = await within(treeEl).findByRole('button', { name: /README\.md/ })
    const readmeRow = readmeBtn.closest('.wsx-tree-row') as HTMLElement
    const file2 = new File(['world'], 'b.txt', { type: 'text/plain' })
    fireEvent.drop(readmeRow, { dataTransfer: { types: ['Files'], files: [file2] } })
    await waitFor(() => {
      expect(api.upload).toHaveBeenCalledWith('ws-a', ['b.txt'], file2, { overwrite: false })
      expect(screen.getByRole('button', { name: /b\.txt/ })).toBeTruthy()
    })

    // 3. 同名文件冲突 -> 错误条展示失败原因
    const dupFile = new File(['dup'], 'README.md', { type: 'text/plain' })
    fireEvent.drop(treeEl, { dataTransfer: { types: ['Files'], files: [dupFile] } })
    expect(await screen.findByText(/上传失败：.*README\.md：文件已存在：README\.md/s)).toBeTruthy()
  })
})
