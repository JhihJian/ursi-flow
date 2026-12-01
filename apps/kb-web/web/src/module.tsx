import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { copyText } from '@ursi/clipboard'
import { DirCompleter } from '@ursi/directory-picker'
import { build } from '@ursi/location'
import { ContextMenu, Dialog, SidebarGroup, SidebarRow, type MenuState } from '@ursi/sidebar'
import type { EntityProvider } from '@ursi/entity'
import type { ModuleSidebarProps, WorkspaceAction, WorkspaceModule } from '@ursi/workspace-shell'
import { SidebarFrame, useWorkspace } from '@ursi/workspace-shell'
import { version } from '../package.json'
import {
  buildDefaultEntryTemplate,
  buildKnowledgeTree,
  buildRevisePrompt,
  computeSiblingNavigation,
  type KbFolderNode,
  type KbTemplatePreset,
} from './annotations'
import {
  KbAnnotationTray,
  KbDiffView,
  KbRenderedMarkdownView,
} from './markdown-view'
import { KbPrReviewView } from './pr-review-view'
import { createKbController, KbProvider, useKbStore, type KbController } from './store'
import type {
  KbCatalogItem,
  KbCommands,
  KbEntryKind,
  KbModuleHost,
  KbPendingChange,
} from './types'

export type {
  KbAnnotation,
  KbCatalogItem,
  KbCatalogQueryParams,
  KbCommands,
  KbDocItem,
  KbEntryDetail,
  KbEntryKind,
  KbModuleHost,
  KbOverviewResponse,
  KbPendingChange,
  KbSearchSnippet,
  KbSectionSummary,
} from './types'

/** 本模块发布到工作区外壳的全局唯一选中类型。 */
export const KB_ENTRY_KIND = 'kb.entry'

export interface KbModuleOptions {
  apiBaseUrl?: string
  storageKey?: string
  host?: KbModuleHost
}

export interface CreateDialogRequest {
  folderPrefix: string
  preset: KbTemplatePreset
}

// ---------------------------------------------------------------------------
// 递归渲染多级专题目录节点（INDEX.md 置顶 + 长文/词条徽标）
// ---------------------------------------------------------------------------

function KbFolderTreeSection({
  node,
  selectedPath,
  pendingPaths,
  closedGroups,
  onToggleGroup,
  onSelectEntry,
  onFolderContextMenu,
  onEntryContextMenu,
}: {
  node: KbFolderNode
  selectedPath: string | null
  pendingPaths: Set<string>
  closedGroups: Record<string, boolean>
  onToggleGroup: (prefix: string) => void
  onSelectEntry: (item: KbCatalogItem) => void
  onFolderContextMenu: (e: React.MouseEvent, node: KbFolderNode) => void
  onEntryContextMenu: (e: React.MouseEvent, item: KbCatalogItem) => void
}) {
  const isOpen = !closedGroups[node.prefix]
  return (
    <SidebarGroup
      label={node.name}
      title={node.prefix}
      open={isOpen}
      onToggle={() => onToggleGroup(node.prefix)}
      onContextMenu={(e) => onFolderContextMenu(e, node)}
      trailing={<span className="kb-group-count">{node.totalCount}</span>}
    >
      {node.entries.map((item) => {
        const hasPendingOverlay = pendingPaths.has(item.path)
        const kindBadge = item.isIndex
          ? '总纲'
          : item.kind === 'article'
            ? `${item.sections.length}节`
            : null
        return (
          <SidebarRow
            key={item.path}
            active={selectedPath === item.path}
            className={`kb-entry-row${item.isIndex ? ' is-index-row' : ''}`}
            label={item.title}
            meta={item.when || item.path}
            title={`${item.path}\n体裁: ${item.isIndex ? '专题总纲' : item.kind === 'article' ? '体系长文' : '原子词条'}\n触发条件: ${item.when}`}
            trailing={
              hasPendingOverlay ? (
                <span className="kb-dot-modified" title="工作区有未提交修改" />
              ) : kindBadge ? (
                <span className={`kb-kind-chip${item.isIndex ? ' is-index' : ''}`}>
                  {kindBadge}
                </span>
              ) : undefined
            }
            onClick={() => onSelectEntry(item)}
            onContextMenu={(e) => onEntryContextMenu(e, item)}
          />
        )
      })}
      {node.children.map((child) => (
        <KbFolderTreeSection
          key={child.prefix}
          node={child}
          selectedPath={selectedPath}
          pendingPaths={pendingPaths}
          closedGroups={closedGroups}
          onToggleGroup={onToggleGroup}
          onSelectEntry={onSelectEntry}
          onFolderContextMenu={onFolderContextMenu}
          onEntryContextMenu={onEntryContextMenu}
        />
      ))}
    </SidebarGroup>
  )
}

// ---------------------------------------------------------------------------
// 侧边栏：上方「待审变更 (Working Tree)」+ 下方「多级专题与词条树 (Git HEAD)」
// ---------------------------------------------------------------------------

