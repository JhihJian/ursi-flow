import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Dialog } from '@ursi/sidebar'
import { KbApiError } from '../api'
import { useKb } from '../context'
import { CardBody } from './CardBody'
import type { ImplicitRelation, KbIssue } from '../types'

type RelationKind = 'standalone' | 'adjacent' | 'congener'

function splitTokens(raw: string, allowSpacesAsSep: boolean): string[] {
  const pattern = allowSpacesAsSep ? /[,，\s]+/ : /[,，\n]+/
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(pattern)) {
    const trimmed = part.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function CreateCardDialog() {
  const {
    cards,
    createDialogOpen,
    createDialogTargetId,
    closeCreateDialog,
    createCard,
  } = useKb()

  const [relationKind, setRelationKind] = useState<RelationKind>('standalone')
  const [targetId, setTargetId] = useState('')
  const [title, setTitle] = useState('')
  const [cuesInput, setCuesInput] = useState('')
  const [refsInput, setRefsInput] = useState('')
  const [body, setBody] = useState('')
  const [bodyMode, setBodyMode] = useState<'edit' | 'preview'>('edit')
  const [rationale, setRationale] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [issues, setIssues] = useState<KbIssue[]>([])

  const cardsRef = useRef(cards)
  cardsRef.current = cards

  useEffect(() => {
    if (!createDialogOpen) return
    const defaultTarget = createDialogTargetId || cardsRef.current[0]?.id || ''
    setRelationKind(createDialogTargetId ? 'adjacent' : 'standalone')
    setTargetId(defaultTarget)
    setTitle('')
    setCuesInput('')
    setRefsInput('')
    setBody('')
    setBodyMode('edit')
    setRationale('')
    setError(null)
    setIssues([])
  }, [createDialogOpen, createDialogTargetId])

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    setIssues([])

    const trimmedTitle = title.trim()
    const trimmedBody = body.trim()
    const trimmedTarget = targetId.trim()

    if (!trimmedTitle) {
      setError('请填写卡片标题')
      return
    }
    if (!trimmedBody) {
      setError('请填写卡片正文')
      return
    }
    if (relationKind !== 'standalone' && !trimmedTarget) {
      setError('请选择或填写关联的目标卡片编号')
      return
    }

    const relation: ImplicitRelation | null =
      relationKind === 'standalone'
        ? null
        : { kind: relationKind, target: trimmedTarget }

    setSubmitting(true)
    try {
      await createCard({
        title: trimmedTitle,
        body: trimmedBody,
        cues: splitTokens(cuesInput, false),
        refs: splitTokens(refsInput, true),
        relation,
        rationale,
      })
    } catch (err) {
      if (err instanceof KbApiError) {
        setError(err.message)
        setIssues(err.issues)
      } else {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={createDialogOpen} title="新建知识卡片" width={580} onClose={closeCreateDialog}>
      <form
        className="kb-create-form"
        aria-label="新建知识卡片表单"
        aria-busy={submitting}
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div className="kb-field">
          <label className="kb-field-label" htmlFor="kb-create-relation">
            归属位置
          </label>
          <div className="kb-relation-row">
            <select
              id="kb-create-relation"
              className="kb-select"
              aria-label="归属位置"
              value={relationKind}
              onChange={(e) => setRelationKind(e.target.value as RelationKind)}
            >
              <option value="standalone">独立新根卡</option>
              <option value="adjacent" disabled={cards.length === 0}>
                相邻分支（adjacent）
              </option>
              <option value="congener" disabled={cards.length === 0}>
                同类实例（congener）
              </option>
            </select>
            {relationKind !== 'standalone' ? (
              <select
                className="kb-select kb-relation-target"
                aria-label="关联目标卡片"
                required
                aria-invalid={error && !targetId.trim() ? true : undefined}
                value={targetId}
                onChange={(e) => setTargetId(e.target.value)}
              >
                {cards.map((c) => (
                  <option key={c.id} value={c.id}>
                    [[{c.id}]] {c.title}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
        </div>

        <div className="kb-field">
          <label className="kb-field-label" htmlFor="kb-create-title">
            卡片标题
          </label>
          <input
            id="kb-create-title"
            type="text"
            className="kb-input"
            aria-label="卡片标题"
            required
            aria-invalid={error && !title.trim() ? true : undefined}
            aria-describedby={error ? 'kb-create-error' : undefined}
            placeholder="简洁概括该原子知识点的核心命题"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>

        <div className="kb-field-grid">
          <div className="kb-field">
            <label className="kb-field-label" htmlFor="kb-create-cues">
              检索线索（逗号分隔）
            </label>
            <input
              id="kb-create-cues"
              type="text"
              className="kb-input"
              aria-label="检索线索"
              placeholder="例如：FakeIP, TTL"
              value={cuesInput}
              onChange={(e) => setCuesInput(e.target.value)}
            />
          </div>

          <div className="kb-field">
            <label className="kb-field-label" htmlFor="kb-create-refs">
              前序引用编号（逗号或空格分隔）
            </label>
            <input
              id="kb-create-refs"
              type="text"
              className="kb-input"
              aria-label="前序引用"
              placeholder="例如：19, 32"
              value={refsInput}
              onChange={(e) => setRefsInput(e.target.value)}
            />
          </div>
        </div>

        <div className="kb-field">
          <div className="kb-md-head">
            <label className="kb-field-label" htmlFor="kb-create-body">
              卡片正文（支持 Markdown）
            </label>
            <div className="kb-md-tabs" role="tablist" aria-label="正文模式">
              <button
                type="button"
                role="tab"
                id="kb-create-body-tab-edit"
                aria-controls="kb-create-body-panel"
                aria-selected={bodyMode === 'edit'}
                className={bodyMode === 'edit' ? 'kb-md-tab is-active' : 'kb-md-tab'}
                onClick={() => setBodyMode('edit')}
              >
                编辑
              </button>
              <button
                type="button"
                role="tab"
                id="kb-create-body-tab-preview"
                aria-controls="kb-create-body-panel"
                aria-selected={bodyMode === 'preview'}
                className={bodyMode === 'preview' ? 'kb-md-tab is-active' : 'kb-md-tab'}
                onClick={() => setBodyMode('preview')}
              >
                预览
              </button>
            </div>
          </div>
          {bodyMode === 'edit' ? (
            <textarea
              id="kb-create-body"
              className="kb-textarea"
              aria-label="卡片正文"
              required
              aria-invalid={error && !body.trim() ? true : undefined}
              aria-describedby={error ? 'kb-create-error' : undefined}
              rows={7}
              placeholder="撰写自包含的原子论述，可用 [[编号]] 引用其他卡片…"
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          ) : (
            <div
              id="kb-create-body-panel"
              role="tabpanel"
              aria-labelledby="kb-create-body-tab-preview"
              className="kb-md-preview"
              aria-label="正文预览"
            >
              {body.trim() ? (
                <CardBody body={body} onNavigate={() => {}} />
              ) : (
                <p className="kb-md-empty">暂无内容</p>
              )}
            </div>
          )}
        </div>

        <div className="kb-field">
          <label className="kb-field-label" htmlFor="kb-create-rationale">
            提交说明（可选）
          </label>
          <input
            id="kb-create-rationale"
            type="text"
            className="kb-input"
            aria-label="提交说明"
            placeholder="留空则默认使用“新建卡片：标题”"
            value={rationale}
            onChange={(e) => setRationale(e.target.value)}
          />
        </div>

        {error ? (
          <div id="kb-create-error" className="kb-inline-error" role="alert">
            {error}
          </div>
        ) : null}

        {issues.length > 0 ? (
          <ul className="kb-issue-list" aria-label="提交校验问题">
            {issues.map((issue, idx) => (
              <li
                key={`${issue.code}-${issue.target ?? idx}`}
                className={
                  issue.level === 'error'
                    ? 'kb-issue-item kb-issue-item--error'
                    : 'kb-issue-item kb-issue-item--warn'
                }
              >
                <div className="kb-issue-top">
                  <span className="kb-issue-level">{issue.level === 'error' ? '错误' : '警告'}</span>
                  <code className="kb-issue-code">{issue.code}</code>
                </div>
                <p className="kb-issue-msg">{issue.message}</p>
                {issue.hint ? <p className="kb-issue-hint">建议：{issue.hint}</p> : null}
              </li>
            ))}
          </ul>
        ) : null}

        <div className="kb-dialog-actions">
          <button type="button" className="kb-btn" onClick={closeCreateDialog} disabled={submitting}>
            取消
          </button>
          <button type="submit" className="kb-btn kb-btn--primary" disabled={submitting}>
            {submitting ? '提交中…' : '创建卡片'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
