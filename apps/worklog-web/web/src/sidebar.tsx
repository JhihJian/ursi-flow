import { SidebarRow } from '@ursi/sidebar'
import { SidebarFrame, type ModuleSidebarProps } from '@ursi/workspace-shell'
import { useWorklog } from './store.tsx'
import { STATUS_LABELS, type WorklogViewMode } from './types.ts'

export function WorklogSidebarContent({
  onSelectItem,
}: {
  onSelectItem?: (id: string, label: string) => void
}) {
  const {
    items,
    projects,
    selectedId,
    viewMode,
    filterStatus,
    filterProject,
    query,
    checkReport,
    loading,
    setViewMode,
    setFilterStatus,
    setFilterProject,
    setQuery,
    selectWorklog,
    refresh,
  } = useWorklog()

  const issueCount = (checkReport?.errorCount ?? 0) + (checkReport?.warningCount ?? 0)

  const modes: Array<{ id: WorklogViewMode; label: string }> = [
    { id: 'daily', label: '日报' },
    { id: 'list', label: '主题' },
    { id: 'check', label: issueCount > 0 ? `校验 ${issueCount}` : '校验' },
  ]

  return (
    <div className="wl-app wl-sidebar">
      <div className="wl-mode-tabs">
        {modes.map((m) => (
          <button
            key={m.id}
            type="button"
            className={`wl-tab-btn${viewMode === m.id ? ' is-active' : ''}`}
            onClick={() => {
              setViewMode(m.id)
              if (m.id === 'check') selectWorklog(null)
            }}
          >
            {m.label}
          </button>
        ))}
        <button
          type="button"
          className="wl-icon-btn"
          onClick={() => void refresh()}
          title="重新扫描工作目录"
          aria-label="重新扫描"
        >
          {loading ? '…' : '↻'}
        </button>
      </div>

      <div className="wl-filters">
        <input
          type="search"
          className="wl-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索主题 / 总结 / 日期"
        />
        <div className="wl-filter-row">
          <select
            className="wl-select"
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value)}
            aria-label="按状态筛选"
          >
            <option value="">全部状态</option>
            <option value="active">进行中</option>
            <option value="done">已完成</option>
            <option value="paused">暂停</option>
            <option value="dropped">已废弃</option>
          </select>
          <select
            className="wl-select"
            value={filterProject}
            onChange={(e) => setFilterProject(e.target.value)}
            aria-label="按项目筛选"
          >
            <option value="">全部项目</option>
            {projects.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="wl-sidebar-list">
        {items.length === 0 ? (
          <div className="wl-empty-hint">暂无匹配的工作记录</div>
        ) : (
          items.map((item) => {
            const active = selectedId === item.id
            const metaParts = [
              STATUS_LABELS[item.status],
              item.project,
              item.startDate,
              item.errorCount > 0 ? `缺${item.errorCount}` : undefined,
            ].filter(Boolean)
            return (
              <SidebarRow
                key={item.id}
                label={item.title}
                meta={metaParts.join(' · ')}
                className={`wl-row${active ? ' is-selected' : ''}${item.errorCount > 0 ? ' has-error' : ''}`}
                onClick={() => {
                  selectWorklog(item.id)
                  onSelectItem?.(item.id, item.title)
                }}
              />
            )
          })
        )}
      </div>
    </div>
  )
}

export function WorklogSidebar({
  collapsed,
  collapse,
  expand,
  onSelectItem,
}: ModuleSidebarProps & {
  onSelectItem?: (id: string, label: string) => void
}) {
  const { items, checkReport } = useWorklog()
  const activeCount = items.filter((i) => i.status === 'active').length
  const issueCount = (checkReport?.errorCount ?? 0) + (checkReport?.warningCount ?? 0)

  return (
    <SidebarFrame
      title="工作日报"
      collapsed={collapsed}
      collapse={collapse}
      expand={expand}
      items={[
        { label: '进行中', value: String(activeCount) },
        { label: '总计', value: String(items.length) },
        { label: '问题', value: String(issueCount) },
      ]}
    >
      <WorklogSidebarContent onSelectItem={onSelectItem} />
    </SidebarFrame>
  )
}
