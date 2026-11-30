import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { copyText } from '@ursi/clipboard'
import { DirCompleter } from '@ursi/directory-picker'
import { build } from '@ursi/location'
import { ContextMenu, Dialog, SidebarGroup, SidebarRow, type MenuState } from '@ursi/sidebar'
import type { ModuleSidebarProps, WorkspaceAction, WorkspaceModule } from '@ursi/workspace-shell'
import { SidebarFrame, useWorkspace } from '@ursi/workspace-shell'
import { version } from '../package.json'
import { buildDefaultEntryTemplate, buildRevisePrompt } from './annotations'
import {
  KbAnnotationTray,
  KbDiffView,
  KbRenderedMarkdownView,
} from './markdown-view'
import { createKbController, KbProvider, useKbStore, type KbController } from './store'
import type {
  KbCatalogItem,
  KbCommands,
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
  KbModuleHost,
  KbOverviewResponse,
  KbPendingChange,
} from './types'

/** 本模块发布到工作区外壳的全局唯一选中类型。 */
export const KB_ENTRY_KIND = 'kb.entry'

export interface KbModuleOptions {
  apiBaseUrl?: string
  storageKey?: string
  host?: KbModuleHost
}

function splitFolderGroup(relPath: string): string {
  const idx = relPath.indexOf('/')
  return idx === -1 ? '(根目录)' : relPath.slice(0, idx)
}

