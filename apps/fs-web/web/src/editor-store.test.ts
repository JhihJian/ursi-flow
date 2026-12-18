import { describe, expect, it } from 'vitest'
import { ApiClientError, makeKey, type WorkspaceApi } from './api.ts'
import { useEditorStore } from './editor-store.ts'

describe('editor-store', () => {
  it('records save error on ready entry and clears it on edit, clearFileError, or retry save', async () => {
    const key = makeKey('ws1', ['README.md'])
    let shouldFail = true
    const api = {
      read: async () => ({ content: 'hello', mtime: 100 }),
      write: async () => {
        if (shouldFail) throw new ApiClientError('permission_denied', 403, '只读文件')
        return { mtime: 200 }
      },
    } as unknown as WorkspaceApi

    useEditorStore.setState({ editors: {}, openOrder: [], activeFileKey: null })
    await useEditorStore.getState().openFile(api, key)
    useEditorStore.getState().updateDraft(key, 'hello world')

    await useEditorStore.getState().save(api, key)
    let entry = useEditorStore.getState().editors[key]!
    expect(entry.status).toBe('ready')
    expect(entry.dirty).toBe(true)
    expect(entry.error).toBe('只读文件')

    useEditorStore.getState().clearFileError(key)
    expect(useEditorStore.getState().editors[key]!.error).toBeUndefined()

    await useEditorStore.getState().save(api, key)
    expect(useEditorStore.getState().editors[key]!.error).toBe('只读文件')

    useEditorStore.getState().updateDraft(key, 'hello world!')
    expect(useEditorStore.getState().editors[key]!.error).toBeUndefined()

    shouldFail = false
    await useEditorStore.getState().save(api, key)
    entry = useEditorStore.getState().editors[key]!
    expect(entry.dirty).toBe(false)
    expect(entry.error).toBeUndefined()
    expect(entry.mtime).toBe(200)
  })

  it('refreshes clean open files on refreshOpenFiles while preserving dirty drafts and respecting minIntervalMs', async () => {
    const cleanKey = makeKey('ws1', ['clean.md'])
    const dirtyKey = makeKey('ws1', ['dirty.md'])
    let readCount = 0
    let diskClean = { content: 'v1', mtime: 100 }
    let diskDirty = { content: 'd1', mtime: 100 }

    const api = {
      read: async (_ws: string, path: string[]) => {
        readCount += 1
        return path[0] === 'clean.md' ? { ...diskClean } : { ...diskDirty }
      },
    } as unknown as WorkspaceApi

    useEditorStore.setState({ editors: {}, openOrder: [], activeFileKey: null })
    await useEditorStore.getState().openFile(api, cleanKey)
    await useEditorStore.getState().openFile(api, dirtyKey)
    useEditorStore.getState().updateDraft(dirtyKey, 'local edit')
    const initialReloadVersion = useEditorStore.getState().editors[cleanKey]!.reloadVersion ?? 0
    expect(readCount).toBe(2)

    diskClean = { content: 'v2', mtime: 200 }
    diskDirty = { content: 'd2', mtime: 200 }

    // 带节流间隔时，刚读取过不会重复请求。
    await useEditorStore.getState().refreshFile(api, cleanKey, { minIntervalMs: 10_000 })
    expect(readCount).toBe(2)
    expect(useEditorStore.getState().editors[cleanKey]!.draft).toBe('v1')

    // 显式刷新（如点击刷新目录）立即重读未修改文件，不覆盖脏草稿。
    await useEditorStore.getState().refreshOpenFiles(api)
    expect(readCount).toBe(3)
    const cleanEntry = useEditorStore.getState().editors[cleanKey]!
    const dirtyEntry = useEditorStore.getState().editors[dirtyKey]!
    expect(cleanEntry.draft).toBe('v2')
    expect(cleanEntry.mtime).toBe(200)
    expect(cleanEntry.reloadVersion).toBe(initialReloadVersion + 1)
    expect(dirtyEntry.draft).toBe('local edit')
    expect(dirtyEntry.dirty).toBe(true)
  })

  it('opens binary image files as ready without calling read, refresh, or write', async () => {
    const imgKey = makeKey('ws1', ['assets', 'logo.png'])
    let readCalls = 0
    let writeCalls = 0
    const api = {
      read: async () => {
        readCalls += 1
        return { content: '', mtime: 1 }
      },
      write: async () => {
        writeCalls += 1
        return { mtime: 2 }
      },
    } as unknown as WorkspaceApi

    useEditorStore.setState({ editors: {}, openOrder: [], activeFileKey: null })
    await useEditorStore.getState().openFile(api, imgKey)
    await useEditorStore.getState().refreshFile(api, imgKey)
    await useEditorStore.getState().save(api, imgKey)

    expect(readCalls).toBe(0)
    expect(writeCalls).toBe(0)
    expect(useEditorStore.getState().activeFileKey).toBe(imgKey)
    expect(useEditorStore.getState().editors[imgKey]?.status).toBe('ready')
  })
})