export function KbSidebar({
  collapsed,
  collapse,
  expand,
  host,
  onOpenCreateDialog,
  onOpenConfigDialog,
}: ModuleSidebarProps & {
  host: KbModuleHost
  onOpenCreateDialog: (req: CreateDialogRequest) => void
  onOpenConfigDialog: () => void
}) {
  const {
    overview,
    selectedPath,
    busyAction,
    agentTarget,
    remoteStatus,
    prs,
    prsMessage,
    selectedPrNumber,
    openEntry,
    controller,
  } = useKbStore()
  const hasAgent = Boolean(host.dispatchAgent || host.prompt)
  const { selection, select } = useWorkspace()
  const containerRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [kindFilter, setKindFilter] = useState<'all' | KbEntryKind>('all')
  const [activeTag, setActiveTag] = useState<string | null>(null)
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>({})
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [tidyDialogFolder, setTidyDialogFolder] = useState<string | null>(null)
  const [tidyNote, setTidyNote] = useState('')

  const pendingChanges = overview?.pendingChanges ?? []
  const headEntries = overview?.headEntries ?? []
  const allTags = overview?.allTags ?? []

  const pendingPaths = useMemo(
    () => new Set(pendingChanges.map((p) => p.path)),
    [pendingChanges],
  )

  const handleSelectPath = useCallback(
    (path: string, title: string, isPending: boolean) => {
      openEntry(path, isPending ? 'diff' : 'read')
      select({
        kind: KB_ENTRY_KIND,
        id: path,
        label: `${title} (${path})`,
      })
    },
    [openEntry, select],
  )

  useEffect(() => {
    if (!selectedPath && selection?.kind === KB_ENTRY_KIND) {
      select(null)
    }
  }, [selectedPath, selection, select])

  const filteredHead = useMemo(() => {
    const q = query.trim().toLowerCase()
    return headEntries.filter((item) => {
      if (kindFilter !== 'all' && item.kind !== kindFilter) return false
      if (activeTag && !item.tags.includes(activeTag)) return false
      if (!q) return true
      const secText = item.sections.map((s) => s.heading).join(' ')
      const hay = `${item.path} ${item.title} ${item.when} ${item.tags.join(' ')} ${secText}`.toLowerCase()
      return hay.includes(q)
    })
  }, [headEntries, kindFilter, activeTag, query])

  const tree = useMemo(() => buildKnowledgeTree(filteredHead), [filteredHead])

  const openMenuAt = useCallback((e: React.MouseEvent, next: Omit<MenuState, 'x' | 'y'>) => {
    e.preventDefault()
    const container = containerRef.current
    if (!container) return
    const rect = container.getBoundingClientRect()
    setMenu({
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
      ...next,
    })
  }, [])

  const handlePendingContextMenu = useCallback(
    (e: React.MouseEvent, item: KbPendingChange) => {
      const canApprove = item.status === 'D' || item.lintIssues.length === 0
      openMenuAt(e, {
        items: [
          {
            label: 'Approve 入库 (git commit)',
            disabled: !canApprove,
            reason: canApprove ? undefined : '存在未通过的格式门禁问题',
            onSelect: () => {
              void controller.approveEntry(item.path)
            },
          },
          {
            label: '复制相对路径',
            onSelect: () => {
              void copyText(item.path)
            },
          },
          { type: 'separator' },
          {
            label: 'Discard 丢弃未提交变更…',
            danger: true,
            onSelect: () => {
              setMenu({
                x: 16,
                y: 64,
                heading: `确认丢弃 ${item.path} 的未入库修改？`,
                items: [
                  {
                    label: '确认丢弃变更',
                    danger: true,
                    onSelect: () => {
                      void controller.discardEntry(item.path)
                    },
                  },
                ],
              })
            },
          },
        ],
      })
    },
    [controller, openMenuAt],
  )

  const handleFolderContextMenu = useCallback(
    (e: React.MouseEvent, node: KbFolderNode) => {
      const folderDir = node.prefix.replace(/\/+$/, '')
      openMenuAt(e, {
        items: [
          {
            label: '新建原子词条 (Card)',
            onSelect: () => onOpenCreateDialog({ folderPrefix: node.prefix, preset: 'card' }),
          },
          {
            label: '新建体系长文 (Article)',
            onSelect: () => onOpenCreateDialog({ folderPrefix: node.prefix, preset: 'article' }),
          },
          {
            label: '创建本目录总纲 (INDEX.md)',
            disabled: node.hasIndex,
            reason: node.hasIndex ? '该目录已存在 INDEX.md' : undefined,
            onSelect: () => onOpenCreateDialog({ folderPrefix: node.prefix, preset: 'index' }),
          },
          { type: 'separator' },
          {
            label: '整理此专题 (Tidy)…',
            disabled: !hasAgent || Boolean(busyAction),
            reason: !hasAgent ? '未注入 Agent 执行能力' : undefined,
            onSelect: () => {
              setTidyNote('')
              setTidyDialogFolder(node.prefix)
            },
          },
          {
            label: '在文件栏打开目录',
            disabled: !host.openInFiles || !overview?.rootDir,
            onSelect: () => {
              if (!host.openInFiles || !overview?.rootDir) return
              const abs = `${overview.rootDir}/${folderDir}`
              void host.openInFiles({
                uri: build('file', abs).uri,
                source: '知识库',
                label: node.name,
              })
            },
          },
        ],
      })
    },
    [busyAction, host, onOpenCreateDialog, openMenuAt, overview?.rootDir],
  )

  const handleHeadEntryContextMenu = useCallback(
    (e: React.MouseEvent, item: KbCatalogItem) => {
      openMenuAt(e, {
        items: [
          {
            label: '打开并阅读',
            onSelect: () => handleSelectPath(item.path, item.title, false),
          },
          {
            label: '复制文档路径',
            onSelect: () => {
              void copyText(item.path)
            },
          },
          {
            label: '在文件栏定位文件',
            disabled: !host.openInFiles || !overview?.rootDir,
            onSelect: () => {
              if (!host.openInFiles || !overview?.rootDir) return
              void host.openInFiles({
                uri: build('file', overview.rootDir).uri,
                filePath: `${overview.rootDir}/${item.path}`,
                source: '知识库',
                label: item.path,
              })
            },
          },
          { type: 'separator' },
          {
            label: '删除文档…',
            danger: true,
            onSelect: () => {
              setMenu({
                x: 16,
                y: 80,
                heading: `在工作区标记删除 ${item.path}？`,
                items: [
                  {
                    label: '标记删除（进入待审变更）',
                    danger: true,
                    onSelect: () => {
                      void controller.deleteEntryPath(item.path, false)
                    },
                  },
                ],
              })
            },
          },
        ],
      })
    },
    [controller, handleSelectPath, host, openMenuAt, overview?.rootDir],
  )

  const toggleGroup = useCallback((prefix: string) => {
    setClosedGroups((prev) => ({ ...prev, [prefix]: !prev[prefix] }))
  }, [])

  return (
    <div className="kb-module kb-sidebar" ref={containerRef}>
      <SidebarFrame
        title="知识库"
        collapsed={collapsed}
        collapse={collapse}
        expand={expand}
        items={[
          { label: '待审', value: String(pendingChanges.length) },
          { label: '已入库', value: String(headEntries.length) },
        ]}
      >
        <div className="kb-sidebar-inner">
          <div className="kb-sidebar-toolbar">
            <input
              type="search"
              className="kb-sidebar-search"
              placeholder="搜标题、章节、触发条件或路径…"
              aria-label="搜索知识库"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="button"
              className="kb-icon-btn"
              title="新建知识（词条 / 长文 / 专题总纲）"
              onClick={() => onOpenCreateDialog({ folderPrefix: '', preset: 'card' })}
            >
              +
            </button>
            <button
              type="button"
              className="kb-icon-btn"
              title="刷新知识库状态"
              onClick={() => void controller.refreshOverview(true)}
            >
              ↻
            </button>
            <button
              type="button"
              className="kb-icon-btn"
              title="切换知识库根目录"
              onClick={onOpenConfigDialog}
            >
              ⚙
            </button>
          </div>

          <div className="kb-filter-bar">
            <div className="kb-remote-strip" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 6, fontSize: 12 }}>
              {remoteStatus?.hasOrigin ? (
                <>
                  <span className="kb-entry-path" title={remoteStatus.remoteUrl ?? ''}>
                    GitHub · {remoteStatus.branch ?? 'main'}
                    {remoteStatus.behind > 0 ? ` ↓${remoteStatus.behind}` : ''}
                    {remoteStatus.ahead > 0 ? ` ↑${remoteStatus.ahead}` : ''}
                  </span>
                  <button
                    type="button"
                    className="kb-mini-btn"
                    disabled={Boolean(busyAction)}
                    title="从 origin 拉取最新 main"
                    onClick={() => void controller.pullMain()}
                  >
                    {busyAction === 'pull' ? '拉取中…' : 'Pull'}
                  </button>
                </>
              ) : (
                <>
                  <span className="kb-entry-path">纯本地仓（未绑定 GitHub）</span>
                  <button
                    type="button"
                    className="kb-mini-btn"
                    onClick={onOpenConfigDialog}
                  >
                    绑定 / 克隆
                  </button>
                </>
              )}
            </div>
            {remoteStatus?.hasOrigin && prsMessage ? (
              <div
                className="kb-entry-path"
                style={{ fontSize: 11, marginBottom: 6, opacity: 0.8 }}
                title={prsMessage}
              >
                PR 不可用：{prsMessage}
              </div>
            ) : null}
            <div className="kb-kind-switch" role="group" aria-label="知识体裁过滤">
              {(
                [
                  ['all', '全部'],
                  ['article', '体系长文'],
                  ['card', '词条'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`kb-kind-filter-btn${kindFilter === k ? ' is-active' : ''}`}
                  onClick={() => setKindFilter(k)}
                >
                  {label}
                </button>
              ))}
            </div>

            {allTags.length > 0 ? (
              <div className="kb-tag-strip" role="list" aria-label="标签筛选">
                {activeTag ? (
                  <button
                    type="button"
                    className="kb-tag-chip is-active"
                    onClick={() => setActiveTag(null)}
                  >
                    {activeTag} ×
                  </button>
                ) : (
                  allTags.slice(0, 6).map((t) => (
                    <button
                      key={t.tag}
                      type="button"
                      className="kb-tag-chip"
                      title={`按标签 ${t.tag} 筛选 (${t.count})`}
                      onClick={() => setActiveTag(t.tag)}
                    >
                      {t.tag}
                    </button>
                  ))
                )}
              </div>
            ) : null}
          </div>

          <div className="kb-sidebar-list">
            {/* 0. GitHub Open PRs（PR 评审队列） */}
            {prs.length > 0 ? (
              <SidebarGroup
                label="待审 PRs"
                title="GitHub 仓库中的 Open Pull Requests（审阅通过并 Merge 后合入 main）"
                open={!closedGroups['__prs__']}
                onToggle={() => toggleGroup('__prs__')}
                trailing={<span className="kb-count-pill is-pending">{prs.length}</span>}
              >
                {prs.map((pr) => (
                  <SidebarRow
                    key={`pr:${pr.number}`}
                    active={selectedPrNumber === pr.number}
                    className="kb-entry-row is-pending-row"
                    label={`#${pr.number} ${pr.title}`}
                    meta={`${pr.headRefName} · @${pr.author} · +${pr.additions}/-${pr.deletions}`}
                    trailing={<span className="kb-status-badge is-a">PR</span>}
                    onClick={() => {
                      select(null)
                      void controller.selectPr(pr.number)
                    }}
                  />
                ))}
              </SidebarGroup>
            ) : null}

            {/* 1. 待审变更（Working Tree Diff） */}
            {pendingChanges.length > 0 ? (
              <SidebarGroup
                label="待审变更"
                title="工作区未提交变更（对 Router 不可见，Approve 后入库生效）"
                open={!closedGroups['__pending__']}
                onToggle={() => toggleGroup('__pending__')}
                trailing={<span className="kb-count-pill is-pending">{pendingChanges.length}</span>}
              >
                {pendingChanges.map((item) => {
                  const hasLint = item.status !== 'D' && item.lintIssues.length > 0
                  const kindWord = item.isIndex
                    ? '总纲'
                    : item.kind === 'article'
                      ? '长文'
                      : '词条'
                  const statText =
                    item.status === 'D'
                      ? `${kindWord} · -${item.removedLines} 待删`
                      : `${kindWord} · +${item.addedLines}${
                          item.removedLines ? `/-${item.removedLines}` : ''
                        }${hasLint ? ` · 校验 ${item.lintIssues.length} 项` : ''}`
                  return (
                    <SidebarRow
                      key={`pending:${item.path}`}
                      active={selectedPath === item.path}
                      className="kb-entry-row is-pending-row"
                      label={item.title || item.path}
                      meta={`${item.path} · ${statText}`}
                      trailing={
                        <span
                          className={`kb-status-badge is-${item.status.toLowerCase()}${
                            hasLint ? ' has-lint' : ''
                          }`}
                          title={
                            hasLint
                              ? item.lintIssues.map((i) => i.message).join('；')
                              : `Git 工作区状态: ${item.status}`
                          }
                        >
                          {hasLint ? '!' : item.status}
                        </span>
                      }
                      onClick={() => handleSelectPath(item.path, item.title || item.path, true)}
                      onContextMenu={(e) => handlePendingContextMenu(e, item)}
                    />
                  )
                })}
              </SidebarGroup>
            ) : null}

            {/* 2. 多级专题与词条树（Git HEAD） */}
            {tree.rootEntries.length === 0 && tree.folders.length === 0 ? (
              <div className="kb-sidebar-empty">
                {headEntries.length === 0
                  ? '正式库（HEAD）暂无文档。点击右上角「+」创建专题总纲、体系长文或原子词条。'
                  : '没有匹配当前筛选条件的文档'}
              </div>
            ) : (
              <>
                {tree.rootEntries.map((item) => {
                  const hasPendingOverlay = pendingPaths.has(item.path)
                  const kindBadge = item.isIndex
                    ? '总纲'
                    : item.kind === 'article'
                      ? `${item.sections.length}节`
                      : null
                  return (
                    <SidebarRow
                      key={item.path}
                      active={selectedPath === item.path}
                      className={`kb-entry-row${item.isIndex ? ' is-index-row' : ''}`}
                      label={item.title}
                      meta={item.when || item.path}
                      trailing={
                        hasPendingOverlay ? (
                          <span className="kb-dot-modified" title="工作区有未提交修改" />
                        ) : kindBadge ? (
                          <span className={`kb-kind-chip${item.isIndex ? ' is-index' : ''}`}>
                            {kindBadge}
                          </span>
                        ) : undefined
                      }
                      onClick={() => handleSelectPath(item.path, item.title, false)}
                      onContextMenu={(e) => handleHeadEntryContextMenu(e, item)}
                    />
                  )
                })}
                {tree.folders.map((folder) => (
                  <KbFolderTreeSection
                    key={folder.prefix}
                    node={folder}
                    selectedPath={selectedPath}
                    pendingPaths={pendingPaths}
                    closedGroups={closedGroups}
                    onToggleGroup={toggleGroup}
                    onSelectEntry={(item) => handleSelectPath(item.path, item.title, false)}
                    onFolderContextMenu={handleFolderContextMenu}
                    onEntryContextMenu={handleHeadEntryContextMenu}
                  />
                ))}
              </>
            )}
          </div>
        </div>
      </SidebarFrame>

      <ContextMenu state={menu} onClose={() => setMenu(null)} container={containerRef.current} />

      <Dialog
        open={tidyDialogFolder !== null}
        title={`整理专题 · ${tidyDialogFolder || '全库根目录'}`}
        onClose={() => setTidyDialogFolder(null)}
        width={480}
      >
        <div className="kb-dialog-body">
          <p className="kb-dialog-desc">
            调用无头 Agent 对该专题执行双层归纳整理：把零散词条沉淀出的共性规律升华进 <code>INDEX.md</code> 或体系长文（<code>kind: article</code>），保留现场参数与标准步骤为精悍词条（<code>kind: card</code>）。所有修改均留在「待审变更」等待人工 Approve。
          </p>
          {host.dispatchAgent ? (
            <label className="kb-field-label">
              执行 Agent
              <select
                className="kb-input"
                value={agentTarget}
                onChange={(e) => controller.setAgentTarget(e.target.value as 'pi' | 'agy')}
              >
                <option value="pi">Pi (pi-web)</option>
                <option value="agy">Antigravity (agy-web)</option>
              </select>
            </label>
          ) : null}
          <label className="kb-field-label">
            附加整理意图（可选）
            <input
              type="text"
              className="kb-input"
              placeholder="例如：将近期网关排障词条中的共性原理归纳进 01-architecture.md…"
              value={tidyNote}
              onChange={(e) => setTidyNote(e.target.value)}
            />
          </label>
          <div className="kb-dialog-foot">
            <button
              type="button"
              className="kb-ghost-btn"
              onClick={() => setTidyDialogFolder(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="kb-primary-btn"
              disabled={Boolean(busyAction)}
              onClick={() => {
                const target = tidyDialogFolder ?? ''
                setTidyDialogFolder(null)
                void controller.tidyFolder(target, tidyNote)
              }}
            >
              开始整理
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 主工作区：体系长文大纲阅读 / 专题翻页 / Diff 把关 / 行内划线批注返工
// ---------------------------------------------------------------------------

export function KbWorkspace({
  host,
  onOpenCreateDialog,
  onOpenConfigDialog,
}: {
  host: KbModuleHost
  onOpenCreateDialog: (req: CreateDialogRequest) => void
  onOpenConfigDialog: () => void
}) {
  const {
    overview,
    error,
    notice,
    selectedPath,
    entryDetail,
    entryLoading,
    activeTab,
    busyAction,
    agentTarget,
    remoteStatus,
    selectedPrNumber,
    prDetail,
    prLoading,
    currentAnnotations,
    openEntry,
    controller,
  } = useKbStore()
  const hasAgent = Boolean(host.dispatchAgent || host.prompt)
  const { select } = useWorkspace()

  const [editorText, setEditorText] = useState('')
  const [commitMsg, setCommitMsg] = useState('')
  const [globalNote, setGlobalNote] = useState('')
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [copiedPrompt, setCopiedPrompt] = useState(false)

  useEffect(() => {
    setConfirmDiscard(false)
    setGlobalNote('')
    setCommitMsg('')
    if (entryDetail) {
      const sourceRaw = entryDetail.working?.raw || entryDetail.head?.raw || ''
      setEditorText(sourceRaw)
    }
  }, [entryDetail?.path, entryDetail?.working?.raw, entryDetail?.head?.raw])

  const activeDoc = useMemo(() => {
    if (!entryDetail) return null
    if (entryDetail.working && entryDetail.working.status !== 'D') {
      return entryDetail.working
    }
    return entryDetail.head
  }, [entryDetail])

  const siblingNav = useMemo(() => {
    if (!entryDetail || !overview) return undefined
    return computeSiblingNavigation(overview.headEntries, entryDetail.path)
  }, [entryDetail, overview])

  const lintIssues = entryDetail?.working?.lintIssues ?? []
  const isDeletedPending = entryDetail?.working?.status === 'D'
  const canApprove =
    Boolean(entryDetail?.working) && (isDeletedPending || lintIssues.length === 0)
  const hasFeedback = currentAnnotations.length > 0 || Boolean(globalNote.trim())

  const articleCount = useMemo(
    () => (overview?.headEntries ?? []).filter((e) => e.kind === 'article').length,
    [overview?.headEntries],
  )
  const cardCount = useMemo(
    () => (overview?.headEntries ?? []).filter((e) => e.kind === 'card').length,
    [overview?.headEntries],
  )

  const handleCopyRevisePrompt = () => {
    if (!entryDetail || !overview) return
    const text = buildRevisePrompt({
      rootDir: overview.rootDir,
      path: entryDetail.path,
      kind: activeDoc?.kind,
      annotations: currentAnnotations,
      lintIssues,
      globalNote,
    })
    void copyText(text).then(() => {
      setCopiedPrompt(true)
      setTimeout(() => setCopiedPrompt(false), 1600)
    })
  }

  const handleNavigateSibling = useCallback(
    (item: KbCatalogItem) => {
      openEntry(item.path, 'read')
      select({
        kind: KB_ENTRY_KIND,
        id: item.path,
        label: `${item.title} (${item.path})`,
      })
    },
    [openEntry, select],
  )

  return (
    <div className="kb-module kb-workspace">
      {error ? (
        <div className="kb-banner is-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="kb-mini-btn"
            onClick={() => controller.clearError()}
          >
            关闭
          </button>
        </div>
      ) : null}

      {notice ? (
        <div className="kb-banner is-notice">
          <span>{notice}</span>
          <button
            type="button"
            className="kb-mini-btn"
            onClick={() => controller.setNotice(null)}
          >
            知道了
          </button>
        </div>
      ) : null}

      {selectedPrNumber !== null ? (
        prLoading || !prDetail ? (
          <div className="kb-loading">正在读取 PR #{selectedPrNumber}…</div>
        ) : (
          <KbPrReviewView detail={prDetail} host={host} />
        )
      ) : !selectedPath ? (
        <div className="kb-home-empty">
          <div className="kb-home-card">
            <h2 className="kb-serif-title">体系文章 + 原子词条 知识把关台</h2>
            <p className="kb-home-lead">
              用 <strong>专题总纲（INDEX.md）与体系长文（Article）</strong> 立住架构原理，用 <strong>原子词条（Card）</strong> 沉淀现场参数与排障经验；Router Agent 只读 <code>Git HEAD</code> 真知并支持按 <code>#章节</code> 精确切片。
            </p>
            <dl className="kb-home-facts">
              <div>
                <dt>知识库位置</dt>
                <dd>{overview?.kbHome ?? '加载中…'}</dd>
              </div>
              <div>
                <dt>HEAD 版本</dt>
                <dd>{overview?.headSha ? overview.headSha.slice(0, 8) : '空仓（尚无提交）'}</dd>
              </div>
              <div>
                <dt>已入库构成</dt>
                <dd>
                  长文 {articleCount} 篇 · 词条 {cardCount} 张
                </dd>
              </div>
              <div>
                <dt>待审变更</dt>
                <dd>{overview?.pendingChanges.length ?? 0} 项</dd>
              </div>
            </dl>
            <div className="kb-home-actions">
              <button
                type="button"
                className="kb-primary-btn"
                onClick={() => onOpenCreateDialog({ folderPrefix: '', preset: 'article' })}
              >
                + 新建体系长文
              </button>
              <button
                type="button"
                className="kb-ghost-btn"
                onClick={() => onOpenCreateDialog({ folderPrefix: '', preset: 'card' })}
              >
                + 新建原子词条
              </button>
              <button
                type="button"
                className="kb-ghost-btn"
                onClick={onOpenConfigDialog}
              >
                切换知识库目录
              </button>
              {hasAgent && (overview?.headEntries.length ?? 0) > 0 ? (
                <button
                  type="button"
                  className="kb-ghost-btn"
                  disabled={Boolean(busyAction)}
                  onClick={() => void controller.tidyFolder('')}
                >
                  全库归纳整理 (Tidy)
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : entryLoading || !entryDetail ? (
        <div className="kb-loading">正在读取 {selectedPath}…</div>
      ) : (
        <div className="kb-entry-shell">
          {/* 1. 顶栏：路径、体裁、行数/章节指标 + 自适应决策控件 */}
          <header className="kb-entry-header">
            <div className="kb-entry-header-top">
              <div className="kb-entry-identity">
                <span className="kb-entry-path">{entryDetail.path}</span>
                {activeDoc ? (
                  <span className="kb-pill">
                    {activeDoc.isIndex
                      ? '专题总纲 INDEX'
                      : activeDoc.kind === 'article'
                        ? `体系长文 ARTICLE · ${activeDoc.sections.length} 节`
                        : '原子词条 CARD'}
                  </span>
                ) : null}
                {entryDetail.working ? (
                  <span
                    className={`kb-pill is-pending is-${entryDetail.working.status.toLowerCase()}`}
                  >
                    待审 ·{' '}
                    {entryDetail.working.status === 'A'
                      ? '新增 A'
                      : entryDetail.working.status === 'M'
                        ? '修改 M'
                        : '删除 D'}
                  </span>
                ) : (
                  <span className="kb-pill is-approved">已入库 HEAD</span>
                )}
                {activeDoc ? (
                  <span
                    className={`kb-line-meter${
                      activeDoc.kind === 'card' && activeDoc.lineCount > 150 ? ' is-over' : ''
                    }`}
                  >
                    {activeDoc.kind === 'article'
                      ? `${activeDoc.lineCount} 行（单节 ≤ 200 行）`
                      : `${activeDoc.lineCount} / 150 行`}
                  </span>
                ) : null}
                {entryDetail.working && !isDeletedPending ? (
                  lintIssues.length === 0 ? (
                    <span className="kb-pill is-valid">格式合规 ✓</span>
                  ) : (
                    <span className="kb-pill is-invalid">
                      校验未过 ({lintIssues.length})
                    </span>
                  )
                ) : null}
              </div>

              <div className="kb-decision-bar">
                {activeTab === 'edit' ? (
                  <>
                    <button
                      type="button"
                      className="kb-ghost-btn"
                      disabled={Boolean(busyAction)}
                      onClick={() =>
                        controller.setActiveTab(entryDetail.working ? 'diff' : 'read')
                      }
                    >
                      取消编辑
                    </button>
                    <button
                      type="button"
                      className={remoteStatus?.hasOrigin ? 'kb-primary-btn' : 'kb-ghost-btn'}
                      disabled={Boolean(busyAction)}
                      onClick={() =>
                        void controller.saveEntryContent({
                          path: entryDetail.path,
                          content: editorText,
                          commit: false,
                        })
                      }
                    >
                      保存工作区草稿
                    </button>
                    {!remoteStatus?.hasOrigin ? (
                      <button
                        type="button"
                        className="kb-primary-btn"
                        disabled={Boolean(busyAction)}
                        onClick={() =>
                          void controller.saveEntryContent({
                            path: entryDetail.path,
                            content: editorText,
                            commit: true,
                            message: commitMsg || undefined,
                          })
                        }
                      >
                        保存并直接入库
                      </button>
                    ) : null}
                  </>
                ) : hasFeedback ? (
                  <>
                    {hasAgent && host.dispatchAgent ? (
                      <select
                        className="kb-ghost-btn"
                        aria-label="选择执行 Agent"
                        value={agentTarget}
                        disabled={Boolean(busyAction)}
                        onChange={(e) => controller.setAgentTarget(e.target.value as 'pi' | 'agy')}
                      >
                        <option value="pi">Pi</option>
                        <option value="agy">Agy</option>
                      </select>
                    ) : null}
                    {hasAgent ? (
                      <button
                        type="button"
                        className="kb-primary-btn"
                        disabled={Boolean(busyAction)}
                        onClick={() =>
                          void controller.reviseWithAgent(entryDetail.path, globalNote)
                        }
                      >
                        {busyAction === 'revise'
                          ? 'Agent 返工中…'
                          : `Revise 返工 (${currentAnnotations.length})`}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={hasAgent ? 'kb-ghost-btn' : 'kb-primary-btn'}
                      onClick={handleCopyRevisePrompt}
                    >
                      {copiedPrompt ? '已复制指令 ✓' : '复制返工指令'}
                    </button>
                  </>
                ) : entryDetail.working ? (
                  <>
                    {lintIssues.length > 0 && hasAgent ? (
                      <button
                        type="button"
                        className="kb-ghost-btn"
                        disabled={Boolean(busyAction)}
                        title="调用 Agent 自动修复结构门禁问题"
                        onClick={() => void controller.reviseWithAgent(entryDetail.path)}
                      >
                        {busyAction === 'revise' ? '修复中…' : 'AI 修复格式'}
                      </button>
                    ) : null}
                    {!isDeletedPending ? (
                      <button
                        type="button"
                        className="kb-ghost-btn"
                        disabled={Boolean(busyAction)}
                        onClick={() => controller.setActiveTab('edit')}
                      >
                        编辑源码
                      </button>
                    ) : null}
                    {confirmDiscard ? (
                      <>
                        <button
                          type="button"
                          className="kb-danger-btn"
                          disabled={Boolean(busyAction)}
                          onClick={() => {
                            setConfirmDiscard(false)
                            void controller.discardEntry(entryDetail.path)
                          }}
                        >
                          确认丢弃
                        </button>
                        <button
                          type="button"
                          className="kb-ghost-btn"
                          onClick={() => setConfirmDiscard(false)}
                        >
                          保留
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="kb-ghost-btn"
                        disabled={Boolean(busyAction)}
                        onClick={() => setConfirmDiscard(true)}
                      >
                        Discard 丢弃
                      </button>
                    )}
                    <button
                      type="button"
                      className="kb-primary-btn"
                      disabled={!canApprove || Boolean(busyAction)}
                      title={
                        !canApprove
                          ? `无法入库：${lintIssues.map((i) => i.message).join('；')}`
                          : '校验通过，执行单文件 git commit 合入正式库 HEAD'
                      }
                      onClick={() => void controller.approveEntry(entryDetail.path)}
                    >
                      {busyAction === 'approve' ? '入库中…' : 'Approve 入库'}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="kb-ghost-btn"
                      onClick={() => {
                        if (activeDoc?.raw) void copyText(activeDoc.raw)
                      }}
                    >
                      复制全文
                    </button>
                    <button
                      type="button"
                      className="kb-ghost-btn"
                      onClick={() => controller.setActiveTab('edit')}
                    >
                      编辑源码
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="kb-entry-meta-bar">
              <div className="kb-entry-meta-info">
                <h1 className="kb-entry-title">{activeDoc?.title || entryDetail.path}</h1>
                {activeDoc?.when ? (
                  <div className="kb-entry-when">
                    <span className="kb-meta-key">WHEN</span>
                    <span>{activeDoc.when}</span>
                  </div>
                ) : null}
                {activeDoc?.tags?.length ? (
                  <div className="kb-entry-tags">
                    {activeDoc.tags.map((tag) => (
                      <span key={tag} className="kb-tag-pill">
                        {tag}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>

              <nav className="kb-view-tabs" aria-label="文档视图切换">
                {entryDetail.working ? (
                  <button
                    type="button"
                    className={`kb-tab-btn${activeTab === 'diff' ? ' is-active' : ''}`}
                    onClick={() => controller.setActiveTab('diff')}
                  >
                    变更对比 Diff
                  </button>
                ) : null}
                {!isDeletedPending ? (
                  <button
                    type="button"
                    className={`kb-tab-btn${activeTab === 'read' ? ' is-active' : ''}`}
                    onClick={() => controller.setActiveTab('read')}
                  >
                    阅读与划线批注
                  </button>
                ) : null}
                {!isDeletedPending ? (
                  <button
                    type="button"
                    className={`kb-tab-btn${activeTab === 'edit' ? ' is-active' : ''}`}
                    onClick={() => controller.setActiveTab('edit')}
                  >
                    源码编辑
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`kb-tab-btn${activeTab === 'history' ? ' is-active' : ''}`}
                  onClick={() => controller.setActiveTab('history')}
                >
                  历史 ({entryDetail.commits.length})
                </button>
              </nav>
            </div>

            {lintIssues.length > 0 ? (
              <div className="kb-lint-panel" role="status">
                <strong>门禁校验未通过（修正后方可 Approve 入库）：</strong>
                <ul>
                  {lintIssues.map((iss, idx) => (
                    <li key={idx}>
                      <code>{iss.code}</code>：{iss.message}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </header>

          {/* 2. 主画布区 */}
          <div className="kb-entry-body">
            {activeTab === 'diff' && entryDetail.working ? (
              <KbDiffView
                diff={entryDetail.working.diff}
                annotations={currentAnnotations}
                onAddAnnotation={(ann) =>
                  controller.addAnnotation({ ...ann, path: entryDetail.path })
                }
              />
            ) : activeTab === 'edit' ? (
              <div className="kb-editor-pane">
                <div className="kb-editor-toolbar">
                  <span>
                    编辑 Markdown 源码（当前{' '}
                    {editorText ? editorText.replace(/\r\n/g, '\n').split('\n').length : 0} 行 ·
                    词条 ≤ 150 行 / 长文设 <code>kind: article</code> 按 <code>##</code> 分节且单节 ≤ 200 行）
                  </span>
                  {!remoteStatus?.hasOrigin ? (
                    <input
                      type="text"
                      className="kb-input kb-commit-msg-input"
                      placeholder="可选：直接入库时的提交说明…"
                      value={commitMsg}
                      onChange={(e) => setCommitMsg(e.target.value)}
                    />
                  ) : null}
                </div>
                <textarea
                  className="kb-source-textarea"
                  value={editorText}
                  onChange={(e) => setEditorText(e.target.value)}
                  spellCheck={false}
                />
              </div>
            ) : activeTab === 'history' ? (
              <div className="kb-history-pane">
                {entryDetail.commits.length === 0 ? (
                  <div className="kb-empty-note">该文档尚未提交进 Git HEAD</div>
                ) : (
                  <table className="kb-history-table">
                    <thead>
                      <tr>
                        <th>Commit</th>
                        <th>提交说明</th>
                        <th>提交时间</th>
                      </tr>
                    </thead>
                    <tbody>
                      {entryDetail.commits.map((c) => (
                        <tr key={c.sha}>
                          <td className="kb-mono">{c.shortSha}</td>
                          <td>{c.subject}</td>
                          <td className="kb-mono">{c.committedAt.slice(0, 19).replace('T', ' ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            ) : activeDoc ? (
              <KbRenderedMarkdownView
                entryPath={entryDetail.path}
                kind={activeDoc.kind}
                raw={activeDoc.raw}
                body={activeDoc.body}
                annotations={currentAnnotations}
                siblingNav={siblingNav}
                onNavigateEntry={handleNavigateSibling}
                onAddAnnotation={(ann) =>
                  controller.addAnnotation({ ...ann, path: entryDetail.path })
                }
              />
            ) : (
              <div className="kb-empty-note">该文档在工作区已被标记删除，请切换到 Diff 视图确认。</div>
            )}
          </div>

          {activeTab !== 'edit' && activeTab !== 'history' ? (
            <KbAnnotationTray
              annotations={currentAnnotations}
              globalNote={globalNote}
              onGlobalNoteChange={setGlobalNote}
              onRemove={(id) => controller.removeAnnotation(entryDetail.path, id)}
              onClearAll={() => {
                controller.clearAnnotations(entryDetail.path)
                setGlobalNote('')
              }}
            />
          ) : null}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 新建文档（支持 Card / Article / INDEX.md 三种预设）与根目录设置弹框
// ---------------------------------------------------------------------------

function KbDialogs({
  host,
  createReq,
  onCloseCreate,
  configOpen,
  onCloseConfig,
}: {
  host: KbModuleHost
  createReq: CreateDialogRequest | null
  onCloseCreate: () => void
  configOpen: boolean
  onCloseConfig: () => void
}) {
  const { overview, remoteStatus, busyAction, controller } = useKbStore()
  const { select } = useWorkspace()

  const [preset, setPreset] = useState<KbTemplatePreset>('card')
  const [newPath, setNewPath] = useState('')
  const [newTitle, setNewTitle] = useState('')
  const [newWhen, setNewWhen] = useState('')
  const [newTags, setNewTags] = useState('project:ursi-flow')
  const [commitImmediately, setCommitImmediately] = useState(false)
  const [formErr, setFormErr] = useState<string | null>(null)

  const [homeInput, setHomeInput] = useState('')
  const [cloneUrl, setCloneUrl] = useState('')
  const [remoteUrlInput, setRemoteUrlInput] = useState('')
  const [configTab, setConfigTab] = useState<'local' | 'clone'>('local')
  const [homeErr, setHomeErr] = useState<string | null>(null)

  const defaultPathForPreset = (folderPrefix: string, nextPreset: KbTemplatePreset): string => {
    const base = folderPrefix || 'topics/'
    if (nextPreset === 'index') return `${base}INDEX.md`
    if (nextPreset === 'article') return `${base}01-architecture.md`
    return `${folderPrefix || 'devices/'}untitled.md`
  }

  useEffect(() => {
    if (createReq !== null) {
      setPreset(createReq.preset)
      setNewPath(defaultPathForPreset(createReq.folderPrefix, createReq.preset))
      setNewTitle('')
      setNewWhen('')
      setNewTags('project:ursi-flow')
      setCommitImmediately(false)
      setFormErr(null)
    }
  }, [createReq])

  useEffect(() => {
    if (configOpen) {
      setHomeInput(overview?.kbHome ?? '')
      setRemoteUrlInput(remoteStatus?.remoteUrl ?? '')
      setCloneUrl('')
      setConfigTab('local')
      setHomeErr(null)
    }
  }, [configOpen, overview?.kbHome, remoteStatus?.remoteUrl])

  const handlePresetChange = (next: KbTemplatePreset) => {
    setPreset(next)
    setNewPath(defaultPathForPreset(createReq?.folderPrefix ?? '', next))
  }

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const cleanPath = newPath.trim().replace(/^\/+/, '')
    if (!cleanPath.endsWith('.md')) {
      setFormErr('文档路径必须以 .md 结尾（如 netops-gateway/01-architecture.md）')
      return
    }
    if (!newTitle.trim() || !newWhen.trim()) {
      setFormErr('请填写标题与 Router 触发条件（when）')
      return
    }
    const tags = newTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
    if (tags.length === 0) {
      setFormErr('请至少填写 1 个标签（如 project:ursi-flow, device:nm105）')
      return
    }
    const content = buildDefaultEntryTemplate({
      preset,
      title: newTitle,
      when: newWhen,
      tags,
    })
    const ok = await controller.saveEntryContent({
      path: cleanPath,
      content,
      commit: commitImmediately,
    })
    if (ok) {
      select({
        kind: KB_ENTRY_KIND,
        id: cleanPath,
        label: `${newTitle.trim()} (${cleanPath})`,
      })
      onCloseCreate()
    }
  }

  const applyNewHome = async (uriOrPath: string, optionalCloneUrl?: string) => {
    setHomeErr(null)
    if (uriOrPath.trim().startsWith('ssh://')) {
      setHomeErr('知识库根目录必须是本机目录（不支持 ssh://）')
      return
    }
    const ok = await controller.updateKbHome(uriOrPath, optionalCloneUrl)
    if (ok) {
      onCloseConfig()
    } else {
      setHomeErr(controller.getState().error ?? '保存失败')
    }
  }

  const applyBindRemote = async () => {
    setHomeErr(null)
    if (!remoteUrlInput.trim()) {
      setHomeErr('请输入 GitHub 远端地址')
      return
    }
    const ok = await controller.bindRemote(remoteUrlInput.trim())
    if (ok) {
      onCloseConfig()
    } else {
      setHomeErr(controller.getState().error ?? '绑定失败')
    }
  }

  return (
    <>
      <Dialog
        open={createReq !== null}
        title="新建结构化知识文档"
        onClose={onCloseCreate}
        width={520}
      >
        <form className="kb-module kb-dialog-body" onSubmit={(e) => void handleCreateSubmit(e)}>
          <div className="kb-preset-picker" role="radiogroup" aria-label="选择知识体裁">
            <button
              type="button"
              className={`kb-preset-card${preset === 'card' ? ' is-selected' : ''}`}
              onClick={() => handlePresetChange('card')}
            >
              <strong>原子词条 (Card)</strong>
              <span>≤150 行 · 设备参数、SOP、排障避坑</span>
            </button>
            <button
              type="button"
              className={`kb-preset-card${preset === 'article' ? ' is-selected' : ''}`}
              onClick={() => handlePresetChange('article')}
            >
              <strong>体系长文 (Article)</strong>
              <span>按 ## 分节 · 原理推演、架构与边界</span>
            </button>
            <button
              type="button"
              className={`kb-preset-card${preset === 'index' ? ' is-selected' : ''}`}
              onClick={() => handlePresetChange('index')}
            >
              <strong>专题总纲 (INDEX.md)</strong>
              <span>置顶导读 · 全局拓扑与章节路由表</span>
            </button>
          </div>

          <label className="kb-field-label">
            相对路径（支持多级专题目录，如 `netops-gateway/01-architecture.md`）
            <input
              type="text"
              className="kb-input kb-mono"
              value={newPath}
              onChange={(e) => setNewPath(e.target.value)}
            />
          </label>
          <label className="kb-field-label">
            标题（`title`）
            <input
              type="text"
              className="kb-input"
              placeholder={
                preset === 'article'
                  ? '例如：网关流量分流原理与链路设计'
                  : preset === 'index'
                    ? '例如：内网与边缘网关体系总纲'
                    : '例如：nm105 网关运维与 dae 热加载规程'
              }
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
            />
          </label>
          <label className="kb-field-label">
            触发条件（`when` · 写给 Router Agent 看何时必读本篇）
            <input
              type="text"
              className="kb-input"
              placeholder="例如：当任务涉及理解网关分流架构或评估规则改动影响时必读"
              value={newWhen}
              onChange={(e) => setNewWhen(e.target.value)}
            />
          </label>
          <label className="kb-field-label">
            三维坐标标签（`tags`，逗号分隔）
            <input
              type="text"
              className="kb-input kb-mono"
              placeholder="project:ursi-flow, device:nm105, role:netops"
              value={newTags}
              onChange={(e) => setNewTags(e.target.value)}
            />
          </label>
          {!remoteStatus?.hasOrigin ? (
            <label className="kb-checkbox-row">
              <input
                type="checkbox"
                checked={commitImmediately}
                onChange={(e) => setCommitImmediately(e.target.checked)}
              />
              <span>创建后直接提交进正式库 HEAD（不勾选则先进入待审区继续完善正文）</span>
            </label>
          ) : (
            <div className="kb-entry-path" style={{ fontSize: 12 }}>
              当前已绑定 GitHub 远端：文档将创建在工作区，请通过特性分支提交 PR 合并入库。
            </div>
          )}
          {formErr ? <div className="kb-inline-err">{formErr}</div> : null}
          <div className="kb-dialog-foot">
            <button type="button" className="kb-ghost-btn" onClick={onCloseCreate}>
              取消
            </button>
            <button type="submit" className="kb-primary-btn" disabled={Boolean(busyAction)}>
              创建文档
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={configOpen}
        title="知识库仓库与 GitHub 远端"
        onClose={onCloseConfig}
        width={560}
      >
        <div className="kb-module kb-dialog-body">
          <div className="kb-kind-switch" style={{ marginBottom: 8 }}>
            <button
              type="button"
              className={`kb-kind-filter-btn${configTab === 'local' ? ' is-active' : ''}`}
              onClick={() => setConfigTab('local')}
            >
              本地目录 / 绑定远端
            </button>
            <button
              type="button"
              className={`kb-kind-filter-btn${configTab === 'clone' ? ' is-active' : ''}`}
              onClick={() => setConfigTab('clone')}
            >
              从 GitHub 仓库克隆
            </button>
          </div>

          {configTab === 'clone' ? (
            <>
              <p className="kb-dialog-desc">
                从已有 GitHub 私有/公开仓库克隆到本地目录（复用本机 git SSH/凭据），并自动补齐 <code>AGENTS.md</code> 规范。
              </p>
              <label className="kb-field-label">
                GitHub 仓库地址（SSH / HTTPS）
                <input
                  type="text"
                  className="kb-input kb-mono"
                  placeholder="例如 git@github.com:your-name/my-kb.git"
                  value={cloneUrl}
                  onChange={(e) => setCloneUrl(e.target.value)}
                />
              </label>
              <label className="kb-field-label">
                本机存放目录或 `file://` URI
                <input
                  type="text"
                  className="kb-input kb-mono"
                  placeholder="例如 ~/.ursi/kb 或 /data/kb"
                  value={homeInput}
                  onChange={(e) => setHomeInput(e.target.value)}
                />
              </label>
              {homeErr ? <div className="kb-inline-err">{homeErr}</div> : null}
              <div className="kb-dialog-foot">
                <button type="button" className="kb-ghost-btn" onClick={onCloseConfig}>
                  取消
                </button>
                <button
                  type="button"
                  className="kb-primary-btn"
                  disabled={!cloneUrl.trim() || !homeInput.trim() || busyAction === 'config'}
                  onClick={() => void applyNewHome(homeInput, cloneUrl.trim())}
                >
                  {busyAction === 'config' ? '克隆中…' : '克隆并使用'}
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="kb-dialog-desc">
                接受本机位置契约 URI（<code>file:///abs/path</code>）或本机绝对路径；目录不存在时自动初始化为 Git 仓库并生成 <code>AGENTS.md</code>。
              </p>
              <label className="kb-field-label">
                绑定 GitHub 远端（`origin`，可选）
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    type="text"
                    className="kb-input kb-mono"
                    placeholder="例如 git@github.com:your-name/my-kb.git"
                    value={remoteUrlInput}
                    onChange={(e) => setRemoteUrlInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="kb-ghost-btn"
                    disabled={!remoteUrlInput.trim() || busyAction === 'remote'}
                    onClick={() => void applyBindRemote()}
                  >
                    {busyAction === 'remote' ? '绑定中…' : '绑定 origin'}
                  </button>
                </div>
              </label>
              {host.listDir ? (
                <DirCompleter
                  variant="dialog"
                  initial={overview?.kbHome ?? '~'}
                  listDir={host.listDir}
                  createDir={host.createDir}
                  submitLabel="使用此目录"
                  pending={busyAction === 'config'}
                  error={homeErr}
                  onPick={(uri) => void applyNewHome(uri)}
                  onCancel={onCloseConfig}
                />
              ) : (
                <>
                  <label className="kb-field-label">
                    本机目录路径或 `file://` URI
                    <input
                      type="text"
                      className="kb-input kb-mono"
                      placeholder="例如 /home/user/.ursi/kb 或 file:///data/kb"
                      value={homeInput}
                      onChange={(e) => setHomeInput(e.target.value)}
                    />
                  </label>
                  {homeErr ? <div className="kb-inline-err">{homeErr}</div> : null}
                  <div className="kb-dialog-foot">
                    <button type="button" className="kb-ghost-btn" onClick={onCloseConfig}>
                      取消
                    </button>
                    <button
                      type="button"
                      className="kb-primary-btn"
                      disabled={!homeInput.trim() || busyAction === 'config'}
                      onClick={() => void applyNewHome(homeInput)}
                    >
                      保存并重扫
                    </button>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </Dialog>
    </>
  )
}

function KbStatus() {
  const { overview, selectedPath } = useKbStore()
  const pending = overview?.pendingChanges.length ?? 0
  const head = overview?.headEntries.length ?? 0
  return (
    <span>
      知识库 已入库 {head} · 待审 {pending}
      {selectedPath ? ` · ${selectedPath}` : ''}
    </span>
  )
}

export function createKbModule(
  options: KbModuleOptions = {},
): WorkspaceModule & { commands: KbCommands; controller: KbController; entityProvider: EntityProvider } {
  const apiBaseUrl = options.apiBaseUrl ?? '/api/kb-web'
  const storageKey = options.storageKey ?? 'ursi.kb'
  const host: KbModuleHost = options.host ?? {}
  const controller = createKbController(apiBaseUrl, storageKey, host)

  const dialogListeners = new Set<() => void>()
  let dialogState: { createReq: CreateDialogRequest | null; configOpen: boolean } = {
    createReq: null,
    configOpen: false,
  }
  const setDialogs = (next: Partial<typeof dialogState>) => {
    dialogState = { ...dialogState, ...next }
    for (const fn of dialogListeners) fn()
  }

  function SidebarWithDialogs(props: ModuleSidebarProps) {
    const [, force] = useState(0)
    useEffect(() => {
      const fn = () => force((n) => n + 1)
      dialogListeners.add(fn)
      return () => {
        dialogListeners.delete(fn)
      }
    }, [])
    return (
      <KbSidebar
        {...props}
        host={host}
        onOpenCreateDialog={(req) => setDialogs({ createReq: req })}
        onOpenConfigDialog={() => setDialogs({ configOpen: true })}
      />
    )
  }

  function WorkspaceWithDialogs() {
    const [, force] = useState(0)
    useEffect(() => {
      const fn = () => force((n) => n + 1)
      dialogListeners.add(fn)
      return () => {
        dialogListeners.delete(fn)
      }
    }, [])
    return (
      <>
        <KbWorkspace
          host={host}
          onOpenCreateDialog={(req) => setDialogs({ createReq: req })}
          onOpenConfigDialog={() => setDialogs({ configOpen: true })}
        />
        <KbDialogs
          host={host}
          createReq={dialogState.createReq}
          onCloseCreate={() => setDialogs({ createReq: null })}
          configOpen={dialogState.configOpen}
          onCloseConfig={() => setDialogs({ configOpen: false })}
        />
      </>
    )
  }

  const actions: WorkspaceAction[] = [
    {
      id: 'kb.approve',
      label: 'Approve 入库',
      appliesTo: (sel) => sel?.kind === KB_ENTRY_KIND,
      disabledReason: (sel) => {
        if (!sel) return '未选中文档'
        const pending = controller
          .getState()
          .overview?.pendingChanges.find((p) => p.path === sel.id)
        if (!pending) return '该文档已在正式库 HEAD 中，无未提交变更'
        if (pending.status !== 'D' && pending.lintIssues.length > 0) {
          return `门禁校验未通过：${pending.lintIssues[0]?.message}`
        }
        return null
      },
      confirm: (sel) => `确认将文档 ${sel.id} 提交进知识库 Git HEAD（对 Router Agent 生效）？`,
      run: async (sel) => {
        if (!sel) return
        await controller.approveEntry(sel.id)
      },
    },
    {
      id: 'kb.copy-markdown',
      label: '复制文档全文',
      appliesTo: (sel) => sel?.kind === KB_ENTRY_KIND,
      run: async (sel) => {
        if (!sel) return
        const detail = await controller.api.getEntry(sel.id)
        const text = detail.working?.raw || detail.head?.raw || ''
        if (text) await copyText(text)
      },
    },
    {
      id: 'kb.open-in-files',
      label: '在文件栏打开知识文件',
      appliesTo: (sel) => sel?.kind === KB_ENTRY_KIND,
      disabledReason: (_sel, shell) => {
        if (!host.openInFiles) return '未注入文件模块能力'
        if (!shell.enabled('fs-web')) return '文件模块未在当前 profile 中启用'
        if (!controller.getState().overview?.rootDir) return '知识库根目录尚未就绪'
        return null
      },
      run: async (sel, shell) => {
        if (!sel || !host.openInFiles) return
        const rootDir = controller.getState().overview?.rootDir
        if (!rootDir) return
        await host.openInFiles({
          uri: build('file', rootDir).uri,
          filePath: `${rootDir}/${sel.id}`,
          source: '知识库',
          label: sel.id,
        })
        shell.reveal('fs-web')
      },
    },
  ]

  const commands: KbCommands = {
    openEntry: ({ path }) => {
      void controller.selectEntry(path)
    },
    search: (params) => controller.api.search(params),
    query: (input) => controller.api.entityQuery(input),
    queryCatalog: (params) => controller.api.queryCatalog(params),
    readDocs: (paths) => controller.api.readDocs(paths),
  }

  const entityProvider: EntityProvider = {
    meta: () => controller.api.entityMeta(),
    listObjects: (filter) => controller.api.entityObjects(filter),
    resolve: (uris) => controller.api.entityResolve(uris),
  }

  return {
    id: 'kb',
    title: '知识库',
    version,
    Provider: ({ children }) => <KbProvider controller={controller}>{children}</KbProvider>,
    Sidebar: SidebarWithDialogs,
    Workspace: WorkspaceWithDialogs,
    context: {
      kind: KB_ENTRY_KIND,
      summary: (selection) => selection.label ?? selection.id,
      Status: KbStatus,
    },
    actions,
    collapsedSidebarSize: 32,
    minSidebarSize: 250,
    keepMounted: false,
    commands,
    controller,
    entityProvider,
  }
}
