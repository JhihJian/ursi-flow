import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../../api/client'
import type { DiscoveryResult, GeneralListing, ModelCatalog, ProbeResult, ProviderView } from '../../api/types'
import { describeError, useAppStore } from '../../../../pi-store'
import { SectionDetailHead, SectionFooterNote, SectionListHead, SectionListItem, SectionSplit } from '../layout'
import { EmptyState, ErrorBanner, Field, Loading, confirmDialog } from '../ui'
import { appendModelToEntry, diffDiscovered, filterModels, modelIdOf, modelsOf, removeModelFromEntry, type DraftModel } from './models-discover-helpers'
import { ScopedModelsPanel } from './ScopedModelsPanel'

const DEFAULT_PANE = '__default__'
const ENABLED_PANE = '__enabled__'
const THINKING_LEVELS = ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

export function ModelsSection({ home }: { home: string }) {
  const [data, setData] = useState<{ listing: ModelsListing; general: GeneralListing; catalog: ModelCatalog } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(DEFAULT_PANE)
  const [creating, setCreating] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const { runWrite, setFooter } = useAppStore()

  const reload = useCallback(async () => {
    try {
      const [listing, catalog, general] = await Promise.all([api.getModels(home), api.getModelCatalog(home), api.getGeneral(home)])
      setData({ listing, general, catalog })
      setError(null)
      setCreating(false)
      setSelected((cur) => (cur && (cur === DEFAULT_PANE || cur === ENABLED_PANE || listing.providers.some((p) => p.name === cur)) ? cur : DEFAULT_PANE))
      return catalog
    } catch (err) {
      setError(describeError(err))
      return undefined
    }
  }, [home])

  const refreshCatalog = useCallback(async () => {
    setRefreshing(true)
    setFooter('busy', '采集模型目录…')
    try {
      const catalog = await api.refreshModelCatalog(home)
      setData((cur) => (cur ? { ...cur, catalog } : cur))
      setError(null)
      setFooter('ok', `模型目录已更新：${catalog.candidates.length} 个候选`)
    } catch (err) {
      setFooter('error', `采集模型目录失败：${describeError(err)}`)
    } finally {
      setRefreshing(false)
    }
  }, [home, setFooter])

  useEffect(() => {
    void reload().then((catalog) => { if (catalog && catalog.catalogFetchedAt === null) void refreshCatalog() })
  }, [reload, refreshCatalog])

  if (error) return <ErrorBanner message={error} />
  if (!data) return <Loading />

  const { listing, general, catalog } = data
  const selectedProvider = listing.providers.find((p) => p.name === selected) ?? null
  const catalogNote = `settings 启用 ${catalog.enabledModels.length} 条 · 自建 ${catalog.modelsJsonProviders.length} 个 · 运行目录 ${catalog.store.reduce((s, i) => s + i.modelCount, 0)} 个模型`

  const saveOne = (name: string, entry: Record<string, unknown> | null, label: string) =>
    runWrite(label, async () => { await api.putModelProviders(home, { [name]: entry }, listing.revision); await reload() })

  const saveOverride = (p: string, m: string, ov: Record<string, unknown> | null, label: string) =>
    runWrite(label, async () => { await api.putModelOverride(home, p, m, ov, catalog.modelsRevision); await reload() })

  const saveEnabled = (next: string[] | null, label: string) =>
    runWrite(label, async () => { if ((await api.putGeneralKey(home, 'enabledModels', next, general.revision)).changed) await reload() })

  return (
    <SectionSplit
      list={
        <>
          <SectionListHead title="模型配置" actions={<button type="button" className="btn small" onClick={() => setCreating(true)}>新增</button>} />
          <SectionListItem
            active={selected === DEFAULT_PANE && !creating}
            title="默认模型"
            sub={catalog.configured.provider && catalog.configured.modelId ? `${catalog.configured.provider}/${catalog.configured.modelId}` : '（未设置，pi 自动选）'}
            onClick={() => { setCreating(false); setSelected(DEFAULT_PANE) }}
          />
          <SectionListItem
            active={selected === ENABLED_PANE && !creating}
            title="启用模型"
            sub={`enabledModels · ${catalog.enabledModels.length} 条`}
            onClick={() => { setCreating(false); setSelected(ENABLED_PANE) }}
          />
          {listing.providers.map((provider) => (
            <SectionListItem
              key={provider.name}
              active={provider.name === selected && !creating}
              mark={provider.hasApiKey ? 'ok' : 'off'}
              title={provider.name}
              sub={provider.baseUrl || '（无 baseUrl）'}
              badges={<span className="badge">{provider.modelCount}</span>}
              onClick={() => { setCreating(false); setSelected(provider.name) }}
            />
          ))}
          {listing.providers.length === 0 ? <p className="mono-dim">models.json 没有自建 provider。本机的 provider 可能由扩展注册，扩展不写入 models.json。</p> : null}
        </>
      }
      footer={<SectionFooterNote note={listing.hadComments ? '文件含注释，保存写回纯 JSON 会丢注释（备份 .bak-manager）' : catalogNote} />}
      detail={
        creating ? (
          <ProviderEditor
            key="__new__"
            home={home}
            provider={{ name: '', baseUrl: '', apiKeyMasked: null, hasApiKey: false, modelCount: 0, entry: { baseUrl: '', models: [] } }}
            isNew
            onSave={(name, entry) => saveOne(name, entry, `新增 provider ${name}`)}
            onCancel={() => setCreating(false)}
          />
        ) : selected === DEFAULT_PANE ? (
          <DefaultModelPane home={home} general={general} catalog={catalog} onChanged={async () => { await reload() }} />
        ) : selected === ENABLED_PANE ? (
          <div className="detail-sheet is-plain">
            <SectionDetailHead title="启用模型（enabledModels）" meta="对齐 pi 的 /scoped-models：逐条开关、可排序、可加模式" />
            <ScopedModelsPanel catalog={catalog} onRefresh={refreshCatalog} refreshing={refreshing} onSaveOverride={saveOverride} onSave={saveEnabled} />
          </div>
        ) : selectedProvider ? (
          <ProviderEditor
            key={selectedProvider.name}
            home={home}
            provider={selectedProvider}
            isNew={false}
            onSave={(name, entry) => saveOne(name, entry, `保存 provider ${name}`)}
            onDelete={() => saveOne(selectedProvider.name, null, `删除 provider ${selectedProvider.name}`)}
          />
        ) : (
          <EmptyState title="没有选中的配置项" hint="在左侧选择默认模型、启用模型或一个 provider。" />
        )
      }
    />
  )
}