// ---------------------------------------------------------------------------
// 侧边栏：上方「待审变更 (Working Tree)」+ 下方「正式知识树 (Git HEAD)」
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
  onOpenCreateDialog: (defaultFolder?: string) => void
  onOpenConfigDialog: () => void
}) {
  const {
    overview,
    selectedPath,
    busyAction,
    openEntry,
    controller,
  } = useKbStore()
  const { selection, select } = useWorkspace()
  const containerRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [activeTag, setActiveTag] = useState<string | null>(null)
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>({})
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [tidyDialogFolder, setTidyDialogFolder] = useState<string | null>(null)
  const [tidyNote, setTidyNote] = useState('')

  const pendingChanges = overview?.pendingChanges ?? []
  const headEntries = overview?.headEntries ?? []
  const allTags = overview?.allTags ?? []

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

  // 当选中项已被删除且当前外壳选中属于本模块时清理选中
  useEffect(() => {
    if (!selectedPath && selection?.kind === KB_ENTRY_KIND) {
      select(null)
    }
  }, [selectedPath, selection, select])

  const filteredHead = useMemo(() => {
    const q = query.trim().toLowerCase()
    return headEntries.filter((item) => {
      if (activeTag && !item.tags.includes(activeTag)) return false
      if (!q) return true
      const hay = `${item.path} ${item.title} ${item.when} ${item.tags.join(' ')}`.toLowerCase()
      return hay.includes(q)
    })
  }, [headEntries, query, activeTag])

  const groupedHead = useMemo(() => {
    const map = new Map<string, KbCatalogItem[]>()
    for (const item of filteredHead) {
      const folder = splitFolderGroup(item.path)
      const list = map.get(folder)
      if (list) list.push(item)
      else map.set(folder, [item])
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [filteredHead])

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
              const container = containerRef.current
              if (!container) return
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

  const handleGroupContextMenu = useCallback(
    (e: React.MouseEvent, folder: string) => {
      const prefix = folder === '(根目录)' ? '' : `${folder}/`
      openMenuAt(e, {
        items: [
          {
            label: '在此目录新建词条',
            onSelect: () => onOpenCreateDialog(prefix),
          },
          {
            label: '整理此目录 (Tidy)…',
            disabled: !host.prompt || Boolean(busyAction),
            reason: !host.prompt ? '未注入 Agent prompt 接口' : undefined,
            onSelect: () => {
              setTidyNote('')
              setTidyDialogFolder(prefix)
            },
          },
          {
            label: '在文件栏打开目录',
            disabled: !host.openInFiles || !overview?.rootDir,
            onSelect: () => {
              if (!host.openInFiles || !overview?.rootDir) return
              const abs = prefix ? `${overview.rootDir}/${folder}` : overview.rootDir
              void host.openInFiles({
                uri: build('file', abs).uri,
                source: '知识库',
                label: folder,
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
            label: '复制词条路径',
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
            label: '删除词条…',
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
              placeholder="搜标题、触发条件或路径…"
              aria-label="搜索知识库"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="button"
              className="kb-icon-btn"
              title="新建知识词条"
              onClick={() => onOpenCreateDialog('')}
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
                allTags.slice(0, 8).map((t) => (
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

          <div className="kb-sidebar-list">
            {/* 1. 待审变更（Working Tree Diff）：无变更时自动隐藏 */}
            {pendingChanges.length > 0 ? (
              <SidebarGroup
                label="待审变更"
                title="工作区未提交变更（对 Router 不可见，Approve 后入库生效）"
                open={!closedGroups['__pending__']}
                onToggle={() =>
                  setClosedGroups((p) => ({ ...p, __pending__: !p['__pending__'] }))
                }
                trailing={<span className="kb-count-pill is-pending">{pendingChanges.length}</span>}
              >
                {pendingChanges.map((item) => {
                  const hasLint = item.status !== 'D' && item.lintIssues.length > 0
                  const statText =
                    item.status === 'D'
                      ? `-${item.removedLines} · 待删`
                      : `+${item.addedLines}${item.removedLines ? `/-${item.removedLines}` : ''}${
                          hasLint ? ` · 校验 ${item.lintIssues.length} 项` : ''
                        }`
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

            {/* 2. 正式知识目录树（Git HEAD） */}
            {groupedHead.length === 0 ? (
              <div className="kb-sidebar-empty">
                {headEntries.length === 0
                  ? '正式库（HEAD）暂无词条。点击右上角「+」新建，或将 Agent 沉淀的待审变更 Approve 入库。'
                  : '没有匹配当前筛选条件的词条'}
              </div>
            ) : (
              groupedHead.map(([folder, items]) => {
                const isOpen = !closedGroups[folder]
                return (
                  <SidebarGroup
                    key={folder}
                    label={folder}
                    open={isOpen}
                    onToggle={() =>
                      setClosedGroups((prev) => ({ ...prev, [folder]: !prev[folder] }))
                    }
                    onContextMenu={(e) => handleGroupContextMenu(e, folder)}
                    trailing={<span className="kb-group-count">{items.length}</span>}
                  >
                    {items.map((item) => {
                      const hasPendingOverlay = pendingChanges.some((p) => p.path === item.path)
                      return (
                        <SidebarRow
                          key={item.path}
                          active={selectedPath === item.path}
                          className="kb-entry-row"
                          label={item.title}
                          meta={item.when || item.path}
                          title={`${item.path}\n触发条件: ${item.when}`}
                          trailing={
                            hasPendingOverlay ? (
                              <span className="kb-dot-modified" title="工作区有未提交修改" />
                            ) : undefined
                          }
                          onClick={() => handleSelectPath(item.path, item.title, false)}
                          onContextMenu={(e) => handleHeadEntryContextMenu(e, item)}
                        />
                      )
                    })}
                  </SidebarGroup>
                )
              })
            )}
          </div>
        </div>
      </SidebarFrame>

      <ContextMenu state={menu} onClose={() => setMenu(null)} container={containerRef.current} />

      <Dialog
        open={tidyDialogFolder !== null}
        title={`整理目录 · ${tidyDialogFolder || '全库根目录'}`}
        onClose={() => setTidyDialogFolder(null)}
        width={460}
      >
        <div className="kb-dialog-body">
          <p className="kb-dialog-desc">
            调用无头 Agent 通读该目录下的词条：合并重叠内容、删减废话、修正超过 150 行的超长文档。整理产生的所有修改均留在「待审变更」中，不会自动 commit。
          </p>
          <label className="kb-field-label">
            附加整理意图（可选）
            <input
              type="text"
              className="kb-input"
              placeholder="例如：把 nm105 相关的零散踩坑合并进主机规程…"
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
// 主工作区：词条阅读 / Diff 把关 / 行内划线批注返工 / 源码编辑
// ---------------------------------------------------------------------------

export function KbWorkspace({
  host,
  onOpenCreateDialog,
  onOpenConfigDialog,
}: {
  host: KbModuleHost
  onOpenCreateDialog: (defaultFolder?: string) => void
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
    currentAnnotations,
    controller,
  } = useKbStore()

  const [editorText, setEditorText] = useState('')
  const [commitMsg, setCommitMsg] = useState('')
  const [globalNote, setGlobalNote] = useState('')
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [copiedPrompt, setCopiedPrompt] = useState(false)

  // 切换词条时同步编辑器初值并复位二次确认状态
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

  const lintIssues = entryDetail?.working?.lintIssues ?? []
  const isDeletedPending = entryDetail?.working?.status === 'D'
  const canApprove =
    Boolean(entryDetail?.working) && (isDeletedPending || lintIssues.length === 0)
  const hasFeedback = currentAnnotations.length > 0 || Boolean(globalNote.trim())

  const handleCopyRevisePrompt = () => {
    if (!entryDetail || !overview) return
    const text = buildRevisePrompt({
      rootDir: overview.rootDir,
      path: entryDetail.path,
      annotations: currentAnnotations,
      lintIssues,
      globalNote,
    })
    void copyText(text).then(() => {
      setCopiedPrompt(true)
      setTimeout(() => setCopiedPrompt(false), 1600)
    })
  }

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

      {!selectedPath ? (
        <div className="kb-home-empty">
          <div className="kb-home-card">
            <h2 className="kb-serif-title">结构化知识库把关台</h2>
            <p className="kb-home-lead">
              Router Agent 只读取 <code>Git HEAD</code> 中经你确认入库的干净词条；Agent 产出的新知与修改停留在工作区待审区，框选文字即可划线删除或批注返工。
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
                <dt>已入库词条</dt>
                <dd>{overview?.headEntries.length ?? 0} 篇</dd>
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
                onClick={() => onOpenCreateDialog('')}
              >
                + 新建知识词条
              </button>
              <button
                type="button"
                className="kb-ghost-btn"
                onClick={onOpenConfigDialog}
              >
                切换知识库目录
              </button>
              {host.prompt && (overview?.headEntries.length ?? 0) > 0 ? (
                <button
                  type="button"
                  className="kb-ghost-btn"
                  disabled={Boolean(busyAction)}
                  onClick={() => void controller.tidyFolder('')}
                >
                  全库整理 (Tidy)
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : entryLoading || !entryDetail ? (
        <div className="kb-loading">正在读取 {selectedPath}…</div>
      ) : (
        <div className="kb-entry-shell">
          {/* 1. 顶栏：路径状态 + 视图切换 + 自适应决策控件 */}
          <header className="kb-entry-header">
            <div className="kb-entry-header-top">
              <div className="kb-entry-identity">
                <span className="kb-entry-path">{entryDetail.path}</span>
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
                    className={`kb-line-meter${activeDoc.lineCount > 150 ? ' is-over' : ''}`}
                  >
                    {activeDoc.lineCount} / 150 行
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
                      className="kb-ghost-btn"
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
                  </>
                ) : hasFeedback ? (
                  <>
                    {host.prompt ? (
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
                      className={host.prompt ? 'kb-ghost-btn' : 'kb-primary-btn'}
                      onClick={handleCopyRevisePrompt}
                    >
                      {copiedPrompt ? '已复制指令 ✓' : '复制返工指令'}
                    </button>
                  </>
                ) : entryDetail.working ? (
                  <>
                    {lintIssues.length > 0 && host.prompt ? (
                      <button
                        type="button"
                        className="kb-ghost-btn"
                        disabled={Boolean(busyAction)}
                        title="调用 Agent 自动修复缺失的头字段或压缩超长篇幅"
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

            {/* 2. 元数据摘要行（标题 / Router 触发条件 when / 标签） + 视图标签栏 */}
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

              <nav className="kb-view-tabs" aria-label="词条视图切换">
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

          {/* 3. 主画布区 */}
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
                    直接编辑 Markdown 源码（当前{' '}
                    {editorText ? editorText.replace(/\r\n/g, '\n').split('\n').length : 0} 行 / 上限 150 行）
                  </span>
                  <input
                    type="text"
                    className="kb-input kb-commit-msg-input"
                    placeholder="可选：直接入库时的提交说明…"
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                  />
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
                  <div className="kb-empty-note">该词条尚未提交进 Git HEAD</div>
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
                raw={activeDoc.raw}
                body={activeDoc.body}
                annotations={currentAnnotations}
                onAddAnnotation={(ann) =>
                  controller.addAnnotation({ ...ann, path: entryDetail.path })
                }
              />
            ) : (
              <div className="kb-empty-note">该词条在工作区已被标记删除，请切换到 Diff 视图确认。</div>
            )}
          </div>

          {/* 4. 底部待返工批注栏 */}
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
// 新建词条与切换知识库根目录模态弹框 + 状态栏
// ---------------------------------------------------------------------------

function KbDialogs({
  host,
  createOpenFolder,
  onCloseCreate,
  configOpen,
  onCloseConfig,
}: {
  host: KbModuleHost
  createOpenFolder: string | null
  onCloseCreate: () => void
  configOpen: boolean
  onCloseConfig: () => void
}) {
  const { overview, busyAction, controller } = useKbStore()
  const { select } = useWorkspace()

  const [newPath, setNewPath] = useState('')
  const [newTitle, setNewTitle] = useState('')
  const [newWhen, setNewWhen] = useState('')
  const [newTags, setNewTags] = useState('project:ursi-flow')
  const [commitImmediately, setCommitImmediately] = useState(false)
  const [formErr, setFormErr] = useState<string | null>(null)

  const [homeInput, setHomeInput] = useState('')
  const [homeErr, setHomeErr] = useState<string | null>(null)

  useEffect(() => {
    if (createOpenFolder !== null) {
      setNewPath(createOpenFolder ? `${createOpenFolder}untitled.md` : 'projects/untitled.md')
      setNewTitle('')
      setNewWhen('')
      setNewTags('project:ursi-flow')
      setCommitImmediately(false)
      setFormErr(null)
    }
  }, [createOpenFolder])

  useEffect(() => {
    if (configOpen) {
      setHomeInput(overview?.kbHome ?? '')
      setHomeErr(null)
    }
  }, [configOpen, overview?.kbHome])

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const cleanPath = newPath.trim().replace(/^\/+/, '')
    if (!cleanPath.endsWith('.md')) {
      setFormErr('词条路径必须以 .md 结尾（如 devices/nm105.md）')
      return
    }
    if (!newTitle.trim() || !newWhen.trim()) {
      setFormErr('请填写词条标题与 Router 触发条件（when）')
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

  const applyNewHome = async (uriOrPath: string) => {
    setHomeErr(null)
    if (uriOrPath.trim().startsWith('ssh://')) {
      setHomeErr('知识库根目录必须是本机目录（不支持 ssh://）')
      return
    }
    const ok = await controller.updateKbHome(uriOrPath)
    if (ok) {
      onCloseConfig()
    } else {
      setHomeErr(controller.getState().error ?? '保存失败')
    }
  }

  return (
    <>
      <Dialog
        open={createOpenFolder !== null}
        title="新建结构化知识词条"
        onClose={onCloseCreate}
        width={480}
      >
        <form className="kb-module kb-dialog-body" onSubmit={(e) => void handleCreateSubmit(e)}>
          <label className="kb-field-label">
            相对路径（按目录分类，如 `devices/nm105.md`、`roles/netops.md`）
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
              placeholder="例如：nm105 网关运维与 dae 热加载规程"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
            />
          </label>
          <label className="kb-field-label">
            触发条件（`when` · 写给 Router Agent 看何时必读本篇）
            <input
              type="text"
              className="kb-input"
              placeholder="例如：当任务涉及 nm105 主机登录、dae 配置修改或断流排查时必读"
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
          <label className="kb-checkbox-row">
            <input
              type="checkbox"
              checked={commitImmediately}
              onChange={(e) => setCommitImmediately(e.target.checked)}
            />
            <span>创建后直接提交进正式库 HEAD（不勾选则先进入待审区继续编辑正文）</span>
          </label>
          {formErr ? <div className="kb-inline-err">{formErr}</div> : null}
          <div className="kb-dialog-foot">
            <button type="button" className="kb-ghost-btn" onClick={onCloseCreate}>
              取消
            </button>
            <button type="submit" className="kb-primary-btn" disabled={Boolean(busyAction)}>
              创建词条
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={configOpen}
        title="知识库根目录（本机 Git 仓库）"
        onClose={onCloseConfig}
        width={560}
      >
        <div className="kb-module kb-dialog-body">
          <p className="kb-dialog-desc">
            接受本机位置契约 URI（<code>file:///abs/path</code>）或本机绝对路径；目录不存在时自动初始化为 Git 仓库。
          </p>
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
): WorkspaceModule & { commands: KbCommands; controller: KbController } {
  const apiBaseUrl = options.apiBaseUrl ?? '/api/kb-web'
  const storageKey = options.storageKey ?? 'ursi.kb'
  const host: KbModuleHost = options.host ?? {}
  const controller = createKbController(apiBaseUrl, storageKey, host)

  // 模块内弹框开关（侧栏与工作区共用）
  const dialogListeners = new Set<() => void>()
  let dialogState: { createFolder: string | null; configOpen: boolean } = {
    createFolder: null,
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
        onOpenCreateDialog={(folder = '') => setDialogs({ createFolder: folder })}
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
          onOpenCreateDialog={(folder = '') => setDialogs({ createFolder: folder })}
          onOpenConfigDialog={() => setDialogs({ configOpen: true })}
        />
        <KbDialogs
          host={host}
          createOpenFolder={dialogState.createFolder}
          onCloseCreate={() => setDialogs({ createFolder: null })}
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
        if (!sel) return '未选中词条'
        const pending = controller
          .getState()
          .overview?.pendingChanges.find((p) => p.path === sel.id)
        if (!pending) return '该词条已在正式库 HEAD 中，无未提交变更'
        if (pending.status !== 'D' && pending.lintIssues.length > 0) {
          return `门禁校验未通过：${pending.lintIssues[0]?.message}`
        }
        return null
      },
      confirm: (sel) => `确认将词条 ${sel.id} 提交进知识库 Git HEAD（对 Router Agent 生效）？`,
      run: async (sel) => {
        if (!sel) return
        await controller.approveEntry(sel.id)
      },
    },
    {
      id: 'kb.copy-markdown',
      label: '复制词条全文',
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
    queryCatalog: (params) => controller.api.queryCatalog(params),
    readDocs: (paths) => controller.api.readDocs(paths),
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
  }
}
