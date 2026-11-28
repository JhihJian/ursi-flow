import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { usePathCompletion, type CompletionDevice } from './use-path-completion'
import type { CreateDirFn, ListDirFn } from './types'
import './style.css'

/** 版面：inline 是窄栏内嵌（默认），dialog 是模态弹框里的宽版面（双栏竖排、列表更高）。 */
export type DirCompleterVariant = 'inline' | 'dialog'

/** 一行既支持单击进入又支持双击选取：单击先等一小会儿，双击时把这次单击取消掉。 */
const CLICK_DELAY_MS = 220

/** 设备栏上本机那一项的名字；`~`、`file://` 都算本机。 */
const LOCAL_DEVICE = '~'

export interface DirCompleterProps {
  /** 数据注入：任意导航目标（位置 URI 或本机简写）→ 子目录清单。 */
  listDir: ListDirFn
  /** 数据注入：在当前导航位置下新建子目录；不传则不出新建入口。 */
  createDir?: CreateDirFn
  /** 可切换的设备：输入停在 `ssh://` 阶段时按设备名前缀联想。 */
  devices?: CompletionDevice[]
  /** 设备 → ssh 命令，左栏检索时一并匹配；不传只按名称匹配。 */
  deviceCommandOf?: (device: string) => string | undefined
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
  /** 版面。inline 适合窄栏内嵌，dialog 适合弹框里的宽版面；默认 inline。 */
  variant?: DirCompleterVariant
}

/**
 * 路径输入 + 候选列表的选目录器。
 *
 * 交互：
 * - 输入切开成「目录 + 过滤前缀」，前缀变化只本地过滤，目录变化才请求（防抖 200ms）。
 * - ↑↓ 移高亮，回车进入高亮目录，Tab 补全唯一命中，Esc 先清过滤再取消。
 * - 单击行进入目录，双击行直接选中它；IME 组合期不抢键。
 * - 底部按钮对输入框当前值提交，空输入与提交中都禁用。
 * - 左栏设备列表：本机固定第一项，下面是已登记设备，当前设备高亮；点一下右栏就切到那台设备的根。
 *   列表上方有检索框，按名称或命令子串过滤；↑↓ 在左栏移高亮，Enter 选中高亮的设备。
 *   左右两栏共用一个键盘焦点：焦点在检索框时按键归左栏，在路径框时归右栏。
 */
