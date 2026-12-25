import { lazy, Suspense, useEffect, useState } from 'react'
import { useLayoutMode, useOptionalWorkspace } from '@ursi/workspace-shell'
import { isBinaryImageName, isSvgName, keyName, keySegments, type GitCommitDto, type GitDiffScope } from './api.ts'
import { useEditorStore } from './editor-store.ts'
import { useGitStore } from './git-store.ts'
import { useTreeStore } from './tree-store.ts'

const FileEditor = lazy(() => import('./file-editor.tsx'))
const MarkdownEditor = lazy(() => import('./markdown-file-editor.tsx'))

interface FileViewProps {
  fileKey: string
}

interface DiffPatchViewProps {
  scope: GitDiffScope
  patch: string
  commit?: GitCommitDto
  loading: boolean
  error: string | null
}

function formatCommitDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { hour12: false })
}

function DiffPatchView({ scope, patch, commit, loading, error }: DiffPatchViewProps) {
  if (loading) return <div className="wsx-view-empty">Diff 加载中…</div>
  if (error) return <div className="wsx-view-error">Diff 读取失败：{error}</div>
  if (!patch.trim()) {
    const emptyText =
      scope === 'last-commit'
        ? '该文件尚无提交记录'
        : '当前视图没有文本变更（可能为未暂存/未跟踪或二进制文件）'
    return <div className="wsx-view-empty">{emptyText}</div>
  }
  return (
    <div className="wsx-diff-wrap">
      {scope === 'last-commit' && commit ? (
        <div className="wsx-diff-meta" title={commit.body || commit.subject}>
          <span className="wsx-diff-meta-hash">{commit.shortHash}</span>
          <span className="wsx-diff-meta-subject">{commit.subject}</span>
          <span className="wsx-diff-meta-info">
            {commit.author} · {formatCommitDate(commit.date)}
          </span>
        </div>
      ) : null}
      <pre className="wsx-diff-view">
        {patch.split('\n').map((line, idx) => {
          const cls = line.startsWith('+') && !line.startsWith('+++')
            ? 'wsx-diff-line wsx-diff-line--add'
            : line.startsWith('-') && !line.startsWith('---')
              ? 'wsx-diff-line wsx-diff-line--del'
              : line.startsWith('@@')
                ? 'wsx-diff-line wsx-diff-line--hunk'
                : 'wsx-diff-line'
          return (
            <div key={idx} className={cls}>
              {line || ' '}
            </div>
          )
        })}
      </pre>
    </div>
  )
}

