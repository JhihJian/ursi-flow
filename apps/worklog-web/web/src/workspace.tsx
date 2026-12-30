import { useMemo } from 'react'
import { MarkdownView } from './markdown.tsx'
import { useWorklog } from './store.tsx'
import { STATUS_LABELS, type WorklogSummary } from './types.ts'

function StatusBadge({ status }: { status: WorklogSummary['status'] }) {
  return <span className={`wl-badge is-${status}`}>{STATUS_LABELS[status]}</span>
}

function formatDateRange(start?: string, end?: string): string {
  if (start && end) return `${start} → ${end}`
  if (start) return `${start} 至今`
  return '未标注日期'
}

function DailyView() {
  const { items, selectWorklog } = useWorklog()

  const grouped = useMemo(() => {
    const map = new Map<string, WorklogSummary[]>()
    const add = (date: string, item: WorklogSummary) => {
      const list = map.get(date) ?? []
      if (!list.some((existing) => existing.id === item.id)) {
        list.push(item)
      }
      map.set(date, list)
    }

    for (const item of items) {
      const dates = new Set<string>()
      if (item.startDate) dates.add(item.startDate)
      if (item.endDate) dates.add(item.endDate)
      for (const d of item.timelineDates) dates.add(d)
      if (dates.size === 0) {
        add('未标注日期', item)
      } else {
        for (const d of dates) add(d, item)
      }
    }

    return Array.from(map.entries()).sort((a, b) => b[0].localeCompare(a[0]))
  }, [items])

  if (items.length === 0) {
    return (
      <div className="wl-empty-state">
        <h3>还没有工作记录</h3>
        <p>使用 CLI 快速创建第一条目录记录：</p>
        <pre className="wl-code-block">
          <code>node apps/worklog-web/server/src/cli.ts new 工作日报web开发 --project ursiflow</code>
        </pre>
      </div>
    )
  }

  return (
    <div className="wl-daily-list">
      {grouped.map(([date, dayItems]) => (
        <section key={date} className="wl-day-group">
          <header className="wl-day-header">
            <h3 className="wl-day-title">{date}</h3>
            <span className="wl-day-count">{dayItems.length} 项</span>
          </header>
          <div className="wl-card-grid">
            {dayItems.map((item) => (
              <article
                key={`${date}-${item.id}`}
                className="wl-card"
                onClick={() => selectWorklog(item.id)}
              >
                <div className="wl-card-head">
                  <div className="wl-card-title">{item.title}</div>
                  <StatusBadge status={item.status} />
                </div>
                <div className="wl-card-meta">
                  {item.project && <span className="wl-chip">{item.project}</span>}
                  <span>{formatDateRange(item.startDate, item.endDate)}</span>
                  <span>{item.fileCount} md</span>
                  {item.errorCount > 0 && (
                    <span className="wl-issue-pill is-error">错误 {item.errorCount}</span>
                  )}
                  {item.warningCount > 0 && (
                    <span className="wl-issue-pill is-warning">警告 {item.warningCount}</span>
                  )}
                </div>
                {item.summary && <p className="wl-card-summary">{item.summary}</p>}
              </article>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}

function ListView() {
  const { items, selectWorklog } = useWorklog()

  return (
    <div className="wl-table-wrap">
      <table className="wl-table">
        <thead>
          <tr>
            <th>状态</th>
            <th>项目</th>
            <th>主题</th>
            <th>起止日期</th>
            <th>完结总结</th>
            <th>文档</th>
            <th>校验</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id} onClick={() => selectWorklog(item.id)}>
              <td>
                <StatusBadge status={item.status} />
              </td>
              <td className="wl-mono">{item.project ?? '-'}</td>
              <td className="wl-strong">{item.title}</td>
              <td className="wl-mono">{formatDateRange(item.startDate, item.endDate)}</td>
              <td className="wl-summary-cell">{item.summary || '-'}</td>
              <td className="wl-mono">{item.fileCount}</td>
              <td className="wl-mono">
                {item.errorCount > 0
                  ? `错误 ${item.errorCount}`
                  : item.warningCount > 0
                    ? `警告 ${item.warningCount}`
                    : '通过'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function CheckView() {
  const { checkReport, selectWorklog } = useWorklog()
  if (!checkReport) return <div className="wl-empty-hint">正在加载校验结果…</div>

  return (
    <div className="wl-check-view">
      <div className="wl-check-summary">
        <div>
          <span className="wl-stat-label">工作目录</span>
          <span className="wl-stat-value wl-mono">{checkReport.rootDir}</span>
        </div>
        <div>
          <span className="wl-stat-label">总数 / 合规</span>
          <span className="wl-stat-value wl-mono">
            {checkReport.totalDirs} / {checkReport.validDirs}
          </span>
        </div>
        <div>
          <span className="wl-stat-label">错误 / 警告</span>
          <span className="wl-stat-value wl-mono">
            {checkReport.errorCount} / {checkReport.warningCount}
          </span>
        </div>
      </div>

      {checkReport.items.length === 0 ? (
        <div className="wl-empty-hint">暂无可校验的工作目录</div>
      ) : (
        <div className="wl-check-list">
          {checkReport.items.map((item) => (
            <section key={item.dirName} className="wl-check-card">
              <div className="wl-check-head">
                <button
                  type="button"
                  className="wl-md-link wl-strong"
                  onClick={() => selectWorklog(item.dirName)}
                >
                  {item.dirName}
                </button>
                <span className={`wl-issue-pill ${item.valid ? 'is-ok' : item.errorCount > 0 ? 'is-error' : 'is-warning'}`}>
                  {item.valid
                    ? `通过 · ${item.reachableFiles.length}/${item.totalMdFiles} 可达`
                    : `错误 ${item.errorCount} · 警告 ${item.warningCount}`}
                </span>
              </div>
              {item.issues.length > 0 && (
                <ul className="wl-issue-list">
                  {item.issues.map((issue, idx) => (
                    <li key={idx} className={`wl-issue-item is-${issue.severity}`}>
                      <span className="wl-mono">[{issue.code}]</span>{' '}
                      {issue.file && (
                        <span className="wl-mono">
                          {issue.file}
                          {issue.line ? `:${issue.line}` : ''}{' '}
                        </span>
                      )}
                      {issue.message}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  )
}

function DetailView() {
  const { detail, activeFile, activeFileContent, detailLoading, openFile, selectWorklog } =
    useWorklog()

  if (!detail) return null

  const outline = detail.outline
  const unreachableSet = new Set(detail.check.unreachableFiles)

  return (
    <div className="wl-detail">
      <div className="wl-detail-topbar">
        <button type="button" className="wl-btn" onClick={() => selectWorklog(null)}>
          ← 返回
        </button>
        <div className="wl-detail-title-group">
          <h2 className="wl-detail-title">{detail.title}</h2>
          <div className="wl-detail-meta">
            <StatusBadge status={detail.status} />
            {detail.project && <span className="wl-chip">{detail.project}</span>}
            <span className="wl-mono">{formatDateRange(detail.startDate, detail.endDate)}</span>
            <span className="wl-mono wl-muted">{detail.dirName}</span>
          </div>
        </div>
        <span
          className={`wl-issue-pill ${detail.check.valid ? 'is-ok' : detail.check.errorCount > 0 ? 'is-error' : 'is-warning'}`}
        >
          {detail.check.valid
            ? `索引完整 ${detail.check.reachableFiles.length}/${detail.check.totalMdFiles}`
            : `错误 ${detail.check.errorCount} · 警告 ${detail.check.warningCount}`}
        </span>
      </div>

      <div className="wl-detail-body">
        <div className="wl-detail-main">
          {detailLoading ? (
            <div className="wl-empty-hint">加载中…</div>
          ) : activeFile !== 'OUTLINE.md' && activeFileContent !== null ? (
            <div className="wl-subdoc">
              <div className="wl-subdoc-bar">
                <button
                  type="button"
                  className="wl-btn"
                  onClick={() => void openFile('OUTLINE.md')}
                >
                  ← OUTLINE.md
                </button>
                <span className="wl-mono">{activeFile}</span>
              </div>
              <MarkdownView
                content={activeFileContent}
                currentFile={activeFile}
                onOpenRelative={(target) => void openFile(target)}
              />
            </div>
          ) : outline ? (
            <div className="wl-outline">
              <section className="wl-summary-banner">
                <div className="wl-section-label">完结总结</div>
                {outline.summary ? (
                  <MarkdownView
                    content={outline.summary}
                    currentFile="OUTLINE.md"
                    onOpenRelative={(target) => void openFile(target)}
                  />
                ) : (
                  <p className="wl-muted">（未填写完结总结）</p>
                )}
              </section>

              <section className="wl-section-card">
                <div className="wl-section-label">意图与目标</div>
                {outline.intent ? (
                  <MarkdownView
                    content={outline.intent}
                    currentFile="OUTLINE.md"
                    onOpenRelative={(target) => void openFile(target)}
                  />
                ) : (
                  <p className="wl-muted">（未填写意图与目标）</p>
                )}
              </section>

              <section className="wl-section-card">
                <div className="wl-section-label">时间线</div>
                {outline.timeline.length > 0 ? (
                  <ul className="wl-timeline">
                    {outline.timeline.map((entry, idx) => (
                      <li key={idx} className="wl-timeline-item">
                        <span className="wl-timeline-date wl-mono">
                          {entry.date}
                          {entry.time ? ` ${entry.time}` : ''}
                        </span>
                        <span className="wl-timeline-text">{entry.text}</span>
                      </li>
                    ))}
                  </ul>
                ) : outline.timelineRaw ? (
                  <MarkdownView
                    content={outline.timelineRaw}
                    currentFile="OUTLINE.md"
                    onOpenRelative={(target) => void openFile(target)}
                  />
                ) : (
                  <p className="wl-muted">（暂无时间线记录）</p>
                )}
              </section>

              <section className="wl-section-card">
                <div className="wl-section-label">相关文件索引</div>
                {outline.indexRaw ? (
                  <MarkdownView
                    content={outline.indexRaw}
                    currentFile="OUTLINE.md"
                    onOpenRelative={(target) => void openFile(target)}
                  />
                ) : (
                  <p className="wl-muted">（暂无相关文件索引）</p>
                )}
              </section>
            </div>
          ) : (
            <div className="wl-empty-state">
              <h3>缺少 OUTLINE.md</h3>
              <p>请在当前工作目录下补充 OUTLINE.md。</p>
            </div>
          )}

          {detail.check.issues.length > 0 && (
            <section className="wl-section-card wl-issues-panel">
              <div className="wl-section-label">校验问题</div>
              <ul className="wl-issue-list">
                {detail.check.issues.map((issue, idx) => (
                  <li key={idx} className={`wl-issue-item is-${issue.severity}`}>
                    <span className="wl-mono">[{issue.code}]</span>{' '}
                    {issue.file && (
                      <span className="wl-mono">
                        {issue.file}
                        {issue.line ? `:${issue.line}` : ''}{' '}
                      </span>
                    )}
                    {issue.message}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        <aside className="wl-detail-files">
          <div className="wl-section-label">目录文件 ({detail.files.length})</div>
          <ul className="wl-file-list">
            {detail.files.map((file) => {
              const isUnreachable = unreachableSet.has(file)
              return (
                <li key={file}>
                  <button
                    type="button"
                    className={`wl-file-btn${activeFile === file ? ' is-active' : ''}${isUnreachable ? ' is-orphan' : ''}`}
                    onClick={() => void openFile(file)}
                    title={isUnreachable ? '未从 OUTLINE.md 递归索引到达' : file}
                  >
                    <span className="wl-mono">{file}</span>
                    {isUnreachable && <span className="wl-orphan-tag">孤立</span>}
                  </button>
                </li>
              )
            })}
          </ul>
        </aside>
      </div>
    </div>
  )
}

export function WorklogWorkspace() {
  const { selectedId, viewMode, error } = useWorklog()

  return (
    <div className="wl-app wl-workspace">
      {error && <div className="wl-error-banner">{error}</div>}
      {selectedId ? (
        <DetailView />
      ) : viewMode === 'daily' ? (
        <DailyView />
      ) : viewMode === 'list' ? (
        <ListView />
      ) : (
        <CheckView />
      )}
    </div>
  )
}
