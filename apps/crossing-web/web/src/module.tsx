import { useMemo, useState, type ReactNode } from 'react'
import type { EntityUri, ObjectStatus } from '@ursi/entity'
import {
  SidebarFrame,
  useOptionalWorkspace,
  type ModuleSidebarProps,
  type WorkspaceModule,
} from '@ursi/workspace-shell'
import { version } from '../package.json'
import { EntityCardView, STATUS_LABELS } from './components/EntityCardView.tsx'
import { RelationGraph } from './components/RelationGraph.tsx'
import { CrossingProvider, useCrossing, type CrossingHostOptions } from './store.tsx'

export type { CrossingHostOptions }

export interface CrossingCommands {
  focusEntity: (uri: EntityUri) => void
  refresh: () => void
}

function CrossingSidebar({ collapsed, collapse, expand, dock }: ModuleSidebarProps) {
  const workspace = useOptionalWorkspace()
  const {
    objects,
    activeUri,
    pinnedUri,
    setPinnedUri,
    neighborhood,
    neighborhoodLoading,
    loading,
    refresh,
    navigateEntity,
    openLocation,
    setViewMode,
  } = useCrossing()

  const activeObjects = useMemo(
    () => objects.filter((card) => card.entityType === 'object' && card.status === 'in_progress'),
    [objects],
  )

  const openCompanion = (mode: 'split' | 'focus') => {
    if (!workspace) return
    workspace.setCompanionMode(mode)
    workspace.setCompanionOpen(true)
  }

  const content = (
    <div className="crossing-app crossing-sidebar">
      <div className="crossing-toolbar">
        <button
          type="button"
          className="crossing-btn"
          onClick={() => void refresh()}
          disabled={loading || neighborhoodLoading}
        >
          {loading || neighborhoodLoading ? '刷新中…' : '刷新'}
        </button>
        {pinnedUri ? (
          <button type="button" className="crossing-btn" onClick={() => setPinnedUri(null)}>
            返回列表
          </button>
        ) : null}
        <div className="crossing-toolbar-spacer" />
        {workspace ? (
          <>
            <button
              type="button"
              className={`crossing-btn ${workspace.companionOpen && workspace.companionMode === 'split' ? 'is-primary' : ''}`}
              onClick={() => openCompanion('split')}
            >
              分屏
            </button>
            <button
              type="button"
              className={`crossing-btn ${workspace.companionOpen && workspace.companionMode === 'focus' ? 'is-primary' : ''}`}
              onClick={() => openCompanion('focus')}
            >
              独显
            </button>
            {workspace.companionOpen ? (
              <button
                type="button"
                className="crossing-btn"
                onClick={() => workspace.setCompanionOpen(false)}
              >
                收起
              </button>
            ) : null}
          </>
        ) : null}
      </div>

      <div className="crossing-scroll">
        {activeUri && !neighborhood && neighborhoodLoading ? (
          <div className="crossing-empty">正在加载关联…</div>
        ) : activeUri && neighborhood ? (
          <div className="crossing-hood">
            <section className="crossing-section">
              <div className="crossing-section-head">
                <span>当前实体</span>
                <button
                  type="button"
                  className="crossing-link-btn"
                  onClick={() => {
                    setViewMode('graph')
                    openCompanion('split')
                  }}
                >
                  关系图 →
                </button>
              </div>
              <EntityCardView
                card={neighborhood.center}
                defaultExpanded
                onNavigate={(uri) => void navigateEntity(uri)}
                onOpenLocation={(loc) => void openLocation(loc)}
              />
            </section>

            {neighborhood.upstream.length > 0 ? (
              <section className="crossing-section">
                <div className="crossing-section-head">
                  <span>上游来源 · {neighborhood.upstream.length}</span>
                </div>
                <div className="crossing-list">
                  {neighborhood.upstream.map(({ relation, card }) => (
                    <EntityCardView
                      key={`${relation.from}-${relation.verb}`}
                      card={card}
                      relationVerb={relation.verb}
                      compact
                      onFocus={(uri) => setPinnedUri(uri)}
                      onNavigate={(uri) => void navigateEntity(uri)}
                      onOpenLocation={(loc) => void openLocation(loc)}
                    />
                  ))}
                </div>
              </section>
            ) : null}

            {neighborhood.items.length > 0 ? (
              <section className="crossing-section">
                <div className="crossing-section-head">
                  <span>过程产物 · {neighborhood.items.length}</span>
                </div>
                <div className="crossing-list">
                  {neighborhood.items.map(({ relation, card }) => (
                    <EntityCardView
                      key={`${relation.to}-${relation.verb}`}
                      card={card}
                      relationVerb={relation.verb}
                      compact
                      onOpenLocation={(loc) => void openLocation(loc)}
                    />
                  ))}
                </div>
              </section>
            ) : null}

            {neighborhood.downstream.length > 0 ? (
              <section className="crossing-section">
                <div className="crossing-section-head">
                  <span>下游派出 · {neighborhood.downstream.length}</span>
                </div>
                <div className="crossing-list">
                  {neighborhood.downstream.map(({ relation, card }) => (
                    <EntityCardView
                      key={`${relation.to}-${relation.verb}`}
                      card={card}
                      relationVerb={relation.verb}
                      compact
                      onFocus={(uri) => setPinnedUri(uri)}
                      onNavigate={(uri) => void navigateEntity(uri)}
                      onOpenLocation={(loc) => void openLocation(loc)}
                    />
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        ) : (
          <section className="crossing-section">
            <div className="crossing-section-head">
              <span>进行中的工作对象 · {activeObjects.length}</span>
            </div>
            {activeObjects.length === 0 ? (
              <div className="crossing-empty">暂无进行中的工作对象</div>
            ) : (
              <div className="crossing-list">
                {activeObjects.map((card) => (
                  <EntityCardView
                    key={card.uri}
                    card={card}
                    compact
                    onFocus={(uri) => setPinnedUri(uri)}
                    onNavigate={(uri) => void navigateEntity(uri)}
                    onOpenLocation={(loc) => void openLocation(loc)}
                  />
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  )

  if (dock === 'right') {
    if (collapsed) return null
    return content
  }

  return (
    <SidebarFrame
      title="交汇"
      collapsed={collapsed}
      collapse={collapse}
      expand={expand}
      items={[{ label: '进行中', value: String(activeObjects.length) }]}
    >
      {content}
    </SidebarFrame>
  )
}

function CrossingWorkspace() {
  const workspace = useOptionalWorkspace()
  const {
    objects,
    metas,
    errors,
    loading,
    neighborhood,
    viewMode,
    setViewMode,
    appFilter,
    setAppFilter,
    locationFilter,
    setLocationFilter,
    queryFilter,
    setQueryFilter,
    setPinnedUri,
    refresh,
    navigateEntity,
    openLocation,
  } = useCrossing()

  const grouped = useMemo(() => {
    const cols: Record<ObjectStatus, typeof objects> = {
      pending: [],
      in_progress: [],
      completed: [],
    }
    for (const card of objects) {
      if (card.entityType === 'object') {
        cols[card.status].push(card)
      }
    }
    return cols
  }, [objects])

  return (
    <div className="crossing-app crossing-workspace">
      <div className="crossing-ws-bar">
        <div className="crossing-segmented" role="tablist" aria-label="视图模式">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'board'}
            className={viewMode === 'board' ? 'crossing-seg-btn is-active' : 'crossing-seg-btn'}
            onClick={() => setViewMode('board')}
          >
            看板视图
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'graph'}
            className={viewMode === 'graph' ? 'crossing-seg-btn is-active' : 'crossing-seg-btn'}
            onClick={() => setViewMode('graph')}
          >
            关系图
          </button>
        </div>

        {viewMode === 'board' ? (
          <>
            <select
              className="crossing-select"
              value={appFilter}
              aria-label="按应用筛选"
              onChange={(e) => setAppFilter(e.target.value)}
            >
              <option value="all">全部应用</option>
              {metas.map((m) => (
                <option key={m.app} value={m.app}>
                  {m.title} ({m.app})
                </option>
              ))}
            </select>

            <input
              type="search"
              className="crossing-input"
              placeholder="位置 URI 筛选…"
              value={locationFilter}
              onChange={(e) => setLocationFilter(e.target.value)}
            />

            <input
              type="search"
              className="crossing-input"
              placeholder="关键词筛选…"
              value={queryFilter}
              onChange={(e) => setQueryFilter(e.target.value)}
            />
          </>
        ) : null}

        <button
          type="button"
          className="crossing-btn"
          onClick={() => void refresh()}
          disabled={loading}
        >
          {loading ? '加载中…' : '刷新'}
        </button>

        {workspace ? (
          <div className="crossing-ws-companion-btns">
            {workspace.companionMode === 'focus' ? (
              <button
                type="button"
                className="crossing-btn"
                onClick={() => workspace.setCompanionMode('split')}
              >
                分屏
              </button>
            ) : (
              <button
                type="button"
                className="crossing-btn"
                onClick={() => workspace.setCompanionMode('focus')}
              >
                独显
              </button>
            )}
            <button
              type="button"
              className="crossing-btn"
              onClick={() => workspace.setCompanionOpen(false)}
            >
              关闭
            </button>
          </div>
        ) : null}
      </div>

      {errors.length > 0 ? (
        <div className="crossing-errors" title={errors.map((e) => `${e.app}: ${e.message}`).join('\n')}>
          离线应用：{errors.map((e) => e.app).join('、')}
        </div>
      ) : null}

      <div className="crossing-ws-body">
        {viewMode === 'board' ? (
          <div className="crossing-board">
            {(['pending', 'in_progress', 'completed'] as ObjectStatus[]).map((status) => (
              <div key={status} className="crossing-column">
                <div className="crossing-column-head">
                  <span className={`crossing-status crossing-status--${status}`}>
                    <span className="crossing-status-dot" aria-hidden="true" />
                    {STATUS_LABELS[status]}
                  </span>
                  <span className="crossing-column-count">{grouped[status].length}</span>
                </div>
                <div className="crossing-column-list">
                  {grouped[status].length === 0 ? (
                    <div className="crossing-empty">无</div>
                  ) : (
                    grouped[status].map((card) => (
                      <EntityCardView
                        key={card.uri}
                        card={card}
                        onFocus={(uri) => {
                          setPinnedUri(uri)
                          setViewMode('graph')
                        }}
                        onNavigate={(uri) => void navigateEntity(uri)}
                        onOpenLocation={(loc) => void openLocation(loc)}
                      />
                    ))
                  )}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <RelationGraph
            neighborhood={neighborhood}
            onFocus={(uri) => setPinnedUri(uri)}
            onNavigate={(uri) => void navigateEntity(uri)}
          />
        )}
      </div>
    </div>
  )
}

function CrossingStatus() {
  const { objects, neighborhood } = useCrossing()
  const activeCount = objects.filter(
    (c) => c.entityType === 'object' && c.status === 'in_progress',
  ).length
  return (
    <span>
      交汇 · 进行中 {activeCount}
      {neighborhood ? ` · ${neighborhood.center.title}` : ''}
    </span>
  )
}

export function createCrossingModule(
  options: CrossingHostOptions,
): WorkspaceModule & { commands: CrossingCommands } {
  let triggerFocus: ((uri: EntityUri | null) => void) | null = null

  function Provider({ children }: { children: ReactNode }) {
    const [trigger, setTrigger] = useState<{ uri: EntityUri | null; seq: number }>({
      uri: null,
      seq: 0,
    })
    triggerFocus = (uri) => setTrigger((prev) => ({ uri, seq: prev.seq + 1 }))
    return (
      <CrossingProvider options={options} externalTrigger={trigger}>
        {children}
      </CrossingProvider>
    )
  }

  return {
    id: 'crossing-web',
    title: '交汇',
    version,
    minSidebarSize: 280,
    Provider,
    Sidebar: CrossingSidebar,
    Workspace: CrossingWorkspace,
    context: {
      kind: 'crossing.entity',
      summary: (sel) => sel.label ?? sel.id,
      Status: CrossingStatus,
    },
    commands: {
      focusEntity: (uri) => triggerFocus?.(uri),
      refresh: () => triggerFocus?.(null),
    },
  }
}
