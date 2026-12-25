import { useMemo, useState, type FormEvent } from 'react'
import { SidebarGroup, SidebarRow } from '@ursi/sidebar'
import { SidebarFrame, type ModuleSidebarProps } from '@ursi/workspace-shell'
import { AlertTriangle, CheckCircle2, ExternalLink, FolderOpen, Plus, RefreshCw, Search } from 'lucide-react'
import { clusterCardsByRoot, filterCards, isSuperseded, type ClusteredCardItem } from '../cluster'
import { useKb } from '../context'
import { formatLocationLabel } from '../location'
import { LocationDialog } from './LocationDialog'

function kindBadgeLabel(kind: ClusteredCardItem['kind']): string | null {
  if (kind === 'congener') return '同类'
  if (kind === 'adjacent') return '相邻'
  return null
}

function CardRowItem({
  item,
  selectedCardId,
  onSelect,
}: {
  item: ClusteredCardItem
  selectedCardId: string | null
  onSelect: (id: string) => void
}) {
  const { card, kind } = item
  const superseded = isSuperseded(card.supersededBy)
  const relLabel = kindBadgeLabel(kind)
  const metaParts: string[] = []
  if (relLabel) metaParts.push(relLabel)
  if (card.cues.length > 0) metaParts.push(card.cues.slice(0, 3).join(' · '))

  return (
    <SidebarRow
      active={selectedCardId === card.id}
      ariaCurrent={selectedCardId === card.id ? 'true' : undefined}
      className={superseded ? 'kb-row kb-row--superseded' : 'kb-row'}
      data-card-id={card.id}
      title={superseded ? `${card.id} ${card.title}（已被 ${card.supersededBy} 取代）` : `${card.id} ${card.title}`}
      onClick={() => onSelect(card.id)}
      label={
        <span className="kb-row-label">
          <span className="kb-id-pill">{card.id}</span>
          <span className="kb-row-title">{card.title}</span>
        </span>
      }
      meta={metaParts.length > 0 ? metaParts.join(' · ') : undefined}
      trailing={
        superseded ? (
          <span className="kb-superseded-tag" title={`已被 ${card.supersededBy} 取代`}>
            已取代
          </span>
        ) : undefined
      }
    />
  )
}

