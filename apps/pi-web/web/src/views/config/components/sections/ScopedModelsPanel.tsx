import { useMemo, useState } from 'react'
import type { CatalogCandidate, ModelCatalog } from '../../api/types'

type TokenField = 'contextWindow' | 'maxTokens'

const FIELD_LABEL: Record<TokenField, string> = { contextWindow: '上下文窗口', maxTokens: '输出上限' }
const SOURCE_LABEL: Record<string, string> = {
  'settings.enabledModels': '已启用', 'settings.default': '默认',
  'models.json': 'models.json', 'models-store.json': '缓存目录', runtime: '模型目录',
}

interface ProviderGroup {
  provider: string; candidates: CatalogCandidate[]; enabledCount: number; firstIndex: number | null
}

export function ScopedModelsPanel({
  catalog, onSave, onRefresh, refreshing, onSaveOverride,
}: {
  catalog: ModelCatalog
  onSave: (next: string[] | null, label: string) => Promise<boolean>
  onRefresh: () => Promise<void>
  refreshing: boolean
  onSaveOverride: (provider: string, modelId: string, override: Record<string, unknown> | null, label: string) => Promise<boolean>
}) {
  const [query, setQuery] = useState('')
  const [providerFilter, setProviderFilter] = useState('')
  const [draft, setDraft] = useState('')
  const [expandedOverride, setExpandedOverride] = useState<Set<string> | null>(null)
  const [editing, setEditing] = useState<{ ref: string; field: TokenField } | null>(null)

  const allScope = catalog.scope === 'all'
  const allRefs = useMemo(() => catalog.candidates.map((c) => c.ref), [catalog.candidates])
  const enabled = allScope ? allRefs : catalog.enabledModels
  const enabledSet = new Set(enabled)
  const firstEnabled = allScope ? null : (enabled[0] ?? null)

  const groups = useMemo<ProviderGroup[]>(() => {
    const byProvider = new Map<string, CatalogCandidate[]>()
    for (const c of catalog.candidates) {
      const key = c.provider || '（无 provider，裸模型 id）'
      const list = byProvider.get(key)
      if (list) list.push(c)
      else byProvider.set(key, [c])
    }
    return [...byProvider.entries()]
      .map(([provider, candidates]) => {
        const idxs = candidates.map((c) => c.enabledIndex).filter((i): i is number => i !== null)
        return { provider, candidates, enabledCount: candidates.filter((c) => c.enabled).length, firstIndex: idxs.length ? Math.min(...idxs) : null }
      })
      .sort((a, b) =>
        a.firstIndex !== null && b.firstIndex !== null ? a.firstIndex - b.firstIndex
          : a.firstIndex !== null ? -1 : b.firstIndex !== null ? 1 : a.provider.localeCompare(b.provider),
      )
  }, [catalog.candidates])

  const providerNames = useMemo(() => groups.map((g) => g.provider), [groups])
  const defaultOpen = groups.find((g) => g.enabledCount > 0)?.provider ?? ''
  const expanded = expandedOverride ?? (defaultOpen ? new Set([defaultOpen]) : new Set<string>())
  const allOpen = providerNames.length > 0 && providerNames.every((n) => expanded.has(n))

  const needle = query.trim().toLowerCase()
  const filtering = needle.length > 0 || providerFilter.length > 0
  const visibleGroups = groups
    .filter((g) => !providerFilter || g.provider === providerFilter)
    .map((g) => ({
      ...g,
      candidates: needle ? g.candidates.filter((c) => c.ref.toLowerCase().includes(needle) || c.provider.toLowerCase().includes(needle)) : g.candidates,
    }))
    .filter((g) => g.candidates.length > 0)

  const toggle = (c: CatalogCandidate) =>
    onSave(c.enabled ? enabled.filter((r) => r !== c.ref) : [...enabled, c.ref], `${c.enabled ? '停用' : '启用'} ${c.ref}`)

  const toggleProvider = (g: ProviderGroup) => {
    const refs = g.candidates.map((c) => c.ref)
    if (g.candidates.every((c) => c.enabled)) {
      const removing = new Set(refs)
      return onSave(enabled.filter((r) => !removing.has(r)), `停用 ${g.provider} 的全部模型`)
    }
    return onSave([...enabled, ...refs.filter((r) => !enabledSet.has(r))], `启用 ${g.provider} 的全部模型`)
  }

  const move = (ref: string, delta: number) => {
    if (allScope) return
    const idx = enabled.indexOf(ref)
    const target = idx + delta
    if (idx < 0 || target < 0 || target >= enabled.length) return
    const next = [...enabled]
    ;[next[idx], next[target]] = [next[target], next[idx]]
    return onSave(next, `调整 ${ref} 的顺序`)
  }

  async function addDraft() {
    const ref = draft.trim()
    if (!ref) return
    if (enabledSet.has(ref)) return setDraft('')
    if (await onSave([...enabled, ref], `添加 ${ref}`)) setDraft('')
  }

  async function commitTokenField(item: CatalogCandidate, field: TokenField, raw: string) {
    setEditing(null)
    const trimmed = raw.trim()
    const next: Record<string, unknown> = { ...(item.override ?? {}) }
    if (trimmed === '') delete next[field]
    else {
      const val = Number(trimmed)
      if (!Number.isFinite(val) || val <= 0 || val === item[field]) return
      next[field] = Math.round(val)
    }
    await onSaveOverride(item.provider, item.modelId, Object.keys(next).length ? next : null, `${trimmed ? '设置' : '清除'} ${item.ref} 的${FIELD_LABEL[field]}`)
  }

  const setGroupOpen = (provider: string, open: boolean) =>
    setExpandedOverride((prev) => { const n = new Set(prev ?? expanded); open ? n.add(provider) : n.delete(provider); return n })

  return (
    <div className="scoped-panel">
      <div className="scoped-toolbar">
        <input className="filter-input" value={query} placeholder="按模型名过滤" onChange={(e) => setQuery(e.target.value)} />
        <select className="select scoped-provider-select" value={providerFilter} onChange={(e) => setProviderFilter(e.target.value)}>
          <option value="">全部 provider</option>
          {providerNames.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
        <div className="scoped-toolbar-actions">
          <button type="button" className="btn small" onClick={() => setExpandedOverride(allOpen ? new Set() : new Set(providerNames))}>{allOpen ? '收起全部' : '展开全部'}</button>
          <button type="button" className="btn small" onClick={() => void onRefresh()} disabled={refreshing} title="加载该 pi home 的扩展后重新采集模型目录，读取 context / 输出上限 / 能力">
            {refreshing ? '采集目录…' : '刷新模型目录'}
          </button>
          <button
            type="button"
            className="btn small"
            onClick={() => void onSave(allScope ? [] : null, allScope ? '全部停用（写入空清单）' : '全部启用（删除 enabledModels）')}
          >
            {allScope ? '全部停用' : '全部启用'}
          </button>
        </div>
      </div>

      <div className="scoped-meta">
        <span className="mono-dim">
          {allScope ? `全部可用（enabledModels 未设置）：${catalog.candidates.length} 个模型都可选`
            : catalog.scope === 'none' ? `全部停用（enabledModels 是空数组）：${catalog.candidates.length} 个候选都关闭`
            : `已启用 ${enabled.length} / 候选 ${catalog.candidates.length}`}
          {` · ${groups.length} 个 provider`}{firstEnabled ? ` · 启动首选 ${firstEnabled}` : ''}
          {' · '}{catalog.catalogFetchedAt ? `模型目录采集于 ${formatAgo(catalog.catalogFetchedAt)}（${catalog.catalogProviders} 个 provider 有可用凭据）` : '模型目录尚未采集，context 与输出上限未知，点「刷新模型目录」'}
        </span>
      </div>

      {visibleGroups.map((group) => {
        const open = filtering || expanded.has(group.provider)
        const allEnabled = group.enabledCount === group.candidates.length
        const partial = group.enabledCount > 0 && !allEnabled
        const enabledIds = group.candidates.filter((c) => c.enabled).map((c) => c.modelId)
        const headHint = enabledIds.length ? `${group.provider}：已启用 ${enabledIds.length}/${group.candidates.length}\n${enabledIds.join('\n')}` : `${group.provider}：未启用任何模型，共 ${group.candidates.length} 个候选`
        return (
          <div className="provider-group" key={group.provider}>
            <div className="provider-head">
              <button type="button" className="provider-toggle" aria-expanded={open} title={headHint} onClick={() => setGroupOpen(group.provider, !open)}>
                <span className="provider-caret">{open ? '▾' : '▸'}</span>
                <span className="provider-name">{group.provider}</span>
              </button>
              <span className={`mono-dim provider-count${partial ? ' partial' : ''}`}>{group.enabledCount}/{group.candidates.length}</span>
              {group.firstIndex === 0 ? <span className="provider-badge">启动首选</span> : null}
              <span className="spacer" />
              <button
                type="button"
                className="switch"
                aria-pressed={allEnabled}
                aria-label={`${allEnabled ? '停用' : '启用'} ${group.provider} 的全部模型`}
                title={`${allEnabled ? '停用' : '启用'} ${group.provider} 的全部模型（对齐 pi 的 toggleProvider）`}
                onClick={() => void toggleProvider(group)}
              >
                <span className="switch-track" aria-hidden />
              </button>
            </div>
            {open ? (
              <div className="provider-table-wrap">
                <table className="item-table provider-table">
                  <thead>
                    <tr>
                      <th className="col-state">State</th><th className="col-order">#</th><th>Model</th>
                      <th className="col-num" title="点击单元格可覆盖，写入 models.json 的 modelOverrides">Context</th>
                      <th className="col-num" title="点击单元格可覆盖，写入 models.json 的 modelOverrides">Max out</th>
                      <th className="col-caps">能力</th><th className="col-actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {group.candidates.map((item) => (
                      <tr key={item.ref} className={item.enabled ? 'is-selected' : undefined}>
                        <td className="col-state">
                          <button type="button" className="switch" aria-pressed={item.enabled} aria-label={`${item.enabled ? '停用' : '启用'} ${item.ref}`} onClick={() => void toggle(item)}>
                            <span className="switch-track" aria-hidden />
                          </button>
                        </td>
                        <td className="col-order">{item.enabledIndex === null ? '—' : item.enabledIndex + 1}</td>
                        <td>
                          <div className="cell-title">{item.modelId}</div>
                          <div className="cell-sub">
                            {item.displayName ? `${item.displayName} · ` : ''}
                            {item.sources.map((s) => SOURCE_LABEL[s] ?? s).join(' · ')}
                            {item.pattern ? ' · 模式' : ''}{item.ref === firstEnabled ? ' · 启动首选' : ''}
                            {item.enabled && !item.resolvable ? ' · 目录里没有，由扩展或网关提供' : ''}
                            {item.overriddenFields.length > 0 ? ` · 已覆盖 ${item.overriddenFields.join('/')}` : ''}
                          </div>
                        </td>
                        {(['contextWindow', 'maxTokens'] as const).map((field) => (
                          <td className="col-num" key={field}>
                            <TokenCell
                              item={item}
                              field={field}
                              editing={editing?.ref === item.ref && editing.field === field}
                              onEdit={() => setEditing({ ref: item.ref, field })}
                              onCommit={(raw) => void commitTokenField(item, field, raw)}
                              onCancel={() => setEditing(null)}
                            />
                          </td>
                        ))}
                        <td className="col-caps">{formatCaps(item)}</td>
                        <td className="col-actions">
                          {item.enabled && item.enabledIndex !== null ? (
                            <span className="row-actions">
                              <button type="button" className="btn small" aria-label="上移" disabled={item.enabledIndex === 0} onClick={() => void move(item.ref, -1)}>↑</button>
                              <button type="button" className="btn small" aria-label="下移" disabled={item.enabledIndex === enabled.length - 1} onClick={() => void move(item.ref, 1)}>↓</button>
                            </span>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        )
      })}

      {visibleGroups.length === 0 ? <p className="mono-dim">没有匹配的模型。</p> : null}

      <div className="field-row">
        <input className="input" value={draft} placeholder="添加 provider/modelId，或用模式如 sub2api-local/*" onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void addDraft()} />
        <button type="button" className="btn small" onClick={() => void addDraft()} disabled={!draft.trim()}>添加并启用</button>
      </div>
      <p className="mono-dim">
        顺序即 Ctrl+P 循环顺序，第一条是新会话的启动模型。provider 右侧开关是整组启停。「全部启用」删掉 enabledModels，「全部停用」写入空数组。Context 与 Max out 可点击单元格覆盖并写入 modelOverrides，清空即删除覆盖。
      </p>
    </div>
  )
}

function formatTokens(count: number): string {
  if (count >= 1_000_000) { const m = count / 1_000_000; return m % 1 === 0 ? `${m}M` : `${m.toFixed(1)}M` }
  if (count >= 1_000) { const k = count / 1_000; return k % 1 === 0 ? `${k}K` : `${k.toFixed(1)}K` }
  return String(count)
}

function formatCaps(item: CatalogCandidate): string {
  if (item.reasoning === null && item.images === null) return '—'
  const parts: string[] = []
  if (item.reasoning) parts.push('思考')
  if (item.images) parts.push('图片')
  return parts.length > 0 ? parts.join(' · ') : '纯文本'
}

function formatAgo(at: number): string {
  const mins = Math.floor((Date.now() - at) / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hrs = Math.floor(mins / 60)
  return hrs < 24 ? `${hrs} 小时前` : `${Math.floor(hrs / 24)} 天前`
}

function TokenCell({ item, field, editing, onEdit, onCommit, onCancel }: {
  item: CatalogCandidate; field: TokenField; editing: boolean; onEdit: () => void; onCommit: (raw: string) => void; onCancel: () => void
}) {
  const value = item[field]
  const overridden = field in (item.override ?? {})
  if (editing) {
    return (
      <input
        className="cell-input"
        autoFocus
        type="number"
        min={1}
        defaultValue={value ?? ''}
        placeholder="token 数"
        aria-label={`${item.ref} 的${FIELD_LABEL[field]}`}
        onBlur={(e) => onCommit(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') onCancel() }}
      />
    )
  }
  return (
    <button
      type="button"
      className={`cell-token${overridden ? ' overridden' : ''}`}
      title={`${item.ref} 的${FIELD_LABEL[field]}：${value ?? '未知'}。点击覆盖（写入 models.json 的 modelOverrides）`}
      onClick={onEdit}
    >
      {value ? formatTokens(value) : '—'}
    </button>
  )
}
