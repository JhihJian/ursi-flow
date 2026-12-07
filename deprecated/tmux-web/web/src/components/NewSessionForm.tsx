import { useState } from 'react'
import { resolveSelectedCwdForDevice, useTmuxHost, useTmuxStore } from '../tmux-context'

/** tmux 会话名：字母数字下划线连字符，1-64 字符，与服务端白名单一致。 */
const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** 新建 tmux 会话表单：由标签栏 "+" 或右键菜单唤起，提交即在当前设备打开新标签。 */
export function NewSessionForm() {
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const host = useTmuxHost()
  const activeDevice = useTmuxStore((state) => state.activeDevice)
  const openTerminal = useTmuxStore((state) => state.openTerminal)
  const closeSessionForm = useTmuxStore((state) => state.closeSessionForm)

  const submitNew = () => {
    if (activeDevice === null) {
      closeSessionForm()
      return
    }
    const trimmed = name.trim()
    if (!NAME_PATTERN.test(trimmed)) {
      setError('会话名仅限字母、数字、下划线、连字符，最长 64 字符。')
      return
    }
    closeSessionForm()
    openTerminal(
      activeDevice,
      trimmed,
      resolveSelectedCwdForDevice(activeDevice, host.getSelectedLocation),
    )
  }

  return (
    <div className="tmux-new-session">
      <input
        className="tmux-input"
        autoFocus
        placeholder={activeDevice ? `在 ${activeDevice} 新建会话` : '先选择一台设备'}
        value={name}
        onChange={(event) => {
          setName(event.target.value)
          setError(null)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') submitNew()
          if (event.key === 'Escape') closeSessionForm()
        }}
      />
      {error ? <div className="tmux-tree-note tmux-error-note">{error}</div> : null}
      <div className="tmux-confirm-actions">
        <button type="button" className="tmux-btn tmux-btn-primary" onClick={submitNew}>
          打开
        </button>
        <button type="button" className="tmux-btn" onClick={closeSessionForm}>
          取消
        </button>
      </div>
    </div>
  )
}