/** 外壳工作区区域：打开的文件在桌面端渲染 Monaco，在移动端改用轻量 textarea 跳过 Monaco；loading/error/conflict 分支。 */
export function FileView({ fileKey }: FileViewProps) {
  const layoutMode = useLayoutMode()
  const compact = layoutMode === 'compact'
  const workspace = useOptionalWorkspace()
  const editors = useEditorStore((state) => state.editors)
  const openOrder = useEditorStore((state) => state.openOrder)
  const entry = editors[fileKey]
  const setActiveFile = useEditorStore((state) => state.setActiveFile)
  const refreshFile = useEditorStore((state) => state.refreshFile)
  const closeFile = useEditorStore((state) => state.closeFile)
  const updateDraft = useEditorStore((state) => state.updateDraft)
  const save = useEditorStore((state) => state.save)
  const discard = useEditorStore((state) => state.discard)
  const clearFileError = useEditorStore((state) => state.clearFileError)
  const api = useTreeStore((state) => state.api)
  const workspaces = useTreeStore((state) => state.workspaces)
  const snapshot = useGitStore((state) => state.snapshot)
  const [sourceMode, setSourceMode] = useState(false)
  const [previewTick, setPreviewTick] = useState(0)
  const [imageError, setImageError] = useState(false)
  const [diffMode, setDiffMode] = useState(false)
  const [diffScope, setDiffScope] = useState<GitDiffScope>('last-commit')
  const [diffState, setDiffState] = useState<{
    patch: string
    commit?: GitCommitDto
    loading: boolean
    error: string | null
  }>({
    patch: '',
    loading: false,
    error: null,
  })

  useEffect(() => {
    setDiffMode(false)
    setDiffState({ patch: '', loading: false, error: null })
    setImageError(false)
  }, [fileKey])

  useEffect(() => {
    setImageError(false)
  }, [previewTick, entry?.mtime])

  const { workspaceId, path } = keySegments(fileKey)
  const relPath = path.join('/')
  const dirLabel = [
    workspaces.find((w) => w.id === workspaceId)?.label,
    ...path.slice(0, -1),
  ]
    .filter(Boolean)
    .join(' / ')
  const change = snapshot?.changes.find((c) => c.path.join('/') === relPath)

  const fileName = keyName(fileKey)
  const lowerName = fileName.toLowerCase()
  const isBinaryImage = isBinaryImageName(fileName)
  const isSvg = isSvgName(fileName)
  const isMarkdown = lowerName.endsWith('.md')
  const isHtml = lowerName.endsWith('.html') || lowerName.endsWith('.htm')
  const isPreviewableImage = isBinaryImage || (isSvg && !sourceMode)

  // Ctrl/Cmd+S 统一在 FileView 拦截，Monaco 与 Markdown 所见即所得视图都能保存。
  useEffect(() => {
    if (entry?.status !== 'ready' || diffMode || isBinaryImage) return
    const handler = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void save(api, fileKey)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [api, fileKey, save, entry?.status, diffMode, isBinaryImage])

  // 窗口重新聚焦或切回标签页时，带节流地检查当前未修改文件是否有外部更新。
  useEffect(() => {
    if (entry?.status !== 'ready' || entry.dirty || entry.conflict) return
    const check = (): void => {
      if (document.visibilityState === 'hidden') return
      void refreshFile(api, fileKey, { minIntervalMs: 2000 })
    }
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [api, fileKey, refreshFile, entry?.status, entry?.dirty, entry?.conflict])

  useEffect(() => {
    if (!diffMode) return
    let cancelled = false
    setDiffState((cur) => ({ ...cur, loading: true, error: null }))
    void api
      .gitDiff(workspaceId, path, diffScope)
      .then((res) => {
        if (!cancelled) setDiffState({ patch: res.patch, commit: res.commit, loading: false, error: null })
      })
      .catch((err) => {
        if (!cancelled) {
          setDiffState({
            patch: '',
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [diffMode, diffScope, api, workspaceId, relPath, change?.index, change?.worktree])

  const rawPreviewUrl = api.rawUrl(workspaceId, path)
  const previewUrl = `${rawPreviewUrl}?v=${entry?.mtime ?? 0}-${previewTick}`
  const isReady = entry?.status === 'ready'
  const saveCurrent = (): void => {
    void save(api, fileKey)
  }
  const closeTab = (targetKey: string): void => {
    const target = editors[targetKey]
    if (target?.dirty) {
      // 有未保存修改时不直接删草稿；若关闭当前激活文件则收起伴随区并保留草稿在内存。
      if (targetKey === fileKey) workspace?.setCompanionOpen(false)
      return
    }
    closeFile(targetKey)
    if (!useEditorStore.getState().activeFileKey) {
      workspace?.setCompanionOpen(false)
    }
  }
  const closeCompanion = (): void => {
    if (!entry?.dirty) closeFile(fileKey)
    if (entry?.dirty || !useEditorStore.getState().activeFileKey) {
      workspace?.setCompanionOpen(false)
    }
  }

  return (
    <div className="wsx-view">
      {openOrder.length > 1 ? (
        <div className="wsx-view-tabs" role="tablist" aria-label="已打开文件">
          {openOrder.map((tabKey) => {
            const tabEntry = editors[tabKey]
            const active = tabKey === fileKey
            return (
              <div
                key={tabKey}
                className={active ? 'wsx-view-tab wsx-view-tab--active' : 'wsx-view-tab'}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="wsx-view-tab-btn"
                  title={keySegments(tabKey).path.join('/')}
                  onClick={() => setActiveFile(tabKey)}
                >
                  {keyName(tabKey)}
                  {tabEntry?.dirty ? ' *' : ''}
                </button>
                {!tabEntry?.dirty ? (
                  <button
                    type="button"
                    className="wsx-view-tab-close"
                    title={`关闭 ${keyName(tabKey)}`}
                    aria-label={`关闭 ${keyName(tabKey)}`}
                    onClick={() => closeTab(tabKey)}
                  >
                    ×
                  </button>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
      <div className="wsx-view-bar">
        <span className="wsx-view-path" title={dirLabel}>{dirLabel}</span>
        {openOrder.length <= 1 ? (
          <>
            <span className="wsx-view-name" title={fileName}>{fileName}</span>
            {entry?.dirty ? <span className="wsx-view-dirty">未保存</span> : null}
          </>
        ) : null}
        <span className="wsx-view-actions">
          {isReady && !entry.conflict && !isBinaryImage ? (
            <>
              <button type="button" className="wsx-view-save" onClick={saveCurrent}>
                保存
              </button>
              {entry.dirty ? (
                <button
                  type="button"
                  title="放弃未保存修改，从磁盘重新加载"
                  onClick={() => void discard(fileKey)}
                >
                  放弃修改
                </button>
              ) : null}
            </>
          ) : null}
          {isReady && snapshot?.isRepo ? (
            <>
              <button
                type="button"
                title={diffMode ? '返回编辑' : change ? '查看 Git Diff' : '查看上次提交 Diff'}
                onClick={() => {
                  if (!diffMode) {
                    const nextScope: GitDiffScope = change
                      ? change.worktree === ' ' && change.index !== ' '
                        ? 'staged'
                        : 'unstaged'
                      : 'last-commit'
                    setDiffScope(nextScope)
                  }
                  setDiffMode((cur) => !cur)
                }}
              >
                {diffMode ? '编辑' : 'Diff'}
              </button>
              {diffMode && change ? (
                <>
                  <button
                    type="button"
                    aria-pressed={diffScope === 'unstaged'}
                    className={diffScope === 'unstaged' ? 'wsx-diff-tab--active' : undefined}
                    title="查看工作区未暂存 Diff"
                    onClick={() => setDiffScope('unstaged')}
                  >
                    未暂存
                  </button>
                  <button
                    type="button"
                    aria-pressed={diffScope === 'staged'}
                    className={diffScope === 'staged' ? 'wsx-diff-tab--active' : undefined}
                    title="查看暂存区 Diff"
                    onClick={() => setDiffScope('staged')}
                  >
                    已暂存
                  </button>
                  <button
                    type="button"
                    aria-pressed={diffScope === 'last-commit'}
                    className={diffScope === 'last-commit' ? 'wsx-diff-tab--active' : undefined}
                    title="查看上次提交 Diff"
                    onClick={() => setDiffScope('last-commit')}
                  >
                    上次提交
                  </button>
                </>
              ) : null}
            </>
          ) : null}
          {isReady && ((isHtml && !sourceMode) || isPreviewableImage) && !diffMode ? (
            <>
              <button
                type="button"
                title="重新加载预览"
                onClick={() => setPreviewTick((cur) => cur + 1)}
              >
                刷新
              </button>
              <button
                type="button"
                title="在新标签页中打开"
                onClick={() => window.open(rawPreviewUrl, '_blank', 'noopener,noreferrer')}
              >
                新标签页
              </button>
            </>
          ) : null}
          {isReady && (isMarkdown || isHtml || isSvg) && !diffMode ? (
            <button
              type="button"
              title={
                sourceMode
                  ? isHtml
                    ? '切换到静态 HTML 预览'
                    : isSvg
                      ? '切换到图片预览'
                      : '切换到所见即所得'
                  : isHtml
                    ? '切换到 HTML 源码'
                    : isSvg
                      ? '切换到 SVG 源码'
                      : '切换到 Markdown 源码'
              }
              onClick={() => setSourceMode((current) => !current)}
            >
              {sourceMode ? '预览' : '源码'}
            </button>
          ) : null}
          {workspace ? (
            <button
              type="button"
              title={workspace.companionMode === 'focus' ? '恢复与主应用并排分屏' : '暂时隐藏主应用，独占工作区'}
              onClick={() =>
                workspace.setCompanionMode(workspace.companionMode === 'focus' ? 'split' : 'focus')
              }
            >
              {workspace.companionMode === 'focus' ? '并排' : '独显'}
            </button>
          ) : null}
          <button
            type="button"
            className="wsx-view-close"
            title={entry?.dirty ? '收起编辑视图（保留未保存草稿）' : '关闭文件'}
            aria-label="关闭编辑视图"
            onClick={closeCompanion}
          >
            ×
          </button>
        </span>
      </div>
      {isReady && entry.conflict ? (
        <div className="wsx-view-conflict">
          <span>文件已在磁盘上被修改，覆盖保存将丢弃磁盘版本。</span>
          <button
            type="button"
            onClick={() => {
              void save(api, fileKey, true)
            }}
          >
            覆盖保存
          </button>
          <button type="button" onClick={() => void discard(fileKey)}>
            放弃修改
          </button>
        </div>
      ) : null}
      {isReady && entry.error ? (
        <button
          type="button"
          className="wsx-view-save-error"
          onClick={() => clearFileError(fileKey)}
        >
          保存失败：{entry.error}（点击关闭）
        </button>
      ) : null}
      {isReady && (isHtml || isSvg) && !sourceMode && !diffMode && entry.dirty ? (
        <div className="wsx-view-notice">
          当前预览的是磁盘已保存版本，保存后会自动刷新。
        </div>
      ) : null}
      <div className="wsx-view-editor">
        {!entry ? (
          <div className="wsx-view-empty">文件未加载</div>
        ) : entry.status === 'loading' ? (
          <div className="wsx-view-empty">加载中…</div>
        ) : entry.status === 'error' ? (
          <div className="wsx-view-error">读取失败：{entry.error}</div>
        ) : diffMode ? (
          <DiffPatchView
            scope={diffScope}
            patch={diffState.patch}
            commit={diffState.commit}
            loading={diffState.loading}
            error={diffState.error}
          />
        ) : isPreviewableImage ? (
          imageError ? (
            <div className="wsx-view-error">图片加载失败</div>
          ) : (
            <div className="wsx-image-preview-wrap">
              <img
                className="wsx-image-preview"
                src={previewUrl}
                alt={fileName}
                onError={() => setImageError(true)}
              />
            </div>
          )
        ) : isHtml && !sourceMode ? (
          <iframe
            className="wsx-html-preview"
            sandbox="allow-scripts allow-forms allow-popups"
            src={previewUrl}
            title={fileName}
          />
        ) : (
          <Suspense fallback={<div className="wsx-view-empty">编辑器加载中…</div>}>
            {isMarkdown && !sourceMode ? (
              <MarkdownEditor
                key={`${fileKey}:${entry.reloadVersion ?? 0}`}
                value={entry.draft}
                onChange={(value) => updateDraft(fileKey, value)}
                baseDir={path.slice(0, -1)}
                resolveImageUrl={(segments) => api.rawUrl(workspaceId, segments)}
              />
            ) : compact ? (
              <textarea
                className="wsx-mobile-editor"
                value={entry.draft}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                aria-label={`编辑 ${fileName}`}
                onChange={(event) => updateDraft(fileKey, event.target.value)}
              />
            ) : (
              <FileEditor value={entry.draft} onChange={(value) => updateDraft(fileKey, value)} pathLabel={fileName} />
            )}
          </Suspense>
        )}
      </div>
    </div>
  )
}
