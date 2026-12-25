// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { WorkspaceApi, makeKey } from './api.ts'
import { useEditorStore, injectEditorApi } from './editor-store.ts'
import { FileView } from './file-view.tsx'
import { useGitStore } from './git-store.ts'
import { useTreeStore } from './tree-store.ts'

describe('FileView', () => {
  const api = new WorkspaceApi('/api/fs-web')

  beforeEach(() => {
    useTreeStore.setState({
      api,
      workspaces: [{ id: 'ws1', label: 'repo', provider: 'file', root: 'file:///repo', ready: true }],
    })
    useGitStore.setState({ snapshot: null })
    useEditorStore.setState({ editors: {}, openOrder: [], activeFileKey: null })
  })

  afterEach(() => {
    cleanup()
  })

  it('renders close button and tab bar on read error so binary files can be closed', () => {
    const textKey = makeKey('ws1', ['README.md'])
    const binKey = makeKey('ws1', ['archive.bin'])

    useEditorStore.setState({
      activeFileKey: binKey,
      openOrder: [textKey, binKey],
      editors: {
        [textKey]: { status: 'ready', draft: 'hi', mtime: 1, dirty: false },
        [binKey]: {
          status: 'error',
          draft: '',
          mtime: 0,
          dirty: false,
          error: '文件含 NUL 字节，按二进制处理，不进编辑器',
        },
      },
    })

    render(<FileView fileKey={binKey} />)

    expect(screen.getByText('读取失败：文件含 NUL 字节，按二进制处理，不进编辑器')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()

    const closeBtn = screen.getByRole('button', { name: '关闭编辑视图' })
    fireEvent.click(closeBtn)

    expect(useEditorStore.getState().editors[binKey]).toBeUndefined()
    expect(useEditorStore.getState().openOrder).toEqual([textKey])
    expect(useEditorStore.getState().activeFileKey).toBe(textKey)
  })

  it('renders image preview for binary image files without save button', async () => {
    const imgKey = makeKey('ws1', ['assets', 'logo.png'])
    await useEditorStore.getState().openFile(api, imgKey)

    render(<FileView fileKey={imgKey} />)

    const img = screen.getByRole('img', { name: 'logo.png' }) as HTMLImageElement
    expect(img.getAttribute('src')).toContain('/api/fs-web/raw/ws1/assets/logo.png?v=')
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
    expect(screen.getByRole('button', { name: '刷新' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '新标签页' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '关闭编辑视图' })).toBeTruthy()
  })

  it('renders svg as image preview by default and allows switching to source mode', () => {
    const svgKey = makeKey('ws1', ['icon.svg'])
    useEditorStore.setState({
      activeFileKey: svgKey,
      openOrder: [svgKey],
      editors: {
        [svgKey]: { status: 'ready', draft: '<svg/>', mtime: 10, dirty: false },
      },
    })

    render(<FileView fileKey={svgKey} />)

    expect(screen.getByRole('img', { name: 'icon.svg' })).toBeTruthy()
    const toggleBtn = screen.getByRole('button', { name: '源码' })
    fireEvent.click(toggleBtn)
    expect(screen.queryByRole('img', { name: 'icon.svg' })).toBeNull()
    expect(screen.getByRole('button', { name: '预览' })).toBeTruthy()
  })

  it('shows Diff button for clean files in a git repo and opens last-commit diff', async () => {
    const fileKey = makeKey('ws1', ['README.md'])
    const diffSpy = vi.spyOn(api, 'gitDiff').mockResolvedValue({
      supported: true,
      status: 'last-commit',
      patch: '@@ -1 +1,2 @@\n hello\n+world',
      commit: {
        hash: '1234567890abcdef',
        shortHash: '1234567',
        author: 'alice',
        date: '2026-12-22T07:00:00+08:00',
        subject: 'docs: update readme',
        body: '',
      },
    })
    useGitStore.setState({
      snapshot: {
        isRepo: true,
        root: '/repo',
        branch: 'main',
        ahead: 0,
        behind: 0,
        changes: [],
        ignored: [],
        additions: 0,
        deletions: 0,
      },
    })
    useEditorStore.setState({
      activeFileKey: fileKey,
      openOrder: [fileKey],
      editors: {
        [fileKey]: { status: 'ready', draft: 'hello\nworld', mtime: 10, dirty: false },
      },
    })

    render(<FileView fileKey={fileKey} />)

    fireEvent.click(screen.getByRole('button', { name: 'Diff' }))
    expect(diffSpy).toHaveBeenCalledWith('ws1', ['README.md'], 'last-commit')
    expect(await screen.findByText('1234567')).toBeTruthy()
    expect(screen.getByText('docs: update readme')).toBeTruthy()
    expect(screen.getByText('+world')).toBeTruthy()
    diffSpy.mockRestore()
  })

  it('shows 放弃修改 button for dirty files and reloads content from disk', async () => {
    const fileKey = makeKey('ws1', ['notes.txt'])
    injectEditorApi(api)
    const readSpy = vi.spyOn(api, 'read').mockResolvedValue({
      content: 'disk content',
      mtime: 20,
      size: 12,
    })
    useEditorStore.setState({
      activeFileKey: fileKey,
      openOrder: [fileKey],
      editors: {
        [fileKey]: { status: 'ready', draft: 'unsaved draft', mtime: 10, dirty: true },
      },
    })

    render(<FileView fileKey={fileKey} />)

    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }))
    expect(readSpy).toHaveBeenCalledWith('ws1', ['notes.txt'])
    await screen.findByText('notes.txt')
    const updated = useEditorStore.getState().editors[fileKey]
    expect(updated?.status).toBe('ready')
    expect(updated?.draft).toBe('disk content')
    expect(updated?.mtime).toBe(20)
    expect(updated?.dirty).toBe(false)
    expect(screen.queryByRole('button', { name: '放弃修改' })).toBeNull()
    readSpy.mockRestore()
  })
})
