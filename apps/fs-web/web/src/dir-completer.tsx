import { useCallback, useEffect, useRef, useState } from 'react'
import type { DirListing } from '@ursi/location/listing'
import { usePathCompletion, type CompletionDevice } from './use-path-completion.ts'

/** 一行既支持单击进入又支持双击选取：单击先等一小会儿，双击时把这次单击取消掉。 */
const CLICK_DELAY_MS = 220

export interface DirCompleterProps {
  /** 数据注入：任意导航目标（位置 URI 或本机简写）→ 子目录清单。 */
  listDir: (target: string) => Promise<DirListing>
  /** 可切换的设备：输入停在 `ssh://` 阶段时按设备名前缀联想。 */
  devices?: CompletionDevice[]
  /** 初始输入，默认 `~`（挂载后全选，直接打字即替换）。 */
  initial?: string
  /** 选中一个位置；入参是位置（URI 或本机简写），规范化由服务端负责。 */
  onPick: (uri: string) => void
  onCancel?: () => void
  submitLabel?: string
  /** 调用方提交失败的提示：就地显示在列表位置，不关对话框。 */
  error?: string | null
  /** 提交中：按钮禁用。 */
  pending?: boolean
}

/**
 * 路径输入 + 候选列表的选目录器。
 *
 * 交互：
 * - 输入切开成「目录 + 过滤前缀」，前缀变化只本地过滤，目录变化才请求（防抖 200ms）。
 * - ↑↓ 移高亮，回车进入高亮目录，Tab 补全唯一命中，Esc 先清过滤再取消。
 * - 单击行进入目录，双击行直接选中它；IME 组合期不抢键。
 * - 底部按钮对输入框当前值提交，空输入与提交中都禁用。
 */
export function DirCompleter({
  listDir,
  devices,
  initial = '~',
  onPick,
  onCancel,
  submitLabel = '选择此目录',
  error = null,
  pending = false,
}: DirCompleterProps) {
  const [input, setInput] = useState(initial)
  const completion = usePathCompletion({ listDir, devices, input, setInput, onCancel })
  const clickTimer = useRef<number | null>(null)

  const clearClickTimer = useCallback(() => {
    if (clickTimer.current === null) return
    window.clearTimeout(clickTimer.current)
    clickTimer.current = null
  }, [])

  useEffect(() => clearClickTimer, [clearClickTimer])

  const enterLater = (index: number) => {
    clearClickTimer()
    clickTimer.current = window.setTimeout(() => {
      clickTimer.current = null
      completion.onPickEntry(index)
    }, CLICK_DELAY_MS)
  }

  const pickRow = (index: number) => {
    clearClickTimer()
    const uri = completion.uriOf(index)
    if (uri) onPick(uri)
  }

  const submit = () => {
    const value = input.trim()
    if (value === '') return
    onPick(value)
  }

  // 调用方的提交失败优先：它比「该目录读不出来」更接近用户刚做的动作。
  const shownError = error ?? completion.error

  return (
    <div className="wsx-completer">
      <input
        className="wsx-completer-input"
        type="text"
        value={input}
        autoFocus
        aria-label="目录路径"
        placeholder="路径或 ssh://设备/路径，输入文字过滤"
        onChange={(event) => setInput(event.target.value)}
        onFocus={(event) => event.target.select()}
        onKeyDown={completion.onKeyDown}
      />
      {shownError !== null ? (
        <p className="wsx-completer-error">{shownError}</p>
      ) : (
        <ul className="wsx-completer-list">
          {completion.loading ? (
            <li className="wsx-completer-empty">读取中…</li>
          ) : completion.entries.length === 0 ? (
            <li className="wsx-completer-empty">
              {completion.deviceMode ? '没有已登记的设备' : '没有子目录'}
            </li>
          ) : (
            completion.entries.map((entry, index) => (
              <li key={entry.name}>
                <button
                  type="button"
                  className={
                    index === completion.highlight
                      ? 'wsx-completer-row wsx-completer-row--active'
                      : 'wsx-completer-row'
                  }
                  title={completion.uriOf(index) ?? entry.name}
                  onClick={() => enterLater(index)}
                  onDoubleClick={() => pickRow(index)}
                >
                  <span className="wsx-completer-name">{entry.name}</span>
                  {entry.note ? <span className="wsx-completer-note">{entry.note}</span> : null}
                </button>
              </li>
            ))
          )}
        </ul>
      )}
      <div className="wsx-completer-foot">
        <button
          type="button"
          className="wsx-completer-submit"
          onClick={submit}
          disabled={pending || input.trim() === ''}
        >
          {pending ? '处理中…' : submitLabel}
        </button>
      </div>
    </div>
  )
}
