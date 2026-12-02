import { useState } from 'react'
import { DirCompleter, type CreateDirFn, type ListDirFn } from '@ursi/directory-picker'
import { Dialog } from '@ursi/sidebar'

export interface LocationDialogProps {
  open: boolean
  currentUri: string
  listDir: ListDirFn
  createDir?: CreateDirFn
  onClose: () => void
  onSubmitUri: (input: string) => Promise<void>
}

export function LocationDialog({
  open,
  currentUri,
  listDir,
  createDir,
  onClose,
  onSubmitUri,
}: LocationDialogProps) {
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  const handlePick = async (picked: string) => {
    setError(null)
    setPending(true)
    try {
      await onSubmitUri(picked)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} title="切换本机知识库目录" width={540} onClose={onClose}>
      <div className="kb-dialog-body">
        <p className="kb-dialog-hint">
          仅接受本机位置（<code>file:///abs/path</code> 或 <code>/abs/path</code>），拒绝远程 <code>ssh://</code> 与相对路径。
        </p>
        <DirCompleter
          variant="dialog"
          listDir={listDir}
          createDir={createDir}
          initial={currentUri || '/'}
          submitLabel="绑定此知识库目录"
          error={error}
          pending={pending}
          onPick={(uri) => {
            void handlePick(uri)
          }}
          onCancel={onClose}
        />
      </div>
    </Dialog>
  )
}