type ModelsListing = Awaited<ReturnType<typeof api.getModels>>

function DefaultModelPane({ home, general, catalog, onChanged }: { home: string; general: GeneralListing; catalog: ModelCatalog; onChanged: () => Promise<void> }) {
  const runWrite = useAppStore((s) => s.runWrite)
  const provider = typeof general.managed.defaultProvider === 'string' ? general.managed.defaultProvider : ''
  const modelId = typeof general.managed.defaultModel === 'string' ? general.managed.defaultModel : ''
  const effectiveDefault = provider && modelId ? `${provider}/${modelId}` : (catalog.candidates.find((c) => c.enabled && !c.pattern)?.ref ?? '')
  const thinking = typeof general.managed.defaultThinkingLevel === 'string' ? general.managed.defaultThinkingLevel : ''

  const commitModel = (raw: string) => {
    if (raw === effectiveDefault) return
    const [p, ...rest] = raw.split('/')
    void runWrite('保存默认模型', async () => {
      if ((await api.putGeneralModel(home, raw ? (p ?? '') : '', raw ? rest.join('/') : '', general.revision)).changed) await onChanged()
    })
  }

  return (
    <div className="detail-sheet is-plain">
      <SectionDetailHead title="默认模型" meta="settings.json 受管 key；留空时 pi 自动选第一个可解析的启用模型" />
      <div className="settings-form-narrow">
        <div className="stack">
          <Field
            label="默认模型"
            hint={provider && modelId ? 'defaultProvider + defaultModel 两个 key，留空表示交给 pi 自动选。' : `未显式设置，pi 自动选：${effectiveDefault || '（没有可解析的启用模型）'}`}
          >
            <div className="field-row">
              <input
                className="input"
                key={`${provider}/${modelId}`}
                defaultValue={effectiveDefault}
                placeholder="provider/modelId"
                list="model-catalog-refs"
                onKeyDown={(e) => e.key === 'Enter' && commitModel((e.target as HTMLInputElement).value.trim())}
                onBlur={(e) => commitModel(e.target.value.trim())}
              />
              <datalist id="model-catalog-refs">
                {catalog.refs.map((ref) => <option key={ref} value={ref} />)}
              </datalist>
            </div>
          </Field>
          <Field label="默认思考级别" hint="对应 defaultThinkingLevel；不同模型支持的级别不同，pi 会就近取值。">
            <select
              className="select"
              value={thinking}
              onChange={(e) =>
                void runWrite('保存思考级别', async () => {
                  if ((await api.putGeneralKey(home, 'defaultThinkingLevel', e.target.value || null, general.revision)).changed) await onChanged()
                })
              }
            >
              {THINKING_LEVELS.map((l) => <option key={l || 'unset'} value={l}>{l === '' ? '（未设置）' : l}</option>)}
            </select>
          </Field>
        </div>
        <p className="mono-dim">新会话的启动模型取启用清单第一条；模型不在选择器里出现时，先到「启用模型」里加一条，自建模型在左侧 provider 里配置。</p>
      </div>
    </div>
  )
}

