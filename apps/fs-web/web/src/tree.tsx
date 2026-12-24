import { useMemo, useRef, useState, type DragEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ChevronRight,
  File as FileIcon,
  FileCode,
  FileImage,
  FileJson,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
} from 'lucide-react'
import { copyText } from '@ursi/clipboard'
import { ContextMenu, type MenuItem } from '@ursi/sidebar'
import { keyName, keySegments, keyToParent, makeKey } from './api.ts'
import type { CreatingMode } from './dir-actions.tsx'
import { badgeMapOf, ignoredSetOf, isPathIgnored, useGitStore, type GitBadge as GitBadgeData } from './git-store.ts'
import { useContextMenuState } from './menu-container.ts'
import { flattenOpen, useTreeStore, type TreeRowData } from './tree-store.ts'

interface TreeProps {
  onOpenFile: (key: string) => void
  /** 文件删除成功后回调（宿主清理编辑视图）。 */
  onFileDeleted: (key: string) => void
  /** 新建文件或目录（在指定目标目录下展示底部内联输入）。 */
  onStartCreate: (mode: Exclude<CreatingMode, null>, targetDirKey: string) => void
}

/** FileKey → 相对 workspace 的正斜杠路径，与 git 变更列表对齐。 */
function rowRelPathOf(workspaceId: string, key: string): string {
  return keySegments(key).path.join('/')
}

/** 状态徽标：目录显示聚合数，文件显示状态字母，附带语义色调。 */
function GitBadge({ badge }: { badge: GitBadgeData | null }) {
  if (!badge) return null
  return (
    <span className={`wsx-git-badge wsx-git-tone--${badge.tone}`} title={`git: ${badge.code}`} aria-hidden="true">
      {badge.count !== undefined ? badge.count : badge.code}
    </span>
  )
}

