import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DirListing } from '@ursi/location/listing'
import { usePathCompletion, type CompletionDevice } from './use-path-completion.ts'

/** 一行既支持单击进入又支持双击选取：单击先等一小会儿，双击时把这次单击取消掉。 */
const CLICK_DELAY_MS = 220

/** 设备条上本机那一项的名字；`~`、`file://` 都算本机。 */
const LOCAL_DEVICE = '~'

/** 设备条最多平铺几台，多出的靠输入框 `ssh://` 前缀过滤，避免条子撑高对话框。 */
const MAX_DEVICE_CHIPS = 8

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
 * - 顶部设备条：点一下就把输入切到那台设备的根，不用手敲 `ssh://`。当前设备高亮。
 *   本机固定在第一项；设备多于 8 台时只显示前 8 台，其余靠输入框过滤（见 hook 的 deviceMode）。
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

  /** 输入当前指向哪台设备：`ssh://` 位置取设备名，其余（含 `file://` 与本机简写）都是本机。 */
  const currentDevice = useMemo<string | null>(() => {
    if (!input.startsWith('ssh://')) return LOCAL_DEVICE
    const tail = input.slice('ssh://'.length)
    const name = tail.includes('/') ? tail.slice(0, tail.indexOf('/')) : tail
    return name || null
  }, [input])

  const pickDevice = (device: string) => {
    setInput(device === LOCAL_DEVICE ? '~/' : `ssh://${device}/`)
  }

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

  // 设备条：本机 + 已登记设备，当前设备高亮；多于上限只显示前几台，并提示还有多少台。
  const deviceChips = (devices ?? []).slice(0, MAX_DEVICE_CHIPS)
  const hiddenDevices = (devices?.length ?? 0) - deviceChips.length

  return (
    <div className="wsx-completer">
      {devices && devices.length > 0 ? (
        <div className="wsx-completer-devices" role="group" aria-label="设备">
          <button
            type="button"
            className={currentDevice === LOCAL_DEVICE ? 'wsx-completer-chip is-active' : 'wsx-completer-chip'}
            title="本机"
            onClick={() => pickDevice(LOCAL_DEVICE)}
          >
            本机
          </button>
          {deviceChips.map((option) => (
            <button
              key={option.device}
              type="button"
              className={currentDevice === option.device ? 'wsx-completer-chip is-active' : 'wsx-completer-chip'}
              title={`ssh://${option.device}/`}
              onClick={() => pickDevice(option.device)}
            >
              {option.label ?? option.device}
            </button>
          ))}
          {hiddenDevices > 0 ? (
            <span className="wsx-completer-chip-more" title="输入 ssh:// 后按名称过滤">
              +{hiddenDevices}
            </span>
          ) : null}
        </div>
      ) : null}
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
