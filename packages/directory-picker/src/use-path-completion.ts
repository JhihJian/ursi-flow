import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { filterEntries, joinDir, pickCandidate, splitInput, type DirEntry } from '@ursi/location/listing'
import type { CreateDirFn, DeviceOption, ListDirFn } from './types'

/**
 * 路径联想的全部状态与按键语义，组件只负责渲染。
 *
 * 规则都来自 `@ursi/location/listing`：`splitInput` 把输入切成「要列的目录」与「过滤前缀」，
 * 前缀变化只在本地过滤，目录变化才发请求；唯一命中用 `pickCandidate` 判定。
 * 这里多做的只有三件事：防抖、按 generation 认最后一次回包、`ssh://` 阶段的设备名联想。
 */

/** 设备联想的一项：`device` 进 URI，`label` 只展示（缺省显示设备名）。与 `DeviceOption` 同形。 */
export type CompletionDevice = DeviceOption

/** 目录变化到发请求之间的静默期：连续敲路径时只发最后一次。 */
const DEBOUNCE_MS = 200

const DEVICE_SCHEME = 'ssh://'

const NO_DEVICES: CompletionDevice[] = []

/** 拼子项时统一按「目录以斜杠结尾」处理，避免每个调用点各判一次分隔符。 */
function dirWithSlash(dir: string): string {
  return dir.endsWith('/') ? dir : `${dir}/`
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface UsePathCompletionOptions {
  /** 任意导航目标（位置 URI 或本机简写）→ 子目录清单。 */
  listDir: ListDirFn
  /** 可切换的设备；缺省时 `ssh://` 阶段没有可选项。 */
  devices?: CompletionDevice[]
  /** 在当前目录下新建子目录；缺省时组件不出新建入口。 */
  createDir?: CreateDirFn
  /** 输入框当前值（受控）。 */
  input: string
  /** 写回输入框；进入目录、清过滤、选中设备都经它。 */
  setInput: (value: string) => void
  /** 已经没有可清的过滤时按 Esc 调用。 */
  onCancel?: () => void
}

export interface PathCompletion {
  /** 当前行：`ssh://` 阶段是设备清单，其余是当前目录的子目录（都已按前缀过滤）。 */
  entries: DirEntry[]
  /** 高亮行下标，-1 表示没有高亮。 */
  highlight: number
  loading: boolean
  /** 列目录失败的原因；重新请求时清空。 */
  error: string | null
  /** 当前在联想设备名（输入停在 `ssh://<部分设备名>`），列表不是目录。 */
  deviceMode: boolean
  /** 第 index 行的位置：设备行 `ssh://<设备>/`，目录行 `<dir>/<名称>/`。 */
  uriOf: (index: number) => string | null
  /** 进入第 index 行：把它的位置写进输入框，随即列出它的子目录。 */
  onPickEntry: (index: number) => void
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
  /** 新建目录能力是否可用（调用方注入了 createDir 且不在设备联想阶段）。 */
  canCreate: boolean
  /** 新建请求进行中。 */
  creating: boolean
  /** 新建失败的提示；由调用方通过 createDir 抛错，进入目录或重新打开表单时清除。 */
  createError: string | null
  /** 在当前目录下新建名为 name 的子目录；成功后进入它并刷新清单。 */
  create: (name: string) => void
  /** 清除新建失败提示（关闭内联表单时一并）。 */
  clearCreateError: () => void
}

export function usePathCompletion({
  listDir,
  devices,
  createDir,
  input,
  setInput,
  onCancel,
}: UsePathCompletionOptions): PathCompletion {
  // 回调可能每次渲染都是新函数：用 ref 持最新值，effect 只按目录变化重跑。
  const listDirRef = useRef(listDir)
  listDirRef.current = listDir
  const setInputRef = useRef(setInput)
  setInputRef.current = setInput
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel

  const { dir, prefix } = useMemo(() => splitInput(input), [input])
  // 设备名还没敲完（`ssh://` 之后还没有斜杠）：列表换成设备清单，直接照输入过滤。
  // splitInput 会把这段当作「设备目录」并补成 `ssh://nm105/`，那样会为半截设备名发请求。
  const deviceTail = input.startsWith(DEVICE_SCHEME) ? input.slice(DEVICE_SCHEME.length) : null
  const deviceMode = deviceTail !== null && !deviceTail.includes('/')
  const effectivePrefix = deviceMode ? (deviceTail ?? '') : prefix

  const [listing, setListing] = useState<{
    entries: DirEntry[]
    /** 服务端规范化过的当前位置，`onPick` 以它为基底；清单未回来时为 null。 */
    location: { uri: string } | null
    loading: boolean
    error: string | null
  }>({ entries: [], location: null, loading: !deviceMode, error: null })
  // 最近一次请求的目录与请求代次：前者省掉重复请求，后者只认最后一次回包。
  const requestedRef = useRef<string | null>(null)
  const generationRef = useRef(0)

  useEffect(() => {
    if (deviceMode) {
      requestedRef.current = null
      // 回到 `ssh://` 阶段：上一台设备的目录清单不该继续显示。
      setListing((current) =>
        current.entries.length === 0 && !current.loading && current.error === null
          ? current
          : { entries: [], location: null, loading: false, error: null },
      )
      return
    }
    // 过滤文字变了但目录没变：本地重算即可，不重发请求。
    if (requestedRef.current === dir) return
    requestedRef.current = dir
    const generation = ++generationRef.current
    let cancelled = false
    // 换目录时保留上一份清单与位置：清单回来前调用方若提交，至少拿到上一层的规范基底。
    setListing((current) => ({ ...current, loading: true, error: null }))
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await listDirRef.current(dir)
          if (cancelled || generation !== generationRef.current) return
          setListing({ entries: result.entries, location: result.location, loading: false, error: null })
        } catch (error) {
          if (cancelled || generation !== generationRef.current) return
          setListing({ entries: [], location: null, loading: false, error: messageOf(error) })
        }
      })()
    }, DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      // 目录又变了或组件卸载：在途回包作废，落不到已失效的界面上。
      generationRef.current++
    }
  }, [dir, deviceMode])

  const deviceEntries = useMemo<DirEntry[]>(
    () =>
      (devices ?? NO_DEVICES).map((option) => ({
        name: option.device,
        note: option.label && option.label !== option.device ? option.label : undefined,
      })),
    [devices],
  )

  const entries = useMemo(
    () => filterEntries(deviceMode ? deviceEntries : listing.entries, effectivePrefix),
    [deviceMode, deviceEntries, listing.entries, effectivePrefix],
  )

  // 高亮只在「按键时的候选」与「现在的候选」一致时才有效：输入变了、清单回来了、模式切了，都按无高亮处理。
  // 不用 effect 去清：清单晚于按键返回时 effect 会把刚选的行清掉，而派生值在当次渲染就正确。
  const entriesKey = `${input}\u0000${entries.map((entry) => entry.name).join('\u0001')}`
  const [highlightState, setHighlightState] = useState<{ key: string; index: number }>({ key: '', index: -1 })
  const highlight = highlightState.key === entriesKey ? highlightState.index : -1

  /**
   * 第 index 行的位置。目录行以服务端规范化过的 `listing.location` 为基底拼子项，
   * 不以输入框文字为基底：输入 `~/x` 时调用方拿到的仍是 `file:///home/me/x/` 这样的规范 URI，
   * `~` 的展开只发生在服务端一处。清单还没回来时退回按输入框拼，与旧行为一致。
   */
  const uriOf = useCallback(
    (index: number): string | null => {
      const entry = entries[index]
      if (!entry) return null
      if (deviceMode) return `${DEVICE_SCHEME}${entry.name}/`
      const base = listing.location?.uri
      return base ? `${dirWithSlash(base)}${entry.name}/` : `${dirWithSlash(dir)}${entry.name}/`
    },
    [entries, deviceMode, dir, listing.location],
  )

  const onPickEntry = useCallback(
    (index: number) => {
      const uri = uriOf(index)
      if (uri) setInputRef.current(uri)
    },
    [uriOf],
  )

  const moveHighlight = useCallback(
    (delta: number) => {
      if (entries.length === 0) return
      const base = highlight
      setHighlightState({ key: entriesKey, index: Math.min(Math.max(base + delta, 0), entries.length - 1) })
    },
    [entries.length, entriesKey, highlight],
  )

  /** 清掉过滤文字，保留目录（带尾斜杠，接着敲就是往下钻）。 */
  const clearFilter = useCallback(() => {
    setInputRef.current(deviceMode ? DEVICE_SCHEME : dirWithSlash(dir))
  }, [deviceMode, dir])

  // 新建目录：目标一律取服务端规范化过的位置（清单未回来时退回输入框文字），
  // 与行点击的基底一致；`~` 的展开只发生在服务端一处。
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const createDirRef = useRef(createDir)
  createDirRef.current = createDir

  const create = useCallback(
    (name: string) => {
      const fn = createDirRef.current
      const base = listing.location?.uri ?? dir
      if (!fn || deviceMode || creating) return
      setCreating(true)
      setCreateError(null)
      void fn(base, name)
        .then(() => {
          setCreating(false)
          // 成功后进入新目录：输入框与清单同时换位，不依赖手动刷新。
          setInputRef.current(joinDir(base, name))
        })
        .catch((error) => {
          setCreating(false)
          setCreateError(messageOf(error))
        })
    },
    [deviceMode, creating, listing.location, dir],
  )

  const clearCreateError = useCallback(() => setCreateError(null), [])

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      // IME 组合期（拼音候选还没定）不抢键，否则回车会被当成「进入目录」。
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        moveHighlight(1)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        moveHighlight(-1)
        return
      }
      if (event.key === 'Enter') {
        // 没高亮时回车交回调用方（提交按钮或外层表单）。
        if (highlight < 0) return
        event.preventDefault()
        event.stopPropagation()
        onPickEntry(highlight)
        return
      }
      if (event.key === 'Tab' && !event.shiftKey) {
        const candidate = pickCandidate(entries, effectivePrefix)
        const index = candidate === null ? -1 : entries.findIndex((entry) => entry.name === candidate)
        if (index < 0) return
        event.preventDefault()
        event.stopPropagation()
        onPickEntry(index)
        return
      }
      if (event.key === 'Escape') {
        // 两段语义：先把过滤文字清掉，没有过滤了才取消。stopPropagation 让对话框留在原地。
        event.stopPropagation()
        if (effectivePrefix) {
          clearFilter()
          return
        }
        onCancelRef.current?.()
      }
    },
    [moveHighlight, highlight, onPickEntry, entries, effectivePrefix, clearFilter],
  )

  return {
    entries,
    highlight,
    loading: listing.loading,
    error: listing.error,
    deviceMode,
    uriOf,
    onPickEntry,
    onKeyDown,
    canCreate: typeof createDir === 'function' && !deviceMode,
    creating,
    createError,
    create,
    clearCreateError,
  }
}