/** 行首图标尺寸与缩进：目录每深一层 16px，行内边距 8px（对齐外壳侧栏）。 */
const ICON_SIZE = 12
const ROW_INDENT = 16

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'])
const TEXT_EXTS = new Set(['md', 'markdown', 'txt', 'log', 'csv'])
const CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'css', 'scss', 'less', 'html', 'py', 'rs', 'go',
  'java', 'c', 'h', 'cpp', 'sh', 'bash', 'zsh', 'sql', 'rb', 'php', 'lua', 'kt', 'swift',
])
const DATA_EXTS = new Set(['json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'lock'])

/** 文件行首图标：按扩展名分四类，其余用通用文件图标（orca 文件树的同款做法）。 */
function FileKindIcon({ name }: { name: string }) {
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  const Icon = IMAGE_EXTS.has(ext)
    ? FileImage
    : TEXT_EXTS.has(ext)
      ? FileText
      : CODE_EXTS.has(ext)
        ? FileCode
        : DATA_EXTS.has(ext)
          ? FileJson
          : FileIcon
  return <Icon className="wsx-tree-icon" size={ICON_SIZE} aria-hidden="true" />
}

/** 窄栏文件树：目录 + 文件行统一虚拟化。目录点击折叠/展开，文件点击打开；右键菜单操作。 */
export function FileTree({ onOpenFile, onFileDeleted, onStartCreate }: TreeProps) {
  const dirs = useTreeStore((state) => state.dirs)
  const openDirs = useTreeStore((state) => state.openDirs)
  const selectedDirKey = useTreeStore((state) => state.selectedDirKey)
  const toggleDir = useTreeStore((state) => state.toggleDir)
  const selectDir = useTreeStore((state) => state.selectDir)
  const renameEntry = useTreeStore((state) => state.renameEntry)
  const removeEntry = useTreeStore((state) => state.removeEntry)
  const downloadEntry = useTreeStore((state) => state.downloadEntry)
  const uploadFiles = useTreeStore((state) => state.uploadFiles)
  const workspaceId = useTreeStore((state) => state.activeWorkspaceId)
  const workspaces = useTreeStore((state) => state.workspaces)
  const openTerminal = useTreeStore((state) => state.host.openTerminal)
  const locationOf = useTreeStore((state) => state.locationOf)
  const reportError = useTreeStore((state) => state.reportError)
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [dragTargetKey, setDragTargetKey] = useState<string | null>(null)
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)
  const [uploadingCount, setUploadingCount] = useState(0)
  const dragDepthRef = useRef(0)
  const { menu, menuContainer, openMenu, closeMenu } = useContextMenuState()

  const activeWorkspaceLabel = useMemo(
    () => workspaces.find((item) => item.id === workspaceId)?.label,
    [workspaces, workspaceId],
  )
  /** 根目录显示 workspace label，子级显示文件名/目录名（避免根节点露出 sha256 id）。 */
  const displayNameOf = (row: TreeRowData): string =>
    row.depth === 0 ? (activeWorkspaceLabel ?? keyName(row.key)) : keyName(row.key)

  const rootKey = workspaceId ? makeKey(workspaceId, []) : null
  const rows = useMemo(() => flattenOpen(openDirs, dirs, rootKey), [openDirs, dirs, rootKey])
  const snapshot = useGitStore((state) => state.snapshot)
  const badges = useMemo(
    () => (snapshot && workspaceId ? badgeMapOf(snapshot.changes) : null),
    [snapshot, workspaceId],
  )
  const ignored = useMemo(
    () => (snapshot ? ignoredSetOf(snapshot.ignored) : null),
    [snapshot],
  )
  const parentRef = useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 24,
    overscan: 12,
  })

  const submitRename = async (key: string, name: string): Promise<void> => {
    setEditingKey(null)
    if (!name.trim() || name === keyName(key)) return
    await renameEntry(key, name.trim())
  }

  /** 目标所在目录：目录行取自身，文件行取其父目录（缺省回退 workspace 根）。 */
  const targetDirOfRow = (row: TreeRowData): string => {
    if (row.kind === 'dir') return row.key
    return keyToParent(row.key)?.parentKey ?? (workspaceId ? makeKey(workspaceId, []) : row.key)
  }

  /** 空白处右键/拖拽释放时的目标目录：若当前选中行存在则取其所在目录，否则取当前 workspace 根。 */
  const blankTargetDir = (): string | null => {
    if (!workspaceId) return null
    const rootKey = makeKey(workspaceId, [])
    if (!selectedDirKey) return rootKey
    const hit = rows.find((item) => item.key === selectedDirKey)
    if (hit) return targetDirOfRow(hit)
    return dirs[selectedDirKey] ? selectedDirKey : (keyToParent(selectedDirKey)?.parentKey ?? rootKey)
  }

  /** 判断拖拽事件是否携带文件。 */
  const hasDraggedFiles = (event: DragEvent<HTMLElement>): boolean => {
    const types = event.dataTransfer?.types
    if (types && Array.from(types).includes('Files')) return true
    return (event.dataTransfer?.files?.length ?? 0) > 0
  }

  const resetDragState = (): void => {
    dragDepthRef.current = 0
    setIsDraggingFiles(false)
    setDragTargetKey(null)
  }

  const dropTargetLabel = (key: string | null): string => {
    if (!key || !workspaceId) return activeWorkspaceLabel ?? '当前目录'
    if (key === makeKey(workspaceId, [])) return activeWorkspaceLabel ?? '根目录'
    return keyName(key)
  }

  const handleTreeDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    if (!hasDraggedFiles(event)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setIsDraggingFiles(true)
    if (!dragTargetKey) setDragTargetKey(blankTargetDir())
  }

  const handleTreeDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!hasDraggedFiles(event)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    if (!isDraggingFiles) setIsDraggingFiles(true)
    if (!dragTargetKey) setDragTargetKey(blankTargetDir())
  }

  const handleTreeDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (!isDraggingFiles && dragDepthRef.current === 0) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setIsDraggingFiles(false)
      setDragTargetKey(null)
    }
  }

  const handleDropToDir = (event: DragEvent<HTMLElement>, explicitTargetKey?: string): void => {
    if (!hasDraggedFiles(event)) return
    event.preventDefault()
    event.stopPropagation()
    const targetDir = explicitTargetKey ?? dragTargetKey ?? blankTargetDir()
    const files = Array.from(event.dataTransfer?.files ?? [])
    resetDragState()
    if (!targetDir || files.length === 0) return
    setUploadingCount((count) => count + files.length)
    void uploadFiles(targetDir, files).finally(() => {
      setUploadingCount((count) => Math.max(0, count - files.length))
    })
  }

  const copyToClipboard = (text: string): void => {
    void copyText(text).catch((error: unknown) =>
      reportError(error instanceof Error ? error.message : String(error)),
    )
  }

  /**
   * 行右键菜单：
   * 新建文件、新建目录
   * ----
   * 复制路径、复制相对路径、下载（远程目录若注入了 openTerminal 则附带「在此打开终端」）
   * ----
   * 重命名、删除（删除走菜单内确认行）
   */
  const rowMenu = (row: TreeRowData, x: number, y: number): void => {
    selectDir(row.key)
    const isRoot = rows[0]?.key === row.key
    const targetDir = targetDirOfRow(row)
    const location = locationOf(row.key)
    const fullPath =
      location?.scheme === 'file' ? location.path : (location?.uri ?? keySegments(row.key).path.join('/'))
    const relPath = rowRelPathOf(workspaceId ?? '', row.key) || '.'

    const items: MenuItem[] = [
      { label: '新建文件', onSelect: () => onStartCreate('file', targetDir) },
      { label: '新建目录', onSelect: () => onStartCreate('dir', targetDir) },
      { type: 'separator' },
      { label: '复制路径', onSelect: () => copyToClipboard(fullPath) },
      { label: '复制相对路径', onSelect: () => copyToClipboard(relPath) },
      { label: '下载', onSelect: () => void downloadEntry(row.key) },
    ]
    // 远程目录才有「在此打开终端」：本机终端不归 tmux-web 管，宿主没接线时也不显示。
    if (row.kind === 'dir' && openTerminal && location?.scheme === 'ssh' && location.device) {
      items.push({
        label: '在此打开终端',
        onSelect: () => {
          openTerminal({ device: location.device!, cwd: location.path }).catch((error: unknown) =>
            reportError(error instanceof Error ? error.message : String(error)),
          )
        },
      })
    }
    if (!isRoot) {
      items.push({ type: 'separator' })
      items.push({ label: '重命名', onSelect: () => setEditingKey(row.key) })
      items.push({
        label: '删除',
        danger: true,
        onSelect: () => {
          const label = row.kind === 'dir' ? '目录内容将被递归删除' : '文件将直接删除'
          const confirmItems: MenuItem[] = [
            {
              label: '删除',
              danger: true,
              onSelect: () => {
                void removeEntry(row.key)
                if (row.kind === 'file') onFileDeleted(row.key)
              },
            },
            { label: '取消', onSelect: () => {} },
          ]
          openMenu(x, y, confirmItems, `删除「${keyName(row.key)}」？${label}，不可恢复。`)
        },
      })
    }
    openMenu(x, y, items)
  }

  /** 侧边栏文件树空白区域右键菜单：新建文件、新建目录。 */
  const blankMenu = (x: number, y: number): void => {
    const targetDir = blankTargetDir()
    if (!targetDir) return
    openMenu(x, y, [
      { label: '新建文件', onSelect: () => onStartCreate('file', targetDir) },
      { label: '新建目录', onSelect: () => onStartCreate('dir', targetDir) },
    ])
  }

  return (
    <>
      <div
        ref={parentRef}
        className={isDraggingFiles ? 'wsx-tree wsx-tree--drag-over' : 'wsx-tree'}
        style={{ overflow: 'auto', flex: 1, minHeight: 0 }}
        onDragEnter={handleTreeDragEnter}
        onDragOver={handleTreeDragOver}
        onDragLeave={handleTreeDragLeave}
        onDrop={(event) => handleDropToDir(event)}
        onContextMenu={(event) => {
          event.preventDefault()
          event.stopPropagation()
          blankMenu(event.clientX, event.clientY)
        }}
      >
        {isDraggingFiles || uploadingCount > 0 ? (
          <div className="wsx-tree-drop-hint" role="status">
            {isDraggingFiles
              ? `释放以上传到「${dropTargetLabel(dragTargetKey)}」`
              : `正在上传 ${uploadingCount} 个文件…`}
          </div>
        ) : null}
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const row = rows[virtualRow.index]!
            const selected = selectedDirKey === row.key || editingKey === row.key
            const rowTargetDir = targetDirOfRow(row)
            const isDropTarget = isDraggingFiles && row.kind === 'dir' && dragTargetKey === row.key
            const relPath = rowRelPathOf(workspaceId!, row.key)
            const badge = badges?.get(relPath) ?? null
            const isIgnored = ignored ? isPathIgnored(relPath, ignored) : false
            const rowClasses = [
              'wsx-tree-row',
              selected ? 'wsx-tree-row--selected' : '',
              isIgnored ? 'wsx-tree-row--ignored' : '',
              isDropTarget ? 'wsx-tree-row--drop-target' : '',
            ].filter(Boolean).join(' ')
            const nameClasses = [
              'wsx-tree-name',
              row.kind === 'dir' ? '' : 'wsx-tree-name--file',
              badge && !isIgnored ? `wsx-git-tone--${badge.tone}` : '',
            ].filter(Boolean).join(' ')
            const titleText = badge
              ? `${displayNameOf(row)} · git ${badge.code}`
              : isIgnored
                ? `${displayNameOf(row)} · git ignored`
                : displayNameOf(row)
            return (
              <div
                key={row.key}
                data-index={virtualRow.index}
                ref={virtualizer.measureElement}
                className={rowClasses}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 4,
                  right: 4,
                  transform: `translateY(${virtualRow.start}px)`,
                  paddingLeft: row.depth * ROW_INDENT,
                }}
                onDragOver={(event) => {
                  if (!hasDraggedFiles(event)) return
                  event.preventDefault()
                  event.stopPropagation()
                  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
                  if (!isDraggingFiles) setIsDraggingFiles(true)
                  if (dragTargetKey !== rowTargetDir) setDragTargetKey(rowTargetDir)
                }}
                onDrop={(event) => handleDropToDir(event, rowTargetDir)}
                onContextMenu={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  rowMenu(row, event.clientX, event.clientY)
                }}
              >
                {editingKey === row.key ? (
                  <RowRenameInput initial={keyName(row.key)} onDone={(name) => void submitRename(row.key, name)} />
                ) : (
                  <button
                    type="button"
                    className="wsx-tree-row-main"
                    onClick={() => {
                      selectDir(row.key)
                      if (row.kind === 'dir') void toggleDir(row.key)
                      else onOpenFile(row.key)
                    }}
                    onDoubleClick={() => {
                      if (row.depth > 0) setEditingKey(row.key)
                    }}
                    aria-expanded={row.kind === 'dir' ? row.isOpen : undefined}
                    title={titleText}
                  >
                    <span className="wsx-tree-caret">
                      {row.kind === 'dir' ? (
                        <ChevronRight
                          className={row.isOpen ? 'wsx-tree-chevron wsx-tree-chevron--open' : 'wsx-tree-chevron'}
                          size={ICON_SIZE}
                          aria-hidden="true"
                        />
                      ) : null}
                    </span>
                    {row.kind === 'dir' ? (
                      row.isOpen ? (
                        <FolderOpen className="wsx-tree-icon" size={ICON_SIZE} aria-hidden="true" />
                      ) : (
                        <Folder className="wsx-tree-icon" size={ICON_SIZE} aria-hidden="true" />
                      )
                    ) : (
                      <FileKindIcon name={keyName(row.key)} />
                    )}
                    <span className={nameClasses}>
                      {displayNameOf(row)}
                    </span>
                    {badges ? <GitBadge badge={badge} /> : null}
                    {row.kind === 'dir' && dirs[row.key]?.status === 'loading' ? (
                      <span className="wsx-tree-loading" role="status" aria-label="正在加载">
                        <Loader2 className="wsx-spin" size={ICON_SIZE} aria-hidden="true" />
                      </span>
                    ) : null}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </div>
      <ContextMenu state={menu} onClose={closeMenu} container={menuContainer} />
    </>
  )
}

function RowRenameInput({ initial, onDone }: { initial: string; onDone: (name: string) => void }) {
  const [value, setValue] = useState(initial)
  return (
    <input
      className="wsx-tree-rename"
      value={value}
      autoFocus
      onFocus={(event) => event.target.select()}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => onDone(value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onDone(value)
        if (event.key === 'Escape') onDone(initial)
      }}
    />
  )
}
