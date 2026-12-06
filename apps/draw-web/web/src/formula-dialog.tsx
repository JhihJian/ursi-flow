import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { Dialog } from '@ursi/sidebar'

export type FormulaDialogMode = 'create' | 'edit'

export interface FormulaDialogProps {
  open: boolean
  mode: FormulaDialogMode
  initialLatex: string
  onSubmit: (latex: string) => Promise<void> | void
  onClose: () => void
}

export function FormulaDialog({
  open,
  mode,
  initialLatex,
  onSubmit,
  onClose,
}: FormulaDialogProps) {
  const [draft, setDraft] = useState(initialLatex)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const sessionTokenRef = useRef(0)

  useEffect(() => {
    sessionTokenRef.current += 1
    setSubmitting(false)
    setError(null)
    if (!open) {
      return
    }
    setDraft(initialLatex)
    textareaRef.current?.focus()
  }, [open, mode, initialLatex])

  const handleClose = () => {
    sessionTokenRef.current += 1
    onClose()
  }

  const submitDraft = async () => {
    if (submitting) {
      return
    }
    if (draft.trim() === '') {
      setError('请输入 LaTeX 公式')
      return
    }

    const token = sessionTokenRef.current
    setSubmitting(true)
    setError(null)
    try {
      await onSubmit(draft)
    } catch (caught: unknown) {
      if (sessionTokenRef.current !== token) {
        return
      }
      const message =
        caught instanceof Error && caught.message.trim() !== ''
          ? caught.message
          : typeof caught === 'string' && caught.trim() !== ''
            ? caught
            : '公式编译失败'
      setError(message)
    } finally {
      if (sessionTokenRef.current === token) {
        setSubmitting(false)
      }
    }
  }

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void submitDraft()
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void submitDraft()
    }
  }

  const title = mode === 'edit' ? '编辑 LaTeX 公式' : '插入 LaTeX 公式'

  return (
    <Dialog open={open} title={title} width={460} onClose={handleClose}>
      <div className="draw-formula-dialog">
        <form className="draw-dialog-form" onSubmit={handleFormSubmit}>
          <label className="draw-field">
            <span>LaTeX 源码（Cmd/Ctrl + Enter 提交，Enter 换行）</span>
            <textarea
              ref={textareaRef}
              aria-label="LaTeX 公式"
              className="draw-textarea draw-formula-input"
              rows={5}
              value={draft}
              disabled={submitting}
              placeholder="例如：E = mc^2 或 \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}"
              onChange={(event) => setDraft(event.currentTarget.value)}
              onKeyDown={handleKeyDown}
            />
          </label>

          {error ? (
            <p className="draw-error" role="alert">
              {error}
            </p>
          ) : null}

          <div className="draw-dialog-actions">
            <button type="button" className="draw-btn" onClick={handleClose}>
              取消
            </button>
            <button type="submit" className="draw-btn is-primary" disabled={submitting}>
              {submitting ? '编译中…' : '确定'}
            </button>
          </div>
        </form>
      </div>
    </Dialog>
  )
}
