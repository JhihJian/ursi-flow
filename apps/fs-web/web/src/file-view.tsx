import { lazy, Suspense, useEffect, useState } from 'react'
import { useOptionalWorkspace } from '@ursi/workspace-shell'
import { keyName, keySegments, keyToParent } from './api.ts'
import { useEditorStore } from './editor-store.ts'
import { useGitStore } from './git-store.ts'
import { useTreeStore } from './tree-store.ts'

const FileEditor = lazy(() => import('./file-editor.tsx'))
const MarkdownEditor = lazy(() => import('./markdown-file-editor.tsx'))

interface FileViewProps {
  fileKey: string
}

function DiffPatchView({ patch, loading, error }: { patch: string; loading: boolean; error: string | null }) {
  if (loading) return <div className="wsx-view-empty">Diff 加载中…</div>
  if (error) return <div className="wsx-view-error">Diff 读取失败：{error}</div>
  if (!patch.trim()) return <div className="wsx-view-empty">当前视图没有文本变更（可能为未暂存/未跟踪或二进制文件）</div>
  return (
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
  )
}

/** 外壳工作区区域：打开的文件渲染 Monaco；loading/error/conflict 分支。 */
export function FileView({ fileKey }: FileViewProps) {
  const workspace = useOptionalWorkspace()
  const editors = useEditorStore((state) => state.editors)
  const openOrder = useEditorStore((state) => state.openOrder)
  const entry = editors[fileKey]
  const setActiveFile = useEditorStore((state) => state.setActiveFile)
  const closeFile = useEditorStore((state) => state.closeFile)
  const updateDraft = useEditorStore((state) => state.updateDraft)
  const save = useEditorStore((state) => state.save)
  const discard = useEditorStore((state) => state.discard)
  const api = useTreeStore((state) => state.api)
  const snapshot = useGitStore((state) => state.snapshot)
  const [sourceMode, setSourceMode] = useState(false)
  const [diffMode, setDiffMode] = useState(false)
  const [diffStaged, setDiffStaged] = useState(false)
  const [diffState, setDiffState] = useState<{ patch: string; loading: boolean; error: string | null }>({
    patch: '',
    loading: false,
    error: null,
  })

  useEffect(() => {
    setDiffMode(false)
    setDiffState({ patch: '', loading: false, error: null })
  }, [fileKey])

  const { workspaceId, path } = keySegments(fileKey)
  const relPath = path.join('/')
  const change = snapshot?.changes.find((c) => c.path.join('/') === relPath)

  useEffect(() => {
    if (!diffMode) return
    let cancelled = false
    setDiffState((cur) => ({ ...cur, loading: true, error: null }))
    void api
      .gitDiff(workspaceId, path, diffStaged)
      .then((res) => {
        if (!cancelled) setDiffState({ patch: res.patch, loading: false, error: null })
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
  }, [diffMode, diffStaged, api, workspaceId, relPath, snapshot])

  if (!entry) {
    return <div className="wsx-view-empty">文件未加载</div>
  }
  if (entry.status === 'loading') {
    return <div className="wsx-view-empty">加载中…</div>
  }
  if (entry.status === 'error') {
    return <div className="wsx-view-error">读取失败：{entry.error}</div>
  }

  const isMarkdown = keyName(fileKey).toLowerCase().endsWith('.md')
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
    if (!entry.dirty) closeFile(fileKey)
    if (entry.dirty || !useEditorStore.getState().activeFileKey) {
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
        <span className="wsx-view-path">{keyToParent(fileKey) ? keyToParent(fileKey)!.parentKey : ''}</span>
        <span className="wsx-view-name">{keyName(fileKey)}</span>
        {entry.dirty ? <span className="wsx-view-dirty">未保存</span> : null}
        <span className="wsx-view-actions">
          {entry.conflict ? (
            <span className="wsx-view-conflict">
              文件已在磁盘上被修改。覆盖保存将丢弃磁盘上的版本。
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
            </span>
          ) : (
            <button type="button" className="wsx-view-save" onClick={saveCurrent}>
              保存
            </button>
          )}
          {change ? (
            <>
              <button
                type="button"
                title={diffMode ? '返回编辑' : '查看 Git Diff'}
                onClick={() => setDiffMode((cur) => !cur)}
              >
                {diffMode ? '编辑' : 'Diff'}
              </button>
              {diffMode ? (
                <button
                  type="button"
                  title="切换工作区 / 暂存区 Diff"
                  onClick={() => setDiffStaged((cur) => !cur)}
                >
                  {diffStaged ? '已暂存' : '未暂存'}
                </button>
              ) : null}
            </>
          ) : null}
          {isMarkdown && !diffMode ? (
            <button
              type="button"
              title={sourceMode ? '切换到所见即所得' : '切换到 Markdown 源码'}
              onClick={() => setSourceMode((current) => !current)}
            >
              {sourceMode ? '预览' : '源码'}
            </button>
          ) : null}
          {workspace ? (
            <>
              <button
                type="button"
                title={workspace.companionMode === 'focus' ? '恢复与主应用并排分屏' : '暂时隐藏主应用，独占工作区'}
                onClick={() =>
                  workspace.setCompanionMode(workspace.companionMode === 'focus' ? 'split' : 'focus')
                }
              >
                {workspace.companionMode === 'focus' ? '并排' : '独显'}
              </button>
              <button
                type="button"
                className="wsx-view-close"
                title={entry.dirty ? '收起编辑视图（保留未保存草稿）' : '关闭文件'}
                aria-label="关闭编辑视图"
                onClick={closeCompanion}
              >
                ×
              </button>
            </>
          ) : null}
        </span>
      </div>
      <div className="wsx-view-editor">
        {diffMode ? (
          <DiffPatchView patch={diffState.patch} loading={diffState.loading} error={diffState.error} />
        ) : (
          <Suspense fallback={<div className="wsx-view-empty">编辑器加载中…</div>}>
            {isMarkdown && !sourceMode ? (
              <MarkdownEditor key={fileKey} value={entry.draft} onChange={(value) => updateDraft(fileKey, value)} />
            ) : (
              <FileEditor value={entry.draft} onChange={(value) => updateDraft(fileKey, value)} onSave={saveCurrent} pathLabel={keyName(fileKey)} />
            )}
          </Suspense>
        )}
      </div>
    </div>
  )
}