export function KbSidebar({ collapsed, collapse, expand, dock }: ModuleSidebarProps) {
  const {
    host,
    locationUri,
    initialized,
    cards,
    issueCounts,
    loadingList,
    listError,
    initializing,
    sidebarFilter,
    setSidebarFilter,
    selectedCardId,
    switchLocation,
    initializeKb,
    refreshCards,
    selectCard,
    runSearch,
    runCheck,
    openCreateDialog,
  } = useKb()

  const [collapsedRoots, setCollapsedRoots] = useState<Set<number>>(() => new Set())
  const [dialogOpen, setDialogOpen] = useState(false)
  const [inlineSwitchOpen, setInlineSwitchOpen] = useState(false)
  const [locationInput, setLocationInput] = useState('')
  const [locationError, setLocationError] = useState<string | null>(null)
  const [switching, setSwitching] = useState(false)

  const filteredCards = useMemo(() => filterCards(cards, sidebarFilter), [cards, sidebarFilter])
  const clusters = useMemo(() => clusterCardsByRoot(filteredCards), [filteredCards])
  const hasFilter = sidebarFilter.trim().length > 0

  const toggleRoot = (root: number) => {
    setCollapsedRoots((prev) => {
      const next = new Set(prev)
      if (next.has(root)) {
        next.delete(root)
      } else {
        next.add(root)
      }
      return next
    })
  }

  const openSwitchLocation = () => {
    setLocationError(null)
    if (host?.listDir) {
      setDialogOpen(true)
      return
    }
    setLocationInput(locationUri || '')
    setInlineSwitchOpen((open) => !open)
  }

  const handleInlineSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setLocationError(null)
    setSwitching(true)
    try {
      await switchLocation(locationInput)
      setInlineSwitchOpen(false)
    } catch (err) {
      setLocationError(err instanceof Error ? err.message : String(err))
    } finally {
      setSwitching(false)
    }
  }

  const totalIssues = issueCounts.error + issueCounts.warn

  const content = (
    <section className="kb-sidebar" aria-label="知识库侧边栏">
      <div className="kb-sb-location" role="group" aria-label="知识库位置与操作">
        <div className="kb-sb-location-row">
          <span className="kb-sb-location-path" title={locationUri || '未绑定知识库目录'}>
            {formatLocationLabel(locationUri)}
          </span>
          <div className="kb-sb-location-actions">
            {host?.openInFiles && locationUri ? (
              <button
                type="button"
                className="kb-icon-btn"
                title="在文件模块打开知识库目录"
                aria-label="在文件模块打开知识库目录"
                onClick={() => {
                  void host.openInFiles?.({ uri: locationUri, source: 'kb', label: '知识库' })
                }}
              >
                <ExternalLink size={13} />
              </button>
            ) : null}
            <button
              type="button"
              className="kb-icon-btn"
              title="新建卡片"
              aria-label="新建卡片"
              disabled={!initialized || loadingList}
              onClick={() => openCreateDialog(selectedCardId)}
            >
              <Plus size={13} />
            </button>
            <button
              type="button"
              className="kb-icon-btn"
              title="切换知识库目录"
              aria-label="切换知识库目录"
              onClick={openSwitchLocation}
            >
              <FolderOpen size={13} />
            </button>
            <button
              type="button"
              className="kb-icon-btn"
              title="刷新卡片列表"
              aria-label="刷新卡片列表"
              disabled={loadingList}
              onClick={() => {
                void refreshCards()
              }}
            >
              <RefreshCw size={13} />
            </button>
          </div>
        </div>

        {inlineSwitchOpen && !host?.listDir ? (
          <form
            className="kb-sb-location-form"
            aria-label="绑定知识库目录"
            onSubmit={(e) => void handleInlineSubmit(e)}
          >
            <input
              type="text"
              className="kb-input"
              aria-label="知识库位置 URI"
              required
              aria-invalid={locationError ? true : undefined}
              aria-describedby={locationError ? 'kb-location-error' : undefined}
              placeholder="/abs/path 或 file:///abs/path"
              value={locationInput}
              onChange={(e) => setLocationInput(e.target.value)}
            />
            <div className="kb-sb-location-form-btns">
              <button type="submit" className="kb-btn kb-btn--primary" disabled={switching}>
                {switching ? '切换中…' : '绑定目录'}
              </button>
              <button
                type="button"
                className="kb-btn"
                onClick={() => {
                  setInlineSwitchOpen(false)
                  setLocationError(null)
                }}
              >
                取消
              </button>
            </div>
            {locationError ? (
              <p id="kb-location-error" className="kb-inline-error" role="alert">
                {locationError}
              </p>
            ) : null}
          </form>
        ) : null}
      </div>

      {!initialized ? (
        <div className="kb-sb-uninit">
          <p className="kb-sb-uninit-text">当前目录尚未初始化为卡片盒知识库</p>
          <button
            type="button"
            className="kb-btn kb-btn--primary kb-btn--full"
            disabled={initializing}
            onClick={() => {
              void initializeKb()
            }}
          >
            {initializing ? '初始化中…' : '一键初始化知识库'}
          </button>
        </div>
      ) : null}

      <div className="kb-sb-meta-bar">
        <span className="kb-sb-count" role="status">
          {hasFilter ? `${filteredCards.length} / ${cards.length} 卡` : `${cards.length} 张卡片`}
        </span>
        <button
          type="button"
          className={
            issueCounts.error > 0
              ? 'kb-check-badge kb-check-badge--error'
              : issueCounts.warn > 0
                ? 'kb-check-badge kb-check-badge--warn'
                : 'kb-check-badge kb-check-badge--ok'
          }
          title="查看知识库基线校验详情"
          onClick={() => {
            void runCheck()
          }}
        >
          {totalIssues > 0 ? <AlertTriangle size={12} /> : <CheckCircle2 size={12} />}
          <span>
            {issueCounts.error > 0
              ? `校验 ${issueCounts.error} 错${issueCounts.warn > 0 ? ` · ${issueCounts.warn} 警` : ''}`
              : issueCounts.warn > 0
                ? `校验 ${issueCounts.warn} 警告`
                : '校验通过'}
          </span>
        </button>
      </div>

      <div className="kb-sb-filter" role="search" aria-label="卡片过滤">
        <input
          type="search"
          className="kb-input kb-sb-filter-input"
          aria-label="过滤卡片"
          placeholder="过滤编号 / 标题 / 线索…"
          value={sidebarFilter}
          onChange={(e) => setSidebarFilter(e.target.value)}
        />
        <button
          type="button"
          className="kb-btn kb-sb-search-btn"
          title="全文线索检索"
          aria-label="打开全文线索检索"
          onClick={() => {
            void runSearch(sidebarFilter)
          }}
        >
          <Search size={13} />
        </button>
      </div>

      {listError ? (
        <div className="kb-inline-error kb-sb-error" role="alert">
          {listError}
        </div>
      ) : null}

      <div className="kb-sb-list" role="region" aria-label="知识卡邻域列表" aria-busy={loadingList}>
        {loadingList && cards.length === 0 ? (
          <div className="kb-sb-empty">加载卡片索引…</div>
        ) : clusters.length === 0 ? (
          <div className="kb-sb-empty">
            <div>
              {cards.length === 0 ? (initialized ? '知识库暂无卡片' : '请先初始化知识库') : '没有匹配的卡片'}
            </div>
            {cards.length === 0 && initialized ? (
              <button
                type="button"
                className="kb-btn kb-btn--primary kb-sb-empty-create"
                onClick={() => openCreateDialog()}
              >
                <Plus size={13} />
                <span>新建第一张卡片</span>
              </button>
            ) : null}
          </div>
        ) : (
          clusters.map((cluster) => {
            if (cluster.items.length === 1) {
              const only = cluster.items[0]
              return (
                <CardRowItem
                  key={only.card.id}
                  item={only}
                  selectedCardId={selectedCardId}
                  onSelect={(id) => void selectCard(id)}
                />
              )
            }

            const isOpen = hasFilter || !collapsedRoots.has(cluster.root)
            const trunkItem = cluster.trunk ? cluster.items[0] : null
            const childItems = trunkItem ? cluster.items.slice(1) : cluster.items

            return (
              <SidebarGroup
                key={cluster.root}
                open={isOpen}
                toggleLabel={`${isOpen ? '收起' : '展开'}${
                  trunkItem ? `卡片 ${trunkItem.card.id} ${trunkItem.card.title}` : `根簇 ${cluster.root}`
                }的邻域（${cluster.items.length} 卡）`}
                onToggle={() => toggleRoot(cluster.root)}
                active={trunkItem ? selectedCardId === trunkItem.card.id : false}
                className={
                  trunkItem && isSuperseded(trunkItem.card.supersededBy)
                    ? 'kb-row kb-row--superseded'
                    : 'kb-row'
                }
                onClick={trunkItem ? () => void selectCard(trunkItem.card.id) : undefined}
                label={
                  trunkItem ? (
                    <span className="kb-row-label">
                      <span className="kb-id-pill">{trunkItem.card.id}</span>
                      <span className="kb-row-title">{trunkItem.card.title}</span>
                    </span>
                  ) : (
                    <span className="kb-row-label">
                      <span className="kb-id-pill">#{cluster.root}</span>
                      <span className="kb-row-title">根簇（{cluster.items.length} 卡）</span>
                    </span>
                  )
                }
                meta={
                  trunkItem
                    ? trunkItem.card.cues.slice(0, 3).join(' · ') || `${cluster.items.length} 卡邻域`
                    : undefined
                }
                trailing={
                  trunkItem && isSuperseded(trunkItem.card.supersededBy) ? (
                    <span className="kb-superseded-tag" title={`已被 ${trunkItem.card.supersededBy} 取代`}>
                      已取代
                    </span>
                  ) : (
                    <span className="kb-cluster-count">{cluster.items.length}</span>
                  )
                }
              >
                {childItems.map((child) => (
                  <CardRowItem
                    key={child.card.id}
                    item={child}
                    selectedCardId={selectedCardId}
                    onSelect={(id) => void selectCard(id)}
                  />
                ))}
              </SidebarGroup>
            )
          })
        )}
      </div>

      {host?.listDir ? (
        <LocationDialog
          open={dialogOpen}
          currentUri={locationUri}
          listDir={host.listDir}
          createDir={host.createDir}
          onClose={() => setDialogOpen(false)}
          onSubmitUri={async (uri) => {
            await switchLocation(uri)
          }}
        />
      ) : null}
    </section>
  )

  if (dock === 'right') {
    return collapsed ? null : content
  }

  return (
    <SidebarFrame
      title="知识库"
      collapsed={collapsed}
      collapse={collapse}
      expand={expand}
      items={[
        { label: '卡片', value: String(cards.length) },
        ...(totalIssues > 0 ? [{ label: '校验', value: String(totalIssues) }] : []),
      ]}
    >
      {content}
    </SidebarFrame>
  )
}
