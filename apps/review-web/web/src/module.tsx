import { useEffect } from 'react'
import type { ModuleSidebarProps, WorkspaceModule } from '@ursi/workspace-shell'
import { SidebarFrame, useWorkspace } from '@ursi/workspace-shell'
import { version } from '../package.json'
import type { SessionSummary } from './api'
import { DayList } from './components/DayList'
import { SessionDetail } from './components/SessionDetail'
import { SessionTable } from './components/SessionTable'
import { ReviewProvider, useReview, useSessionDetail } from './store'

/** 本模块对外发布的选中类型：选中的是一条会话。日期是模块内部状态，不进全局选中。 */
export const SESSION_KIND = 'review.session'

export interface ReviewModuleOptions {
  /** 接口地址由宿主注入，默认独立入口用的 `/api`。 */
  apiBaseUrl?: string
}

function labelOf(sessions: SessionSummary[] | null, id: string): string {
  const hit = sessions?.find((item) => item.id === id)
  return hit?.firstPrompt?.slice(0, 60) ?? id.slice(0, 8)
}

function ReviewSidebar({ collapsed, collapse, expand }: ModuleSidebarProps) {
  const { days, daysError, day, sessions, pickDay } = useReview()
  const { select } = useWorkspace()

  // 换一天等于换一批会话，旧的选中不属于新的日期，先清掉再取。
  const pick = (next: string) => {
    select(null)
    pickDay(next)
  }

  return (
    <div className="review-module review-sidebar">
      <SidebarFrame
        title="Review"
        collapsed={collapsed}
        collapse={collapse}
        expand={expand}
        items={[
          { label: '日期', value: day?.slice(5) ?? '-' },
          { label: '会话', value: String(sessions?.length ?? 0) },
        ]}
      >
        <DayList days={days} day={day} error={daysError} onPick={pick} />
      </SidebarFrame>
    </div>
  )
}

function ReviewWorkspace() {
  const { day, sessions, sessionsError } = useReview()
  const { selection, select } = useWorkspace()
  const selected = selection?.kind === SESSION_KIND ? selection.id : null
  const { detail, detailError } = useSessionDetail(selected)
  const groupCounts = countByCwd(sessions)

  // 会话不在当前日期时（换了日期，或链接里带的是别的日子）清掉选中，避免正文栏空转。
  useEffect(() => {
    if (!sessions || !selected) return
    if (!sessions.some((item) => item.id === selected)) select(null)
  }, [sessions, selected, select])

  return (
    <div className={`review-module review-workspace${selected ? ' has-selection' : ''}`}>
      <section className="panel-list">
        <SessionTable
          day={day}
          sessions={sessions}
          error={sessionsError}
          selected={selected}
          onSelect={(id) => select({ kind: SESSION_KIND, id, label: labelOf(sessions, id) })}
          groupCounts={groupCounts}
        />
      </section>
      {selected ? (
        <section className="panel-detail">
          <SessionDetail
            detail={detail}
            error={detailError}
            selected={selected}
            onClose={() => select(null)}
          />
        </section>
      ) : null}
    </div>
  )
}

function countByCwd(sessions: SessionSummary[] | null): Map<string, number> {
  const counts = new Map<string, number>()
  for (const session of sessions ?? []) counts.set(session.cwd, (counts.get(session.cwd) ?? 0) + 1)
  return counts
}

/** 工作区外壳的接入点：外壳只调这个工厂，模块内部的取数与布局留在这里。 */
export function createReviewModule(options: ReviewModuleOptions = {}): WorkspaceModule {
  const apiBaseUrl = options.apiBaseUrl ?? '/api'
  return {
    id: 'review-web',
    title: 'Review',
    version,
    Provider: ({ children }) => <ReviewProvider apiBaseUrl={apiBaseUrl}>{children}</ReviewProvider>,
    Sidebar: ReviewSidebar,
    Workspace: ReviewWorkspace,
    context: {
      kind: SESSION_KIND,
      summary: (selection) => selection.label ?? selection.id.slice(0, 8),
    },
    minSidebarSize: 220,
  }
}