const modelCaps = (m: DraftModel) =>
  [m.reasoning === true && '思考', Array.isArray(m.input) && m.input.includes('image') && '图片'].filter(Boolean).join(' / ') || '—'

function ProviderEditor({
  home, provider, isNew, onSave, onDelete, onCancel,
}: {
  home: string
  provider: ProviderView
  isNew: boolean
  onSave: (name: string, entry: Record<string, unknown>) => Promise<boolean>
  onDelete?: () => Promise<boolean>
  onCancel?: () => void
}) {
  const [name, setName] = useState(provider.name)
  const [text, setText] = useState(() => JSON.stringify(provider.entry, null, 2))
  const [jsonError, setJsonError] = useState<string | null>(null)
  const [testModelId, setTestModelId] = useState('')
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ProbeResult | null>(null)
  const [discovering, setDiscovering] = useState(false)
  const [discovered, setDiscovered] = useState<DiscoveryResult | null>(null)
  const [discoverQuery, setDiscoverQuery] = useState('')
  const nameValid = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)

  const models = useMemo<DraftModel[]>(() => {
    try {
      const p = JSON.parse(text) as unknown
      return p && typeof p === 'object' && !Array.isArray(p) ? modelsOf(p as Record<string, unknown>) : []
    } catch { return [] }
  }, [text])
  const diff = useMemo(() => (discovered ? diffDiscovered(discovered.models as unknown as DraftModel[], models) : null), [discovered, models])
  const shownDiscovered = useMemo(() => (discovered ? filterModels(discovered.models as unknown as DraftModel[], discoverQuery) : []), [discovered, discoverQuery])

  function parseDraft(): Record<string, unknown> | null {
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) { setJsonError('provider 条目必须是 JSON 对象'); return null }
      setJsonError(null)
      return parsed as Record<string, unknown>
    } catch (err) { setJsonError(err instanceof Error ? err.message : 'JSON 解析失败'); return null }
  }

  async function runTest() {
    const entry = parseDraft()
    if (!entry || !nameValid) return
    const id = testModelId.trim() || models[0]?.id
    const model = models.find((i) => modelIdOf(i) === id) ?? { id }
    if (typeof model.id !== 'string' || !model.id) return setTestResult({ ok: false, error: '先填一个模型 id' })
    setTesting(true)
    setTestResult(null)
    try { setTestResult(await api.testModel(home, name, entry, model as Record<string, unknown>)) }
    catch (err) { setTestResult({ ok: false, error: describeError(err) }) }
    finally { setTesting(false) }
  }

  async function runDiscover() {
    const entry = parseDraft()
    if (!entry || !nameValid) return
    setDiscovering(true)
    setDiscovered(null)
    try { setDiscovered(await api.discoverModels(home, name, entry)) }
    catch (err) { setDiscovered({ models: [], endpoint: describeError(err) }) }
    finally { setDiscovering(false) }
  }

  const mutateDraft = (fn: (entry: Record<string, unknown>) => Record<string, unknown>) => {
    const entry = parseDraft()
    if (entry) setText(JSON.stringify(fn(entry), null, 2))
  }

  return (
    <div className="detail-sheet is-plain">
      <SectionDetailHead title={isNew ? '新增 provider' : provider.name} meta="apiKey 显示为掩码时，原样保存即保留原值；改成新值则写新值。" />
      <div className="detail-form">
        <div className="detail-grid">
          <Field label="provider 名">
            <input className="input" value={name} readOnly={!isNew} onChange={(e) => setName(e.target.value)} placeholder="如 my-provider" />
          </Field>
        </div>
        <Field label="条目 JSON" hint="pi 的 provider 条目：baseUrl / api / apiKey / headers / models / modelOverrides。">
          <textarea className="textarea code" value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} />
          {jsonError ? <span className="field-hint">{jsonError}</span> : null}
        </Field>

        <div className="detail-block">
          <div className="section-head-inline"><span className="field-label">模型</span><span className="mono-dim">{models.length} 个 · 对齐 pi --list-models 的列</span></div>
          {models.length === 0 ? <p className="mono-dim">该 provider 还没有模型。</p> : (
            <DraftModelTable
              models={models}
              renderAction={(_m, index) => (
                <button
                  type="button"
                  className="btn small btn-danger"
                  title={`从草稿移除 ${modelIdOf(models[index]) || '该模型'}`}
                  onClick={() => void confirmDialog({ title: `从草稿移除模型 ${modelIdOf(models[index]) || '（缺 id）'}？`, confirmLabel: '移除', danger: true }).then((ok) => ok && mutateDraft((e) => removeModelFromEntry(e, index)))}
                >
                  删除
                </button>
              )}
            />
          )}
        </div>

        <div className="detail-grid">
          <Field label="测试连接" hint="用当前草稿与该 home 的 auth.json 发一次真实请求（16 token，20s 超时）。">
            <div className="field-row">
              <input className="input" value={testModelId} list="provider-model-ids" placeholder={models[0]?.id ? String(models[0].id) : 'model id'} onChange={(e) => setTestModelId(e.target.value)} />
              <datalist id="provider-model-ids">{models.map((m) => <option key={modelIdOf(m)} value={modelIdOf(m)} />)}</datalist>
              <button type="button" className="btn small" disabled={testing} onClick={() => void runTest()}>{testing ? '测试中…' : '测试'}</button>
            </div>
            {testResult ? (
              <span className={`field-hint${testResult.ok ? '' : ' error-text'}`}>
                {testResult.ok
                  ? `连接成功：${testResult.latencyMs ?? 0}ms${testResult.status ? ` · HTTP ${testResult.status}` : ''}${testResult.responseText ? ` · ${testResult.responseText}` : ''}`
                  : `测试失败：${testResult.error ?? '未知错误'}`}
              </span>
            ) : null}
          </Field>
        </div>

        <div className="detail-block">
          <div className="section-head-inline">
            <span className="field-label">发现模型</span>
            <button type="button" className="btn small" disabled={discovering} onClick={() => void runDiscover()}>{discovering ? '请求中…' : '从上游拉取'}</button>
          </div>
          <p className="field-hint">请求上游 /models（只读，不改文件）；在下方列表逐个添加，保存才落盘。</p>
          {discovered ? (
            discovered.models.length > 0 ? (
              <>
                <div className="field-row">
                  <input className="input" value={discoverQuery} placeholder="按 id 或名称过滤" onChange={(e) => setDiscoverQuery(e.target.value)} />
                  {diff && diff.missing.length > 0 ? (
                    <button type="button" className="btn small" onClick={() => mutateDraft((e) => diff.missing.reduce((acc, m) => appendModelToEntry(acc, m), e))}>
                      添加全部缺失（{diff.missing.length}）
                    </button>
                  ) : null}
                </div>
                <div className="discover-scroll">
                  <DraftModelTable
                    models={shownDiscovered}
                    renderAction={(model) => {
                      const id = modelIdOf(model)
                      const exists = !id || (diff?.existingIds.has(id) ?? false)
                      return exists ? <span className="badge">已存在</span> : <button type="button" className="btn small" onClick={() => mutateDraft((e) => appendModelToEntry(e, model))}>添加</button>
                    }}
                  />
                </div>
                <span className="field-hint mono-dim">{discovered.endpoint} · 拉取到 {discovered.models.length} 个模型</span>
              </>
            ) : <p className="field-hint error-text">{discovered.endpoint || '（没有模型）'}</p>
          ) : null}
        </div>

        <div className="field-row">
          <button type="button" className="btn btn-primary" disabled={!nameValid} onClick={() => { const entry = parseDraft(); if (entry && nameValid) void onSave(name, entry) }}>保存</button>
          {onDelete ? (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void confirmDialog({ title: `删除 provider ${provider.name}？`, confirmLabel: '删除', danger: true }).then((ok) => ok && onDelete())}
            >
              删除
            </button>
          ) : null}
          {onCancel ? <button type="button" className="btn" onClick={onCancel}>取消</button> : null}
        </div>
      </div>
    </div>
  )
}

function DraftModelTable({ models, renderAction }: { models: DraftModel[]; renderAction: (m: DraftModel, index: number) => React.ReactNode }) {
  return (
    <table className="item-table model-table">
      <thead>
        <tr><th>Model</th><th className="col-size">Context</th><th className="col-size">Max out</th><th className="col-size">能力</th><th className="col-state" /></tr>
      </thead>
      <tbody>
        {models.map((m, idx) => (
          <tr key={`${modelIdOf(m)}-${idx}`} title={typeof m.baseUrl === 'string' ? m.baseUrl : undefined}>
            <td><div className="cell-title">{modelIdOf(m) || '（缺 id）'}</div><div className="cell-sub">{typeof m.name === 'string' ? m.name : '—'}</div></td>
            <td className="col-size">{typeof m.contextWindow === 'number' ? m.contextWindow.toLocaleString('en-US') : '—'}</td>
            <td className="col-size">{typeof m.maxTokens === 'number' ? m.maxTokens.toLocaleString('en-US') : '—'}</td>
            <td className="col-size">{modelCaps(m)}</td>
            <td className="col-state">{renderAction(m, idx)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