export function DirCompleter({
  listDir,
  createDir,
  devices,
  deviceCommandOf = () => undefined,
  initial = '~',
  onPick,
  onCancel,
  submitLabel = '选择此目录',
  error = null,
  pending = false,
  variant = 'inline',
}: DirCompleterProps) {
  const [input, setInput] = useState(initial)
  const completion = usePathCompletion({ listDir, createDir, devices, input, setInput, onCancel })
  const clickTimer = useRef<number | null>(null)

  // 内联新建表单的开关；创建成功（creating 从 true 落回 false 且无错）后自动收起。
  const [createOpen, setCreateOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const prevCreating = useRef(false)
  useEffect(() => {
    if (prevCreating.current && !completion.creating && completion.createError === null) {
      setCreateOpen(false)
      setCreateName('')
    }
    prevCreating.current = completion.creating
  }, [completion.creating, completion.createError])

  const toggleCreate = () => {
    completion.clearCreateError()
    setCreateName('')
    setCreateOpen((open) => !open)
  }

  const commitCreate = () => {
    const name = createName.trim()
    if (!name || name.includes('/') || completion.creating) return
    completion.create(name)
  }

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

  // 左栏：检索词过滤设备清单，高亮只在检索词没变时有效。
  const [deviceQuery, setDeviceQuery] = useState('')
  const [deviceHighlight, setDeviceHighlight] = useState(0)
  const allDevices = useMemo<CompletionDevice[]>(
    () => [{ device: LOCAL_DEVICE, label: '本机' }, ...(devices ?? [])],
    [devices],
  )
  const deviceOptions = useMemo(() => {
    const all = allDevices
    const keyword = deviceQuery.trim().toLowerCase()
    if (!keyword) return all
    return all.filter((option) => {
      const haystack = `${option.device} ${option.label ?? ''} ${deviceCommandOf(option.device)}`.toLowerCase()
      return haystack.includes(keyword)
    })
  }, [allDevices, devices, deviceQuery, deviceCommandOf])
  const deviceIndex = Math.min(deviceHighlight, Math.max(deviceOptions.length - 1, 0))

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
  const createNameOk = createName.trim() !== '' && !createName.trim().includes('/')

  /** 把焦点从左栏挪回右栏的路径框：选了设备后接着敲路径。 */
  const pathInputRef = useRef<HTMLInputElement>(null)
  const focusPath = () => pathInputRef.current?.focus()

  const commitDevice = (index: number) => {
    const option = deviceOptions[index]
    if (!option) return
    pickDevice(option.device)
    setDeviceQuery('')
    focusPath()
  }

  const onDeviceKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setDeviceHighlight((current) => Math.min(current + 1, deviceOptions.length - 1))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setDeviceHighlight((current) => Math.max(current - 1, 0))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      commitDevice(deviceIndex)
      return
    }
    if (event.key === 'Escape' && deviceQuery) {
      event.preventDefault()
      event.stopPropagation()
      setDeviceQuery('')
    }
  }

  // 没有登记设备就不出左栏：单机场景（flow home）与独立入口都是单栏。
  const showDevices = (devices?.length ?? 0) > 0

  const rootClass = ['dp-completer']
  if (showDevices) rootClass.push('dp-completer--with-devices')
  if (variant === 'dialog') rootClass.push('dp-completer--dialog')

  return (
    <div className={rootClass.join(' ')}>
      <div className={showDevices ? 'dp-completer-body' : 'dp-completer-body dp-completer-body--single'}>
        {showDevices ? (
          <aside className="dp-completer-devices" aria-label="设备">
            <input
              className="dp-completer-search"
              type="text"
              value={deviceQuery}
              placeholder="检索设备"
              aria-label="检索设备"
              onChange={(event) => {
                setDeviceQuery(event.target.value)
                setDeviceHighlight(0)
              }}
              onKeyDown={onDeviceKeyDown}
            />
            <ul className="dp-completer-device-list">
              {deviceOptions.length === 0 ? (
                <li className="dp-completer-empty">没有匹配的设备</li>
              ) : (
                deviceOptions.map((option, index) => (
                  <li key={option.device}>
                    <button
                      type="button"
                      className={
                        currentDevice === option.device
                          ? 'dp-completer-device is-active'
                          : index === deviceIndex
                            ? 'dp-completer-device is-cursor'
                            : 'dp-completer-device'
                      }
                      title={option.device === LOCAL_DEVICE ? '本机' : `ssh://${option.device}/`}
                      onMouseEnter={() => setDeviceHighlight(index)}
                      onClick={() => commitDevice(index)}
                    >
                      <span className="dp-completer-name">{option.label ?? option.device}</span>
                    </button>
                  </li>
                ))
              )}
            </ul>
          </aside>
        ) : null}
        <div className="dp-completer-main">
          <input
            ref={pathInputRef}
            className="dp-completer-input"
            type="text"
            value={input}
            autoFocus
            aria-label="目录路径"
            placeholder="路径或 ssh://设备/路径，输入文字过滤"
            onChange={(event) => setInput(event.target.value)}
            onFocus={(event) => event.target.select()}
            onKeyDown={completion.onKeyDown}
          />
          {completion.canCreate && createOpen ? (
            <div className="dp-completer-create">
              <input
                className="dp-completer-create-name"
                type="text"
                value={createName}
                placeholder="新文件夹名称"
                aria-label="新文件夹名称"
                autoFocus
                onChange={(event) => setCreateName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    event.stopPropagation()
                    commitCreate()
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    toggleCreate()
                  }
                }}
              />
              <button
                type="button"
                className="dp-completer-create-ok"
                onClick={commitCreate}
                disabled={!createNameOk || completion.creating}
              >
                {completion.creating ? '创建中…' : '创建'}
              </button>
              <button type="button" className="dp-completer-create-cancel" onClick={toggleCreate}>
                取消
              </button>
            </div>
          ) : null}
          {completion.createError !== null ? <p className="dp-completer-error">{completion.createError}</p> : null}
          {shownError !== null ? (
            <p className="dp-completer-error">{shownError}</p>
          ) : (
            <ul className="dp-completer-list">
              {completion.loading ? (
                <li className="dp-completer-empty">读取中…</li>
              ) : completion.entries.length === 0 ? (
                <li className="dp-completer-empty">{completion.deviceMode ? '没有已登记的设备' : '没有子目录'}</li>
              ) : (
                completion.entries.map((entry, index) => (
                  <li key={entry.name}>
                    <button
                      type="button"
                      className={
                        index === completion.highlight
                          ? 'dp-completer-row dp-completer-row--active'
                          : 'dp-completer-row'
                      }
                      title={completion.uriOf(index) ?? entry.name}
                      onClick={() => enterLater(index)}
                      onDoubleClick={() => pickRow(index)}
                    >
                      <span className="dp-completer-name">{entry.name}</span>
                      {entry.note ? <span className="dp-completer-note">{entry.note}</span> : null}
                    </button>
                  </li>
                ))
              )}
            </ul>
          )}
          <div className="dp-completer-foot">
            {completion.canCreate && !createOpen ? (
              <button type="button" className="dp-completer-new" onClick={toggleCreate}>
                ＋ 新建文件夹
              </button>
            ) : null}
            <button
              type="button"
              className="dp-completer-submit"
              onClick={submit}
              disabled={pending || input.trim() === ''}
            >
              {pending ? '处理中…' : submitLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
