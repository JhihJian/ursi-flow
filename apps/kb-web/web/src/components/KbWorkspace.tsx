import { useEffect, useState, type FormEvent } from 'react'
import { copyText } from '@ursi/clipboard'
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  GitBranch,
  Link2,
  Plus,
  Search,
  Sparkles,
} from 'lucide-react'
import { isSuperseded } from '../cluster'
import { useKb } from '../context'
import { localPathFromUri } from '../location'
import { formatCardAsMarkdown, resolveSupersededBy } from '../markdown'
import type { CardRefPreview } from '../types'
import { CardBody } from './CardBody'
import { CreateCardDialog } from './CreateCardDialog'

function RefLinkList({
  title,
  items,
  emptyText,
  onSelect,
}: {
  title: string
  items: CardRefPreview[]
  emptyText: string
  onSelect: (id: string) => void
}) {
  return (
    <div className="kb-link-group" role="group" aria-label={`${title}，共 ${items.length} 张`}>
      <div className="kb-link-group-title">
        <span>{title}</span>
        <span className="kb-link-count">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <div className="kb-link-empty">{emptyText}</div>
      ) : (
        <div className="kb-link-chips">
          {items.map((item) => {
            const superseded = isSuperseded(item.supersededBy)
            return (
              <button
                key={item.id}
                type="button"
                className={superseded ? 'kb-ref-chip kb-ref-chip--superseded' : 'kb-ref-chip'}
                title={superseded ? `[[${item.id}]] ${item.title}（已被 ${item.supersededBy} 取代）` : `[[${item.id}]] ${item.title}`}
                aria-label={`打开卡片 ${item.id} ${item.title}${superseded ? `（已被 ${item.supersededBy} 取代）` : ''}`}
                onClick={() => onSelect(item.id)}
              >
                <span className="kb-id-pill">{item.id}</span>
                <span className="kb-ref-chip-title">{item.title}</span>
                {superseded ? <span className="kb-superseded-mini">已取代</span> : null}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function KbWorkspace() {
  const {
    host,
    locationUri,
    initialized,
    headSha,
    cards,
    issueCounts,
    initializing,
    viewMode,
    setViewMode,
    selectedCardId,
    cardDetail,
    loadingCard,
    cardError,
    searchQuery,
    setSearchQuery,
    searchResult,
    searching,
    searchError,
    checkResult,
    checking,
    checkError,
    initializeKb,
    selectCard,
    runSearch,
    runCheck,
    openCreateDialog,
  } = useKb()

  const [searchLimit, setSearchLimit] = useState(10)
  const [copyStatus, setCopyStatus] = useState<string | null>(null)
  const [copyError, setCopyError] = useState<string | null>(null)

  const [agentTarget, setAgentTarget] = useState<'pi' | 'agy'>('pi')
  const [agentIntent, setAgentIntent] = useState('')
  const [dispatching, setDispatching] = useState(false)
  const [dispatchResult, setDispatchResult] = useState<{
    target: string
    sessionId?: string | null
    answer?: string | null
  } | null>(null)
  const [dispatchError, setDispatchError] = useState<string | null>(null)

  useEffect(() => {
    setCopyStatus(null)
    setCopyError(null)
    setDispatchResult(null)
    setDispatchError(null)
  }, [selectedCardId])

  const handleSearchSubmit = (event: FormEvent) => {
    event.preventDefault()
    void runSearch(searchQuery, searchLimit)
  }

  const handleCopy = async (label: string, text: string) => {
    setCopyError(null)
    try {
      await copyText(text)
      setCopyStatus(label)
      window.setTimeout(() => {
        setCopyStatus((cur) => (cur === label ? null : cur))
      }, 1800)
    } catch (err) {
      setCopyError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDispatchAgent = async (event: FormEvent) => {
    event.preventDefault()
    if (!host?.dispatchAgent || !cardDetail) return
    const intent = agentIntent.trim() || '结合当前知识卡上下文延伸分析，必要时新建相邻或同类卡片。'
    const instruct = [
      `请基于知识库（${locationUri}）中的卡片 [[${cardDetail.card.id}]]《${cardDetail.card.title}》进行延伸或迭代：`,
      intent,
      `当前卡片编号：${cardDetail.card.id}`,
    ].join('\n')

    setDispatching(true)
    setDispatchError(null)
    setDispatchResult(null)
    try {
      const res = await host.dispatchAgent({
        target: agentTarget,
        instruct,
        cwd: localPathFromUri(locationUri),
        wait: false,
      })
      setDispatchResult(res)
      setAgentIntent('')
    } catch (err) {
      setDispatchError(err instanceof Error ? err.message : String(err))
    } finally {
      setDispatching(false)
    }
  }

  const totalIssues = issueCounts.error + issueCounts.warn

  return (
    <section className="kb-workspace" aria-label="知识库工作区">
      <div className="kb-ws-toolbar" role="toolbar" aria-label="知识库工具栏">
        <div className="kb-ws-tabs" role="tablist" aria-label="工作区视图">
          <button
            type="button"
            role="tab"
            id="kb-tab-card"
            aria-controls="kb-ws-panel"
            aria-selected={viewMode === 'card'}
            className={viewMode === 'card' ? 'kb-tab is-active' : 'kb-tab'}
            onClick={() => setViewMode('card')}
          >
            阅读视图
          </button>
          <button
            type="button"
            role="tab"
            id="kb-tab-search"
            aria-controls="kb-ws-panel"
            aria-selected={viewMode === 'search'}
            className={viewMode === 'search' ? 'kb-tab is-active' : 'kb-tab'}
            onClick={() => setViewMode('search')}
          >
            全文检索
          </button>
          <button
            type="button"
            role="tab"
            id="kb-tab-check"
            aria-controls="kb-ws-panel"
            aria-selected={viewMode === 'check'}
            className={viewMode === 'check' ? 'kb-tab is-active' : 'kb-tab'}
            onClick={() => {
              void runCheck()
            }}
          >
            基线校验{totalIssues > 0 ? ` (${totalIssues})` : ''}
          </button>
        </div>

        <form className="kb-ws-quicksearch" role="search" aria-label="全文检索栏" onSubmit={handleSearchSubmit}>
          <input
            type="search"
            className="kb-input kb-ws-search-input"
            aria-label="全文线索检索"
            placeholder="输入线索关键词执行全文检索…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          <button type="submit" className="kb-btn kb-btn--primary" disabled={searching}>
            <Search size={13} />
            <span>{searching ? '检索中…' : '检索'}</span>
          </button>
        </form>

        <button
          type="button"
          className="kb-btn"
          disabled={!initialized}
          onClick={() => openCreateDialog(selectedCardId)}
        >
          <Plus size={13} />
          <span>新建卡片</span>
        </button>

        {headSha ? (
          <span className="kb-head-sha" title={`Git 基线 ${headSha}`}>
            @{headSha.slice(0, 7)}
          </span>
        ) : null}
      </div>

      <div
        className="kb-ws-scroll"
        id="kb-ws-panel"
        role="tabpanel"
        aria-labelledby={`kb-tab-${viewMode}`}
        aria-busy={searching || checking || loadingCard}
      >
        {viewMode === 'search' ? (
          <section className="kb-search-panel" aria-label="全文线索检索结果">
            <div className="kb-search-controls">
              <span className="kb-search-summary" role="status">
                {searchResult
                  ? `“${searchResult.query}” 共命中 ${searchResult.hits.length} 张卡片`
                  : '输入关键词跨标题、线索与正文检索'}
              </span>
              <label className="kb-limit-label">
                <span>上限</span>
                <select
                  className="kb-select"
                  aria-label="检索条数上限"
                  value={searchLimit}
                  onChange={(e) => {
                    const nextLimit = Number(e.target.value)
                    setSearchLimit(nextLimit)
                    if (searchQuery.trim()) {
                      void runSearch(searchQuery, nextLimit)
                    }
                  }}
                >
                  <option value={10}>10</option>
                  <option value={20}>20</option>
                  <option value={50}>50</option>
                </select>
              </label>
            </div>

            {searchError ? (
              <div className="kb-banner kb-banner--error" role="alert">
                {searchError}
              </div>
            ) : null}

            {searching ? (
              <div className="kb-empty-state" role="status">
                正在检索卡片盒…
              </div>
            ) : null}

            {!searching && searchResult && searchResult.hits.length === 0 ? (
              <div className="kb-empty-state" role="status">
                未命中与“{searchResult.query}”相关的卡片
              </div>
            ) : null}

            {!searching && searchResult && searchResult.hits.length > 0 ? (
              <div className="kb-search-hits">
                {searchResult.hits.map((hit) => {
                  const superseded = isSuperseded(hit.card.supersededBy)
                  return (
                    <article
                      key={hit.card.id}
                      className={superseded ? 'kb-hit-card kb-hit-card--superseded' : 'kb-hit-card'}
                    >
                      <div className="kb-hit-head">
                        <button
                          type="button"
                          className="kb-hit-title-btn"
                          aria-label={`打开卡片 ${hit.card.id} ${hit.card.title}`}
                          onClick={() => void selectCard(hit.card.id)}
                        >
                          <span className="kb-id-pill">{hit.card.id}</span>
                          <span className="kb-hit-title">{hit.card.title}</span>
                        </button>
                        <div className="kb-hit-stats">
                          {superseded ? (
                            <span className="kb-superseded-tag">已被 {hit.card.supersededBy} 取代</span>
                          ) : null}
                          <span className="kb-score-pill">相关度 {hit.score.toFixed(2)}</span>
                        </div>
                      </div>

                      {hit.card.cues.length > 0 ? (
                        <div className="kb-cues-row">
                          {hit.card.cues.map((cue) => (
                            <span key={cue} className="kb-cue-chip">
                              {cue}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {hit.snippet ? <p className="kb-hit-snippet">{hit.snippet}</p> : null}

                      <div className="kb-hit-context">
                        {hit.congeners.length > 0 ? (
                          <span className="kb-hit-ctx-group">
                            <span className="kb-hit-ctx-label">同类:</span>
                            {hit.congeners.map((c) => (
                              <button
                                key={c.id}
                                type="button"
                                className="kb-mini-jump"
                                aria-label={`打开同类卡片 ${c.id}`}
                                onClick={() => void selectCard(c.id)}
                              >
                                {c.id}
                              </button>
                            ))}
                          </span>
                        ) : null}
                        {hit.adjacents.length > 0 ? (
                          <span className="kb-hit-ctx-group">
                            <span className="kb-hit-ctx-label">相邻:</span>
                            {hit.adjacents.map((a) => (
                              <button
                                key={a.id}
                                type="button"
                                className="kb-mini-jump"
                                aria-label={`打开相邻卡片 ${a.id}`}
                                onClick={() => void selectCard(a.id)}
                              >
                                {a.id}
                              </button>
                            ))}
                          </span>
                        ) : null}
                        <span className="kb-hit-ctx-counts">
                          依据 {hit.links.refs.length} · 被引 {hit.links.citedBy.length}
                        </span>
                      </div>
                    </article>
                  )
                })}
              </div>
            ) : null}
          </section>
        ) : viewMode === 'check' ? (
          <section className="kb-check-panel" aria-label="基线校验结果">
            <div className="kb-check-head">
              <span className="kb-check-title">知识库基线校验</span>
              <button
                type="button"
                className="kb-btn"
                disabled={checking}
                onClick={() => void runCheck()}
              >
                {checking ? '校验中…' : '重新校验'}
              </button>
            </div>

            {checkError ? (
              <div className="kb-banner kb-banner--error" role="alert">
                {checkError}
              </div>
            ) : null}

            {checking ? (
              <div className="kb-empty-state" role="status">
                正在执行图公理与规范校验…
              </div>
            ) : checkResult ? (
              checkResult.issues.length === 0 ? (
                <div className="kb-banner kb-banner--ok" role="status">
                  <CheckCircle2 size={15} />
                  <span>基线校验通过，未发现错误或警告。</span>
                </div>
              ) : (
                <ul className="kb-issue-list" aria-label="基线校验问题">
                  {checkResult.issues.map((issue, idx) => (
                    <li
                      key={`${issue.code}-${issue.target ?? idx}-${idx}`}
                      className={`kb-issue-item kb-issue-item--${issue.level === 'error' ? 'error' : 'warn'}`}
                    >
                      <div className="kb-issue-top">
                        <span className="kb-issue-level">{issue.level === 'error' ? '错误' : '警告'}</span>
                        <code className="kb-issue-code">{issue.code}</code>
                        {issue.target ? (
                          <button
                            type="button"
                            className="kb-mini-jump"
                            aria-label={`打开出问题的卡片 ${issue.target}`}
                            onClick={() => void selectCard(issue.target!)}
                          >
                            [[{issue.target}]]
                          </button>
                        ) : null}
                      </div>
                      <p className="kb-issue-msg">{issue.message}</p>
                      {issue.hint ? <p className="kb-issue-hint">建议：{issue.hint}</p> : null}
                    </li>
                  ))}
                </ul>
              )
            ) : null}
          </section>
        ) : !initialized && !selectedCardId ? (
          <div className="kb-empty-card">
            <h2 className="kb-empty-title">当前目录尚未初始化</h2>
            <p className="kb-empty-desc">
              绑定位置：<code>{locationUri || '未设置'}</code>
            </p>
            <p className="kb-empty-desc">
              初始化将生成默认 <code>kb.config.json</code> 与同源 <code>AGENTS.md</code> 并完成首次提交，不写入占位卡。
            </p>
            <button
              type="button"
              className="kb-btn kb-btn--primary"
              disabled={initializing}
              onClick={() => {
                void initializeKb()
              }}
            >
              {initializing ? '正在初始化…' : '一键初始化知识库'}
            </button>
          </div>
        ) : !selectedCardId ? (
          <div className="kb-empty-card">
            <h2 className="kb-empty-title">选择一张知识卡开始漫游</h2>
            <p className="kb-empty-desc">
              当前知识库共 {cards.length} 张原子卡片。可从左侧按根聚簇的邻域列表点选，或使用上方检索框按线索召回。
            </p>
            {cards.length > 0 ? (
              <div className="kb-quick-cards">
                {cards.slice(0, 8).map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={isSuperseded(c.supersededBy) ? 'kb-ref-chip kb-ref-chip--superseded' : 'kb-ref-chip'}
                    aria-label={`打开卡片 ${c.id} ${c.title}`}
                    onClick={() => void selectCard(c.id)}
                  >
                    <span className="kb-id-pill">{c.id}</span>
                    <span>{c.title}</span>
                  </button>
                ))}
              </div>
            ) : (
              <button
                type="button"
                className="kb-btn kb-btn--primary"
                onClick={() => openCreateDialog()}
              >
                <Plus size={13} />
                <span>新建卡片</span>
              </button>
            )}
          </div>
        ) : loadingCard && cardDetail?.card.id !== selectedCardId ? (
          <div className="kb-empty-state" role="status">
            加载卡片 [[{selectedCardId}]]…
          </div>
        ) : cardError ? (
          <div className="kb-banner kb-banner--error" role="alert">
            <span>加载卡片 [[{selectedCardId}]] 失败：{cardError}</span>
            <button
              type="button"
              className="kb-btn"
              onClick={() => {
                void selectCard(selectedCardId)
              }}
            >
              重试
            </button>
          </div>
        ) : cardDetail ? (
          <article className="kb-card-view" aria-label={`知识卡 ${cardDetail.card.id}`}>
            {(() => {
              const superseded = resolveSupersededBy(
                cardDetail.card.supersededBy,
                cardDetail.links.supersededBy,
              )
              if (!superseded) return null
              return (
                <div className="kb-superseded-banner" role="status">
                  <div className="kb-superseded-banner-info">
                    <AlertTriangle size={15} />
                    <span>
                      此卡片已被新卡 <strong>[[{superseded.id}]]</strong>
                      {superseded.title ? `（${superseded.title}）` : ''} 取代，阅读时请以新卡为准。
                    </span>
                  </div>
                  <button
                    type="button"
                    className="kb-btn kb-btn--primary"
                    onClick={() => void selectCard(superseded.id)}
                  >
                    <span>查看新卡 [[{superseded.id}]]</span>
                    <ArrowRight size={13} />
                  </button>
                </div>
              )
            })()}

            <header className="kb-card-header">
              <div className="kb-card-title-row">
                <span className="kb-id-pill kb-id-pill--lg">{cardDetail.card.id}</span>
                <h1 className="kb-card-title">{cardDetail.card.title}</h1>
              </div>

              <div className="kb-card-meta-row">
                <div className="kb-card-meta-left">
                  <span className="kb-card-date">创建于 {cardDetail.card.created}</span>
                  {cardDetail.card.aliases && cardDetail.card.aliases.length > 0 ? (
                    <span className="kb-card-aliases">
                      别名：{cardDetail.card.aliases.join(', ')}
                    </span>
                  ) : null}
                </div>
                <div className="kb-card-actions">
                  <button
                    type="button"
                    className="kb-btn"
                    onClick={() =>
                      void handleCopy(
                        '已复制引用',
                        `[[${cardDetail.card.id}]] ${cardDetail.card.title}`,
                      )
                    }
                  >
                    {copyStatus === '已复制引用' ? <Check size={13} /> : <Copy size={13} />}
                    <span>{copyStatus === '已复制引用' ? '已复制引用' : '复制引用'}</span>
                  </button>
                  <button
                    type="button"
                    className="kb-btn"
                    onClick={() =>
                      void handleCopy('已复制 Markdown', formatCardAsMarkdown(cardDetail))
                    }
                  >
                    {copyStatus === '已复制 Markdown' ? <Check size={13} /> : <Copy size={13} />}
                    <span>{copyStatus === '已复制 Markdown' ? '已复制 Markdown' : '复制 Markdown'}</span>
                  </button>
                </div>
              </div>

              <span className="kb-sr-only" role="status">
                {copyStatus ?? ''}
              </span>
              {copyError ? (
                <p className="kb-inline-error" role="alert">
                  复制失败：{copyError}
                </p>
              ) : null}

              {cardDetail.card.cues.length > 0 ? (
                <div className="kb-cues-row" role="group" aria-label="检索线索">
                  {cardDetail.card.cues.map((cue) => (
                    <button
                      key={cue}
                      type="button"
                      className="kb-cue-chip kb-cue-chip--clickable"
                      title={`按线索“${cue}”检索`}
                      aria-label={`按线索“${cue}”检索`}
                      onClick={() => void runSearch(cue, searchLimit)}
                    >
                      {cue}
                    </button>
                  ))}
                </div>
              ) : null}
            </header>

            <nav className="kb-neighborhood-nav" aria-label="隐含邻域导航">
              <div className="kb-neighbor-row">
                <span className="kb-neighbor-label">
                  <GitBranch size={13} />
                  <span>同类实例</span>
                </span>
                <div className="kb-neighbor-items">
                  <span className="kb-congener-tab is-current" aria-current="true">
                    <span className="kb-id-pill">{cardDetail.card.id}</span>
                    <span>{cardDetail.card.title}</span>
                  </span>
                  {cardDetail.congeners.map((item) => {
                    const sup = isSuperseded(item.supersededBy)
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={sup ? 'kb-congener-tab kb-congener-tab--superseded' : 'kb-congener-tab'}
                        aria-label={`打开同类卡片 ${item.id} ${item.title}${sup ? '（已被取代）' : ''}`}
                        onClick={() => void selectCard(item.id)}
                      >
                        <span className="kb-id-pill">{item.id}</span>
                        <span>{item.title}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="kb-neighbor-row">
                <span className="kb-neighbor-label">
                  <ArrowRight size={13} />
                  <span>一位相邻</span>
                </span>
                <div className="kb-neighbor-items">
                  {cardDetail.adjacents.length === 0 ? (
                    <span className="kb-neighbor-empty">暂无一位相邻卡片</span>
                  ) : (
                    cardDetail.adjacents.map((item) => {
                      const sup = isSuperseded(item.supersededBy)
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={sup ? 'kb-adjacent-btn kb-adjacent-btn--superseded' : 'kb-adjacent-btn'}
                          aria-label={`打开相邻卡片 ${item.id} ${item.title}${sup ? '（已被取代）' : ''}`}
                          onClick={() => void selectCard(item.id)}
                        >
                          <span className="kb-id-pill">{item.id}</span>
                          <span>{item.title}</span>
                        </button>
                      )
                    })
                  )}
                </div>
              </div>
            </nav>

            <section className="kb-card-content" aria-label={`卡片 ${cardDetail.card.id} 正文`}>
              <CardBody
                body={cardDetail.card.body}
                onNavigate={(id) => {
                  void selectCard(id)
                }}
              />
            </section>

            <section className="kb-metabolism-panel" aria-label="双向引文与代谢">
              <div className="kb-section-heading">
                <Link2 size={14} />
                <span>双向引文与新陈代谢</span>
              </div>

              <div className="kb-links-grid">
                <RefLinkList
                  title="前序依据 (refs)"
                  items={cardDetail.links.refs}
                  emptyText="无前序显式依据"
                  onSelect={(id) => void selectCard(id)}
                />
                <RefLinkList
                  title="后继推演 (citedBy)"
                  items={cardDetail.links.citedBy}
                  emptyText="暂无后继卡片引用本卡"
                  onSelect={(id) => void selectCard(id)}
                />
                {cardDetail.links.mentions.length > 0 ? (
                  <RefLinkList
                    title="正文提及 (mentions)"
                    items={cardDetail.links.mentions}
                    emptyText="无正文提及"
                    onSelect={(id) => void selectCard(id)}
                  />
                ) : null}
                {cardDetail.links.supersedes.length > 0 ? (
                  <RefLinkList
                    title="所取代旧卡 (supersedes)"
                    items={cardDetail.links.supersedes}
                    emptyText="未取代旧卡"
                    onSelect={(id) => void selectCard(id)}
                  />
                ) : null}
              </div>

              {cardDetail.issues.length > 0 ? (
                <div className="kb-card-issues">
                  <div className="kb-link-group-title">
                    <span>单卡校验提示</span>
                    <span className="kb-link-count">{cardDetail.issues.length}</span>
                  </div>
                  <ul className="kb-issue-list" aria-label="单卡校验提示">
                    {cardDetail.issues.map((issue, idx) => (
                      <li
                        key={`${issue.code}-${idx}`}
                        className={`kb-issue-item kb-issue-item--${issue.level === 'error' ? 'error' : 'warn'}`}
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
                </div>
              ) : null}

              {cardDetail.facets && Object.keys(cardDetail.facets).length > 0 ? (
                <div className="kb-card-facets">
                  <div className="kb-link-group-title">
                    <span>扩展侧面 (facets)</span>
                  </div>
                  <pre className="kb-facets-pre">{JSON.stringify(cardDetail.facets, null, 2)}</pre>
                </div>
              ) : null}
            </section>

            {host?.dispatchAgent ? (
              <section className="kb-agent-panel" aria-label="委派 Agent 延伸或迭代">
                <div className="kb-section-heading">
                  <Sparkles size={14} />
                  <span>委派 Agent 延伸 / 迭代（[[{cardDetail.card.id}]]）</span>
                </div>
                <form
                  className="kb-agent-form"
                  aria-label="委派 Agent"
                  onSubmit={(e) => void handleDispatchAgent(e)}
                >
                  <select
                    className="kb-select"
                    aria-label="目标 Agent"
                    value={agentTarget}
                    onChange={(e) => setAgentTarget(e.target.value === 'agy' ? 'agy' : 'pi')}
                  >
                    <option value="pi">Pi Agent</option>
                    <option value="agy">Agy Agent</option>
                  </select>
                  <input
                    type="text"
                    className="kb-input kb-agent-input"
                    aria-label="委派意图说明"
                    placeholder={`例如：针对 [[${cardDetail.card.id}]] 补充边界反例并立新卡…`}
                    value={agentIntent}
                    onChange={(e) => setAgentIntent(e.target.value)}
                  />
                  <button type="submit" className="kb-btn kb-btn--primary" disabled={dispatching}>
                    <Bot size={13} />
                    <span>{dispatching ? '委派中…' : '委派 Agent'}</span>
                  </button>
                </form>

                {dispatchError ? (
                  <p className="kb-inline-error" role="alert">
                    委派失败：{dispatchError}
                  </p>
                ) : null}

                {dispatchResult ? (
                  <div className="kb-banner kb-banner--ok" role="status">
                    <span>
                      已委派至 {dispatchResult.target}
                      {dispatchResult.sessionId ? `（会话 ${dispatchResult.sessionId}）` : ''}
                      {dispatchResult.answer ? `：${dispatchResult.answer}` : ''}
                    </span>
                  </div>
                ) : null}
              </section>
            ) : null}
          </article>
        ) : null}
      </div>
      <CreateCardDialog />
    </section>
  )
}
