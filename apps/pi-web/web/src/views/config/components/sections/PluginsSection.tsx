import { useCallback, useEffect, useState } from 'react'
import { api } from '../../api/client'
import type { BuiltinExtensionEntry, BuiltinExtensionsListing, PackageEntryView } from '../../api/types'
import { useAppStore } from '../../../../pi-store'
import { SectionDetailHead, SectionFooterNote, SectionListHead, SectionListItem, SectionSplit, useSectionData } from '../layout'
import { EmptyState, ErrorBanner, Loading, confirmDialog } from '../ui'

const ACTION_LABEL = { enable: '启用', disable: '禁用', remove: '移除' } as const

export function PluginsSection({ home }: { home: string }) {
  const [builtin, setBuiltin] = useState<BuiltinExtensionsListing | null>(null)
  const [selected, setSelected] = useState<number | null>(null)
  const [selectedBuiltin, setSelectedBuiltin] = useState<string | null>(null)
  const runWrite = useAppStore((s) => s.runWrite)

  const fetchPlugins = useCallback(async () => {
    const data = await api.getPlugins(home)
    setSelected((cur) => (cur !== null && cur < data.packages.length ? cur : (data.packages[0]?.index ?? null)))
    return data
  }, [home])
  const { data: listing, error, reload } = useSectionData(fetchPlugins)

  const reloadBuiltin = useCallback(async () => {
    try {
      const data = await api.getBuiltinExtensions(home)
      setBuiltin(data)
      setSelectedBuiltin((cur) => (cur && data.extensions.some((e) => e.id === cur) ? cur : (data.extensions[0]?.id ?? null)))
    } catch {
      setBuiltin({ extensions: [], heartbeatDetected: false })
    }
  }, [home])

  useEffect(() => {
    void reloadBuiltin()
  }, [reloadBuiltin])

  if (error) return <ErrorBanner message={error} />
  if (!listing) return <Loading />

  const selectedEntry = listing.packages.find((p) => p.index === selected) ?? null
  const selectedBuiltinEntry = builtin?.extensions.find((e) => e.id === selectedBuiltin) ?? null

  const mutate = (entry: PackageEntryView, action: 'enable' | 'disable' | 'remove') =>
    runWrite(`${ACTION_LABEL[action]} ${entry.source}`, async () => {
      await api.mutatePluginEntry(home, action, entry.index, listing.revision)
      await reload()
    })

  const runBuiltin = (entry: BuiltinExtensionEntry, install: boolean) =>
    runWrite(install ? `安装 ${entry.fileName}` : `卸载 ${entry.fileName}（重启 pi 后生效）`, async () => {
      await (install ? api.installBuiltinExtension(home, entry.id) : api.uninstallBuiltinExtension(home, entry.id))
      await reloadBuiltin()
    })

  return (
    <SectionSplit
      list={
        <>
          <SectionListHead title="插件" />
          {listing.packages.map((entry) => (
            <SectionListItem
              key={entry.index}
              active={entry.index === selected}
              mark={entry.disabled ? 'off' : 'ok'}
              title={entry.source || '（无 source）'}
              sub={`${entry.kind === 'plain' ? 'string 形式（启用）' : 'object 形式'}${entry.autoload ? ' · autoload' : ''}`}
              badges={entry.hasFilters ? <span className="badge warn">filters</span> : undefined}
              onClick={() => setSelected(entry.index)}
            />
          ))}
          {listing.packages.length === 0 ? <p className="mono-dim">settings.json 没有 packages 条目；用 pi CLI 安装后这里会出现。</p> : null}
          {builtin && builtin.extensions.length > 0 ? (
            <>
              <div className="builtin-head">
                <span>内置扩展</span>
                {builtin.heartbeatDetected ? <span className="builtin-head-state is-on">心跳已启用</span> : null}
              </div>
              {builtin.extensions.map((entry) => (
                <SectionListItem
                  key={entry.id}
                  active={entry.id === selectedBuiltin}
                  mark={entry.installed ? 'ok' : entry.sourceAvailable ? 'warn' : 'off'}
                  title={entry.fileName}
                  sub={entry.installed ? '已安装' : entry.sourceAvailable ? '未安装 · 可一键安装' : '源文件缺失'}
                  onClick={() => setSelectedBuiltin(entry.id)}
                />
              ))}
            </>
          ) : null}
        </>
      }
      footer={<SectionFooterNote note="npm 包用 pi CLI 安装与升级，这里只切换启用状态与移除条目；内置扩展由本服务自带，一键安装进 home。" />}
      detail={
        selectedBuiltinEntry ? (
          <div className="detail-sheet is-plain" key={selectedBuiltinEntry.id}>
            <SectionDetailHead
              title={selectedBuiltinEntry.fileName}
              meta={selectedBuiltinEntry.installedPath ? `已安装 · ${selectedBuiltinEntry.installedPath}` : '未安装'}
            />
            <p className="mono-dim">{selectedBuiltinEntry.description}</p>
            {!selectedBuiltinEntry.sourceAvailable ? (
              <p className="section-warn">部署目录里找不到源文件，无法安装；请检查本服务的部署完整性。</p>
            ) : null}
            {selectedBuiltinEntry.installed ? (
              <p className="mono-dim">已装好的扩展由 pi 在会话启动时加载；刚安装的要在新会话或 /reload 后生效。</p>
            ) : null}
            <div className="field-row">
              <button
                type="button"
                className={selectedBuiltinEntry.installed ? 'btn' : 'btn btn-primary'}
                disabled={!selectedBuiltinEntry.installed && !selectedBuiltinEntry.sourceAvailable}
                onClick={() => void runBuiltin(selectedBuiltinEntry, true)}
              >
                {selectedBuiltinEntry.installed ? '重新安装（覆盖）' : '一键安装'}
              </button>
              {selectedBuiltinEntry.installed ? (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() =>
                    void confirmDialog({
                      title: `卸载 ${selectedBuiltinEntry.fileName}？`,
                      body: '会话视图的运行态功能会随之关闭。',
                      confirmLabel: '卸载',
                      danger: true,
                    }).then((ok) => ok && runBuiltin(selectedBuiltinEntry, false))
                  }
                >
                  卸载
                </button>
              ) : null}
            </div>
          </div>
        ) : selectedEntry ? (
          <div className="detail-sheet is-plain" key={selectedEntry.index}>
            <SectionDetailHead
              title={selectedEntry.source}
              meta={`条目 #${selectedEntry.index} · ${selectedEntry.installedDir ? `npm/${selectedEntry.installedDir}` : '未检测到安装目录'}`}
            />
            {selectedEntry.hasFilters ? (
              <p className="section-warn">该条目带资源过滤列表（extensions/skills/prompts/themes 非空）。禁用会永久丢失过滤信息，服务端会拒绝；请直接编辑 settings.json。</p>
            ) : null}
            <div className="field-row">
              <button
                type="button"
                className={selectedEntry.disabled ? 'btn btn-primary' : 'btn'}
                onClick={() => void mutate(selectedEntry, selectedEntry.disabled ? 'enable' : 'disable')}
              >
                {selectedEntry.disabled ? '启用' : '禁用'}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() =>
                  void confirmDialog({
                    title: `从 settings.json 移除 ${selectedEntry.source}？`,
                    body: '只移除清单条目，npm/ 目录里的文件不会删除。',
                    confirmLabel: '移除',
                    danger: true,
                  }).then((ok) => ok && mutate(selectedEntry, 'remove'))
                }
              >
                移除条目
              </button>
            </div>
          </div>
        ) : (
          <EmptyState title="没有选中的插件" hint="在左侧选择一个条目，或安装一个内置扩展。" />
        )
      }
    />
  )
}
