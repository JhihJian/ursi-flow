import { useState } from 'react'
import { copyText } from '@ursi/clipboard'
import { buildPrRevisePrompt } from './annotations'
import { KbAnnotationTray, KbDiffView } from './markdown-view'
import { useKbStore } from './store'
import type { KbModuleHost, KbPullRequestDetail } from './types'

export function KbPrReviewView({
  detail,
  host,
}: {
  detail: KbPullRequestDetail
  host: KbModuleHost
}) {
  const {
    busyAction,
    agentTarget,
    selectedPrFilePath,
    annotationsByPath,
    controller,
  } = useKbStore()
  const [globalNote, setGlobalNote] = useState('')
  const [copiedPrompt, setCopiedPrompt] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)

  const hasAgent = Boolean(host.dispatchAgent || host.prompt)
  const activeFile =
    detail.files.find((f) => f.path === selectedPrFilePath) ?? detail.files[0] ?? null
  const activeAnnotations = activeFile ? (annotationsByPath[activeFile.path] ?? []) : []
  const hasAnyLintError = detail.lintIssues.length > 0
  const hasFeedback =
    activeAnnotations.length > 0 ||
    globalNote.trim().length > 0 ||
    (activeFile?.lintIssues.length ?? 0) > 0

  function handleCopyPrRevisePrompt() {
    if (!activeFile) return
    const prompt = buildPrRevisePrompt({
      worktreePath: detail.worktreePath ?? '.',
      prNumber: detail.pr.number,
      branch: detail.pr.headRefName,
      path: activeFile.path,
      kind: activeFile.kind,
      annotations: activeAnnotations,
      lintIssues: activeFile.lintIssues,
      globalNote,
    })
    void copyText(prompt).then(() => {
      setCopiedPrompt(true)
      controller.setNotice('已复制 PR 返工指令，可粘贴给任意 Agent CLI 执行')
      setTimeout(() => setCopiedPrompt(false), 1600)
    })
  }

  return (
    <div className="kb-entry-shell">
      <header className="kb-entry-header">
        <div className="kb-entry-header-top">
          <div className="kb-entry-title-group">
            <div className="kb-entry-path-row">
              <span className="kb-pill is-pending">PR #{detail.pr.number}</span>
              <span className="kb-entry-path">
                {detail.pr.headRefName} → {detail.pr.baseRefName}
              </span>
              <span className="kb-meta-chip">@{detail.pr.author}</span>
              {detail.pr.url ? (
                <a
                  href={detail.pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="kb-mini-btn"
                >
                  在 GitHub 查看 ↗
                </a>
              ) : null}
            </div>
            <h1 className="kb-entry-title">{detail.pr.title}</h1>
            <div className="kb-entry-when">
              共 {detail.files.length} 个变更文件 · +{detail.pr.additions} / -{detail.pr.deletions} 行
              {hasAnyLintError ? ` · ${detail.lintIssues.length} 个文件门禁未通过` : ' · 门禁全部通过'}
            </div>
          </div>

          <div className="kb-entry-actions">
            {hasFeedback && activeFile ? (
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
                      void controller.revisePrWithAgent(detail.pr.number, activeFile.path, globalNote)
                    }
                  >
                    {busyAction === 'revise'
                      ? 'PR 返工中…'
                      : `Revise 返工 (${activeAnnotations.length})`}
                  </button>
                ) : null}
                <button
                  type="button"
                  className={hasAgent ? 'kb-ghost-btn' : 'kb-primary-btn'}
                  onClick={handleCopyPrRevisePrompt}
                >
                  {copiedPrompt ? '已复制指令 ✓' : '复制返工指令'}
                </button>
              </>
            ) : null}

            <button
              type="button"
              className="kb-primary-btn"
              disabled={Boolean(busyAction) || hasAnyLintError}
              title={hasAnyLintError ? '存在未通过的门禁校验，禁止合并 PR' : '原子合并 PR 进 main 并同步本地 HEAD'}
              onClick={() => void controller.mergePr(detail.pr.number)}
            >
              {busyAction === 'merge-pr' ? '合并中…' : 'Approve & Merge PR'}
            </button>

            {confirmClose ? (
              <>
                <button
                  type="button"
                  className="kb-danger-btn"
                  disabled={Boolean(busyAction)}
                  onClick={() => {
                    setConfirmClose(false)
                    void controller.closePr(detail.pr.number)
                  }}
                >
                  确认关闭 PR
                </button>
                <button
                  type="button"
                  className="kb-ghost-btn"
                  onClick={() => setConfirmClose(false)}
                >
                  取消
                </button>
              </>
            ) : (
              <button
                type="button"
                className="kb-ghost-btn"
                disabled={Boolean(busyAction)}
                onClick={() => setConfirmClose(true)}
              >
                关闭 PR
              </button>
            )}
          </div>
        </div>

        <div className="kb-tag-strip" style={{ marginTop: 8 }}>
          {detail.files.map((f) => {
            const active = activeFile?.path === f.path
            const hasLint = f.lintIssues.length > 0
            return (
              <button
                key={f.path}
                type="button"
                className={`kb-tag-chip${active ? ' is-active' : ''}`}
                onClick={() => controller.selectPrFile(f.path)}
              >
                [{f.status}] {f.path} (+{f.addedLines}/-{f.removedLines})
                {hasLint ? ' !' : ''}
              </button>
            )
          })}
        </div>
      </header>

      <div className="kb-entry-scroll">
        {activeFile ? (
          <>
            {activeFile.lintIssues.length > 0 ? (
              <div className="kb-lint-panel">
                <div className="kb-lint-title">门禁校验未通过（合并前须修复）</div>
                <ul className="kb-lint-list">
                  {activeFile.lintIssues.map((issue, i) => (
                    <li key={`${issue.code}-${i}`}>
                      <code>{issue.code}</code>：{issue.message}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <KbAnnotationTray
              annotations={activeAnnotations}
              globalNote={globalNote}
              onGlobalNoteChange={setGlobalNote}
              onRemove={(id) => controller.removeAnnotation(activeFile.path, id)}
              onClearAll={() => {
                controller.clearAnnotations(activeFile.path)
                setGlobalNote('')
              }}
            />

            <KbDiffView
              diff={activeFile.diff}
              hint={`提示：核对 PR #${detail.pr.number}（${detail.pr.headRefName} → ${detail.pr.baseRefName}）的文件变更；框选任意行即可标记「划掉 Redline」或添加「批注」发起返工。`}
              annotations={activeAnnotations}
              onAddAnnotation={(ann) =>
                controller.addAnnotation({
                  path: activeFile.path,
                  type: ann.type,
                  quote: ann.quote,
                  comment: ann.comment,
                  lineStart: ann.lineStart,
                  lineEnd: ann.lineEnd,
                })
              }
            />
          </>
        ) : (
          <div className="kb-empty-detail">该 PR 暂无文件变更。</div>
        )}
      </div>
    </div>
  )
}
