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
})
