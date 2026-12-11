import { useEffect, useState } from 'react'
import { keyName, keySegments, keyToParent } from './api.ts'
import { useTreeStore } from './tree-store.ts'

export type CreatingMode = 'file' | 'dir' | null

interface DirActionsProps {
  /** 当前新建目标父目录 key（含根）。 */
  targetDirKey: string | null
  /** 受控的新建模式：'file' 为新建文件，'dir' 为新建目录，null 时隐藏。 */
  creating?: CreatingMode
  /** 新建文件成功后的回调（宿主打开新文件编辑器）。 */
  onFileCreated?: (key: string) => void
  /** 新建输入关闭时回调（右键菜单触发时同步状态）。 */
  onCreatingDone?: () => void
}

/** 选中目录的新建文件/目录输入条：输入一律内联，不用 prompt。 */
export function DirActions({
  targetDirKey,
  creating = null,
  onFileCreated,
  onCreatingDone,
}: DirActionsProps) {
  const createDir = useTreeStore((state) => state.createDir)
  const createFile = useTreeStore((state) => state.createFile)
  const workspaces = useTreeStore((state) => state.workspaces)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const active = creating !== null && targetDirKey !== null

  useEffect(() => {
    if (creating) setName('')
  }, [creating, targetDirKey])

  if (!active) return null

  const close = (): void => {
    setName('')
    onCreatingDone?.()
  }

  const submit = async (): Promise<void> => {
    const trimmed = name.trim()
    if (!trimmed || busy || !targetDirKey) return
    setBusy(true)
    try {
      if (creating === 'file') {
        const fileKey = await createFile(targetDirKey, trimmed)
        if (!fileKey) return
        onFileCreated?.(fileKey)
      } else {
        const ok = await createDir(targetDirKey, trimmed)
        if (!ok) return
      }
      close()
    } finally {
      setBusy(false)
    }
  }

  const label = creating === 'file' ? '新建文件' : '新建目录'
  const targetName =
    targetDirKey && !keyToParent(targetDirKey)
      ? (workspaces.find((w) => w.id === keySegments(targetDirKey).workspaceId)?.label ?? keyName(targetDirKey))
      : keyName(targetDirKey!)

  return (
    <div className="wsx-diractions">
      <span className="wsx-diractions-form">
        <input
          value={name}
          autoFocus
          placeholder={`在「${targetName}」下${label}`}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void submit()
            if (event.key === 'Escape') close()
          }}
        />
        <button type="button" disabled={busy} onClick={() => void submit()}>
          确定
        </button>
        <button type="button" onClick={close}>
          取消
        </button>
      </span>
    </div>
  )
}
