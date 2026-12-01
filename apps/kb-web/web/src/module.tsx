import { useEffect, useMemo, useRef, useState } from 'react'
import { copyText } from '@ursi/clipboard'
import { DirCompleter } from '@ursi/directory-picker'
import { build } from '@ursi/location'
import { Dialog, SidebarGroup, SidebarRow } from '@ursi/sidebar'
import type { EntityProvider } from '@ursi/entity'
import type { ModuleSidebarProps, WorkspaceAction, WorkspaceModule } from '@ursi/workspace-shell'
import { SidebarFrame, useWorkspace } from '@ursi/workspace-shell'
import { version } from '../package.json'
import {
  countCardWords,
  countInlineWords,
  parseCommaList,
  parseDraftSelectionId,
  SAMPLE_SVG_TEMPLATE,
  toDraftSelectionId,
} from './card-utils'
import { KbCardContentRenderer } from './markdown-view'
import {
  createKbController,
  KB_ENTRY_KIND,
  KbProvider,
  useKbStore,
  type KbController,
} from './store'
import type {
  KbCardDetail,
  KbCardSummary,
  KbCommands,
  KbDraftPayload,
  KbDraftPlacementInput,
  KbDraftRecord,
  KbDraftStructurePatch,
  KbDraftStructurePortInput,
  KbForestNode,
  KbModuleHost,
} from './types'

export { KB_ENTRY_KIND }
export type {
  KbCardDetail,
  KbCardKind,
  KbCardSummary,
  KbCommands,
  KbDraftAction,
  KbDraftPayload,
  KbDraftRecord,
  KbForestNode,
  KbLintIssue,
  KbModuleHost,
  KbOverviewResponse,
  KbSearchSnippet,
} from './types'

export interface KbModuleOptions {
  apiBaseUrl?: string
  storageKey?: string
  host?: KbModuleHost
}

interface ComposerLaunchState {
  mode: 'closed' | 'open'
  initialPayload: KbDraftPayload | null
}

// ---------------------------------------------------------------------------
// 递归渲染结构森林节点（无子类型区分：同构展示分叉端口及下属结构卡/知识卡）
// ---------------------------------------------------------------------------

function KbForestTreeItem({
  node,
  selectedId,
  closedNodes,
  onToggleNode,
  onSelectCard,
}: {
  node: KbForestNode
  selectedId: string | null
  closedNodes: Record<string, boolean>
  onToggleNode: (key: string) => void
  onSelectCard: (id: string, label: string) => void
}) {
  const groupKey = `struct:${node.id}`
  const isOpen = !closedNodes[groupKey]

  return (
    <SidebarGroup
      open={isOpen}
      onToggle={() => onToggleNode(groupKey)}
      onClick={() => onSelectCard(node.id, `${node.id} · ${node.title}`)}
      active={selectedId === node.id}
      label={
        <span className="kb-tree-label">
          <span className="kb-id-pill is-structure kb-mono">{node.id}</span>
          <span>{node.title}</span>
        </span>
      }
      title={`${node.id} · ${node.title} · ${node.totalUnitCount} 组`}
      trailing={<span className="kb-group-count kb-mono">{node.totalUnitCount}组</span>}
    >
      {node.ports.map((port) => {
        const portKey = `port:${node.id}:${port.name}`
        const portOpen = !closedNodes[portKey]
        return (
          <SidebarGroup
            key={portKey}
            open={portOpen}
            onToggle={() => onToggleNode(portKey)}
            label={<span className="kb-port-tree-label">{port.name}</span>}
            title={`分叉：${port.name} · ${port.unitCount} 组`}
            trailing={<span className="kb-group-count kb-mono">{port.unitCount}</span>}
          >
            {port.entries.length === 0 ? (
              <div className="kb-tree-empty">（空端口）</div>
            ) : (
              port.entries.map((entry) => {
                if (entry.kind === 'structure' && entry.childNode) {
                  return (
                    <KbForestTreeItem
                      key={entry.id}
                      node={entry.childNode}
                      selectedId={selectedId}
                      closedNodes={closedNodes}
                      onToggleNode={onToggleNode}
                      onSelectCard={onSelectCard}
                    />
                  )
                }
                return (
                  <SidebarRow
                    key={entry.id}
                    data-card-id={entry.id}
                    active={selectedId === entry.id}
                    label={
                      <span className="kb-tree-label">
                        <span
                          className={`kb-id-pill kb-mono ${
                            entry.kind === 'structure' ? 'is-structure' : ''
                          }`}
                        >
                          {entry.kind === 'structure' ? entry.id : `#${entry.id}`}
                        </span>
                        <span>{entry.title}</span>
                      </span>
                    }
                    meta={entry.reason}
                    title={`${entry.id} · ${entry.title}\n${entry.reason}`}
                    trailing={
                      entry.twinIds.length > 0 ? (
                        <span className="kb-twin-badge kb-mono">+{entry.twinIds.length}续</span>
                      ) : undefined
                    }
                    onClick={() => onSelectCard(entry.id, `${entry.id} · ${entry.title}`)}
                  />
                )
              })
            )}
          </SidebarGroup>
        )
      })}
    </SidebarGroup>
  )
}

// ---------------------------------------------------------------------------
// 侧边栏
// ---------------------------------------------------------------------------

function KbSidebar({
  collapsed,
  collapse,
  expand,
  dock,
  onLaunchComposer,
  onOpenConfig,
}: ModuleSidebarProps & {
  onLaunchComposer: (payload: KbDraftPayload) => void
  onOpenConfig: () => void
}) {
  const { selection } = useWorkspace()
  const {
    overview,
    loading,
    searchQuery,
    searching,
    searchResults,
    sidebarMode,
    cardFilterKind,
    cardSort,
    controller,
  } = useKbStore()

  const [closedNodes, setClosedNodes] = useState<Record<string, boolean>>({})

  const selectedId = selection?.kind === KB_ENTRY_KIND ? selection.id : null
  const stats = overview?.stats

  const toggleNode = (key: string) => {
    setClosedNodes((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const handleQuickNewKnowledge = () => {
    const activeCard = controller.getState().activeCardDetail
    let defaultStructId = 'S0'
    let defaultPortName = '待归拢前沿卡片'
    if (activeCard?.kind === 'structure' && activeCard.ports.length > 0) {
      defaultStructId = activeCard.id
      defaultPortName = activeCard.ports[0]!.name
    } else if (activeCard?.kind === 'knowledge' && activeCard.placements.length > 0) {
      defaultStructId = activeCard.placements[0]!.structureId
      defaultPortName = activeCard.placements[0]!.portName
    } else if (overview?.forest.roots[0]?.ports[0]) {
      defaultStructId = overview.forest.roots[0].id
      defaultPortName = overview.forest.roots[0].ports[0].name
    }

    onLaunchComposer({
      action: 'create_knowledge',
      title: '',
      cues: [],
      refs: [],
      content: '',
      placements: [
        {
          structureId: defaultStructId,
          portName: defaultPortName,
          reason: '',
        },
      ],
    })
  }

  const handleQuickNewStructure = () => {
    onLaunchComposer({
      action: 'evolve_structure',
      note: '新建结构卡',
      structures: [
        {
          id: 'NEW',
          tempRef: '$NEW_1',
          title: '',
          cues: [],
          content: '',
          ports: [
            { name: '', entries: [] },
            { name: '', entries: [] },
          ],
        },
      ],
    })
  }

  const filteredCards = useMemo(() => {
    const all = overview?.cards ?? []
    let list = all
    if (cardFilterKind !== 'all') {
      list = list.filter((c) => c.kind === cardFilterKind)
    }
    if (cardSort === 'cited') {
      list = [...list].sort((a, b) => b.citedBy.length - a.citedBy.length)
    }
    return list
  }, [overview?.cards, cardFilterKind, cardSort])

  const body = (
    <div className="kb-module kb-sidebar">
      <div className="kb-sidebar-inner">
        <div className="kb-sidebar-toolbar">
          <input
            type="search"
            className="kb-sidebar-search"
            data-testid="kb-search-input"
            aria-label="检索卡片"
            placeholder="检索标题 / 钩子词 / 正文…"
            value={searchQuery}
            onChange={(e) => void controller.runSearch(e.target.value)}
          />
          <button
            type="button"
            className="kb-icon-btn"
            data-testid="kb-new-knowledge-btn"
            title="新建知识卡草稿（延迟赋号）"
            aria-label="新建知识卡"
            onClick={handleQuickNewKnowledge}
          >
            +卡
          </button>
          <button
            type="button"
            className="kb-icon-btn"
            data-testid="kb-new-structure-btn"
            title="新建或演化结构卡"
            aria-label="结构演化"
            onClick={handleQuickNewStructure}
          >
            +树
          </button>
          <button
            type="button"
            className="kb-icon-btn"
            data-testid="kb-config-btn"
            title="切换卡片盒根目录"
            aria-label="目录设置"
            onClick={onOpenConfig}
          >
            ⚙
          </button>
          <button
            type="button"
            className="kb-icon-btn"
            title="刷新基线与待入盒草稿"
            aria-label="刷新"
            onClick={() => void controller.refreshOverview()}
          >
            ↻
          </button>
        </div>

        {/* 待入盒草稿队列 */}
        {(overview?.drafts.length ?? 0) > 0 ? (
          <div className="kb-draft-queue" data-testid="kb-draft-queue">
            <div className="kb-section-cap">
              <span>待入盒草稿</span>
              <span className="kb-mono">{overview!.drafts.length}</span>
            </div>
            {overview!.drafts.map((draft) => {
              const selKey = toDraftSelectionId(draft.draftId)
              const ok = draft.lintIssues.length === 0
              return (
                <SidebarRow
                  key={draft.draftId}
                  data-testid={`kb-draft-row-${draft.draftId}`}
                  active={selectedId === selKey}
                  label={draft.summaryTitle}
                  meta={ok ? '点击审阅入盒' : `${draft.lintIssues[0]?.message ?? ''}`}
                  trailing={
                    <span className={`kb-lint-pill kb-mono ${ok ? 'is-ok' : 'is-err'}`}>
                      {ok ? '✓可入盒' : `!${draft.lintIssues.length}项`}
                    </span>
                  }
                  onClick={() => controller.selectTarget(selKey, draft.summaryTitle)}
                />
              )
            })}
          </div>
        ) : null}

        {/* 实时检索结果层 */}
        {searchQuery.trim() ? (
          <div className="kb-sidebar-scroll" data-testid="kb-search-results">
            <div className="kb-section-cap">
              <span>检索结果</span>
              <span className="kb-mono">
                {searching ? '检索中…' : `${searchResults?.length ?? 0} 条`}
              </span>
            </div>
            {(searchResults ?? []).length === 0 && !searching ? (
              <div className="kb-empty-hint">未命中已入盒卡片</div>
            ) : (
              (searchResults ?? []).map((hit) => {
                const pl = hit.placements[0]
                return (
                  <SidebarRow
                    key={hit.id}
                    data-testid={`kb-search-hit-${hit.id}`}
                    active={selectedId === hit.id}
                    label={
                      <span className="kb-tree-label">
                        <span
                          className={`kb-id-pill kb-mono ${
                            hit.kind === 'structure' ? 'is-structure' : ''
                          }`}
                        >
                          {hit.kind === 'structure' ? hit.id : `#${hit.id}`}
                        </span>
                        <span>{hit.title}</span>
                      </span>
                    }
                    meta={
                      pl
                        ? `${pl.portName}：${pl.reason}`
                        : hit.cues.join(' · ') || hit.filename
                    }

                    onClick={() => controller.selectTarget(hit.id, `${hit.id} · ${hit.title}`)}
                  />
                )
              })
            )}
          </div>
        ) : (
          <>
            <div className="kb-mode-bar">
              <div className="kb-seg-switch" role="tablist" aria-label="侧栏浏览模式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={sidebarMode === 'forest'}
                  className={sidebarMode === 'forest' ? 'is-active' : ''}
                  onClick={() => controller.setSidebarMode('forest')}
                >
                  结构森林
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={sidebarMode === 'cards'}
                  className={sidebarMode === 'cards' ? 'is-active' : ''}
                  onClick={() => controller.setSidebarMode('cards')}
                >
                  卡片清单
                </button>
              </div>

              {sidebarMode === 'cards' ? (
                <div className="kb-subfilter-row">
                  <div className="kb-seg-switch is-compact">
                    <button
                      type="button"
                      className={cardFilterKind === 'all' ? 'is-active' : ''}
                      onClick={() => controller.setCardFilterKind('all')}
                    >
                      全部
                    </button>
                    <button
                      type="button"
                      className={cardFilterKind === 'knowledge' ? 'is-active' : ''}
                      onClick={() => controller.setCardFilterKind('knowledge')}
                    >
                      知识卡
                    </button>
                    <button
                      type="button"
                      className={cardFilterKind === 'structure' ? 'is-active' : ''}
                      onClick={() => controller.setCardFilterKind('structure')}
                    >
                      结构卡
                    </button>
                  </div>
                  <button
                    type="button"
                    className="kb-mini-btn kb-mono"
                    title="切换排序方式"
                    onClick={() =>
                      controller.setCardSort(cardSort === 'id' ? 'cited' : 'id')
                    }
                  >
                    {cardSort === 'id' ? '按编号' : '按被引'}
                  </button>
                </div>
              ) : null}
            </div>

            <div className="kb-sidebar-scroll" data-testid="kb-sidebar-tree">
              {loading && !overview ? (
                <div className="kb-empty-hint">正在加载卡片盒基线…</div>
              ) : sidebarMode === 'forest' ? (
                <>
                  {(overview?.forest.roots ?? []).map((root) => (
                    <KbForestTreeItem
                      key={root.id}
                      node={root}
                      selectedId={selectedId}
                      closedNodes={closedNodes}
                      onToggleNode={toggleNode}
                      onSelectCard={(id, label) => controller.selectTarget(id, label)}
                    />
                  ))}
                  {overview?.forest.nursery ? (
                    <KbForestTreeItem
                      node={overview.forest.nursery}
                      selectedId={selectedId}
                      closedNodes={closedNodes}
                      onToggleNode={toggleNode}
                      onSelectCard={(id, label) => controller.selectTarget(id, label)}
                    />
                  ) : null}
                  {!overview?.forest.roots.length && !overview?.forest.nursery ? (
                    <div className="kb-empty-hint">
                      空卡片盒：点击上方「+卡」起草第一张知识卡片，入盒时将自动初始化 S0 苗圃基线。
                    </div>
                  ) : null}
                </>
              ) : (
                filteredCards.map((c: KbCardSummary) => (
                  <SidebarRow
                    key={c.id}
                    data-card-id={c.id}
                    active={selectedId === c.id}
                    label={
                      <span className="kb-tree-label">
                        <span
                          className={`kb-id-pill kb-mono ${
                            c.kind === 'structure' ? 'is-structure' : ''
                          }`}
                        >
                          {c.kind === 'structure' ? c.id : `#${c.id}`}
                        </span>
                        <span>{c.title}</span>
                      </span>
                    }
                    meta={`${c.filename} · ${c.wordCount}字${c.svgCount ? ' · SVG' : ''}`}
                    trailing={
                      c.citedBy.length > 0 ? (
                        <span className="kb-twin-badge kb-mono">被引{c.citedBy.length}</span>
                      ) : c.twinIds.length > 0 ? (
                        <span className="kb-twin-badge kb-mono">+{c.twinIds.length}续</span>
                      ) : undefined
                    }
                    onClick={() => controller.selectTarget(c.id, `${c.id} · ${c.title}`)}
                  />
                ))
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )

  if (dock === 'right') {
    return collapsed ? null : body
  }

  return (
    <SidebarFrame
      title="知识库"
      collapsed={collapsed}
      collapse={collapse}
      expand={expand}
      items={[
        { label: '知识', value: String(stats?.knowledgeMainCount ?? 0) },
        { label: '结构', value: String(stats?.structureCount ?? 0) },
        { label: '待入盒', value: String(stats?.draftCount ?? 0) },
      ]}
    >
      {body}
    </SidebarFrame>
  )
}

// ---------------------------------------------------------------------------
// 单轨草稿起草与门禁审阅台（支持 新知识卡 / 孪生续卡 / 修订卡片 / 结构演化）
// ---------------------------------------------------------------------------

function KbDraftWorkbench({
  existingDraft,
  initialPayload,
  onCancelNew,
  host,
}: {
  existingDraft: KbDraftRecord | null
  initialPayload: KbDraftPayload | null
  onCancelNew?: () => void
  host: KbModuleHost
}) {
  const { overview, busyAction, agentTarget, controller } = useKbStore()
  const basePayload: KbDraftPayload = useMemo(
    () =>
      existingDraft?.payload ??
      initialPayload ?? {
        action: 'create_knowledge',
        title: '',
        cues: [],
        refs: [],
        content: '',
        placements: [{ structureId: 'S0', portName: '待归拢前沿卡片', reason: '' }],
      },
    [existingDraft, initialPayload],
  )

  const [action, setAction] = useState(basePayload.action)
  const [targetId, setTargetId] = useState(basePayload.targetId ?? '')
  const [mainId, setMainId] = useState(basePayload.mainId ?? '')
  const [title, setTitle] = useState(basePayload.title ?? '')
  const [cuesInput, setCuesInput] = useState((basePayload.cues ?? []).join(', '))
  const [refsInput, setRefsInput] = useState((basePayload.refs ?? []).join(', '))
  const [content, setContent] = useState(basePayload.content ?? '')
  const [placements, setPlacements] = useState<KbDraftPlacementInput[]>(
    basePayload.placements && basePayload.placements.length > 0
      ? basePayload.placements
      : [{ structureId: 'S0', portName: '待归拢前沿卡片', reason: '' }],
  )
  const [ports, setPorts] = useState<KbDraftStructurePortInput[]>(
    basePayload.ports ?? [
      { name: '', entries: [] },
      { name: '', entries: [] },
    ],
  )
  const [structures, setStructures] = useState<KbDraftStructurePatch[]>(
    basePayload.structures ?? [],
  )
  const [note, setNote] = useState(basePayload.note ?? '')
  const [dirty, setDirty] = useState(!existingDraft)

  // 切换不同草稿或新发起草稿时同步表单状态
  const syncKey = existingDraft ? `${existingDraft.draftId}:${existingDraft.updatedAt}` : JSON.stringify(initialPayload)
  useEffect(() => {
    setAction(basePayload.action)
    setTargetId(basePayload.targetId ?? '')
    setMainId(basePayload.mainId ?? '')
    setTitle(basePayload.title ?? '')
    setCuesInput((basePayload.cues ?? []).join(', '))
    setRefsInput((basePayload.refs ?? []).join(', '))
    setContent(basePayload.content ?? '')
    setPlacements(
      basePayload.placements && basePayload.placements.length > 0
        ? basePayload.placements
        : [{ structureId: 'S0', portName: '待归拢前沿卡片', reason: '' }],
    )
    setPorts(
      basePayload.ports ?? [
        { name: '', entries: [] },
        { name: '', entries: [] },
      ],
    )
    setStructures(basePayload.structures ?? [])
    setNote(basePayload.note ?? '')
    setDirty(!existingDraft)
  }, [syncKey])

  const allStructureCards = useMemo(() => {
    const list = (overview?.cards ?? []).filter((c) => c.kind === 'structure')
    if (!list.some((c) => c.id === 'S0')) {
      return [
        {
          id: 'S0',
          title: '未分化前沿苗圃',
          ports: ['待归拢前沿卡片'],
        },
      ]
    }
    const portLookup = new Map<string, string[]>()
    const collectPorts = (node: KbForestNode) => {
      portLookup.set(
        node.id,
        node.ports.map((p) => p.name),
      )
      for (const p of node.ports) {
        for (const e of p.entries) {
          if (e.childNode) collectPorts(e.childNode)
        }
      }
    }
    for (const r of overview?.forest.roots ?? []) collectPorts(r)
    if (overview?.forest.nursery) collectPorts(overview.forest.nursery)

    return list.map((sc) => ({
      id: sc.id,
      title: sc.title,
      ports: portLookup.get(sc.id) ?? (sc.isNursery ? ['待归拢前沿卡片'] : []),
    }))
  }, [overview])

  // refs 快捷胶囊候选：用草稿自身文本做轻量词元重叠打分，只推最相关的 8 张，免扫全库
  const refCandidates = useMemo(() => {
    const all = (overview?.cards ?? []).filter((c) => !c.isNursery && c.id !== targetId)
    const ownText = `${title}\n${cuesInput}\n${content}`.toLowerCase()
    const ownTokens = new Set(
      (ownText.match(/[a-z0-9]+|[^\s\x00-\x1f]/g) ?? []).filter(
        (t) => /[a-z0-9]/.test(t) || /[\u3400-\u9fff\uf900-\ufaff]/.test(t),
      ),
    )
    const scoreOf = (c: { title: string; cues: string[] }) => {
      if (ownTokens.size === 0) return 0
      const hay = `${c.title} ${c.cues.join(' ')}`.toLowerCase()
      let score = 0
      for (const t of ownTokens) {
        if (hay.includes(t)) score += 1
      }
      return score
    }
    const scored = all.map((c) => ({ c, score: scoreOf(c) }))
    const hit = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score)
    if (hit.length > 0) return hit.slice(0, 8).map((s) => s.c)
    return [...all]
      .sort((a, b) => (a.created < b.created ? 1 : -1))
      .slice(0, 8)
  }, [overview, title, cuesInput, content, targetId])

  const titleWords = countInlineWords(title)
  const contentStats = countCardWords(content)
  const isUpdatingStructure =
    action === 'update_card' && targetId.startsWith('S')
  const isNurseryTarget = isUpdatingStructure && targetId === 'S0'

  const buildPayloadFromForm = (): KbDraftPayload => {
    if (action === 'evolve_structure') {
      return {
        action: 'evolve_structure',
        note: note.trim() || undefined,
        structures,
      }
    }
    if (action === 'create_twin') {
      return {
        action: 'create_twin',
        mainId: mainId.trim(),
        title: title.trim(),
        cues: parseCommaList(cuesInput),
        refs: parseCommaList(refsInput),
        content,
      }
    }
    if (action === 'update_card') {
      if (isUpdatingStructure) {
        return {
          action: 'update_card',
          targetId: targetId.trim(),
          title: title.trim(),
          cues: parseCommaList(cuesInput),
          content,
          ports,
        }
      }
      return {
        action: 'update_card',
        targetId: targetId.trim(),
        title: title.trim(),
        cues: parseCommaList(cuesInput),
        refs: parseCommaList(refsInput),
        content,
        placements: /^\d+$/.test(targetId.trim()) ? placements : undefined,
      }
    }
    return {
      action: 'create_knowledge',
      title: title.trim(),
      cues: parseCommaList(cuesInput),
      refs: parseCommaList(refsInput),
      content,
      placements,
    }
  }

  const handleSaveDraft = async () => {
    const payload = buildPayloadFromForm()
    if (existingDraft) {
      const updated = await controller.updateDraft(existingDraft.draftId, payload)
      if (updated) setDirty(false)
    } else {
      const created = await controller.createDraft(payload)
      if (created) {
        setDirty(false)
        onCancelNew?.()
      }
    }
  }

  const handleApprove = async () => {
    if (!existingDraft) return
    await controller.approveDraft(existingDraft.draftId)
  }

  const toggleRefChip = (refId: string) => {
    const cur = parseCommaList(refsInput)
    const next = cur.includes(refId) ? cur.filter((x) => x !== refId) : [...cur, refId]
    setRefsInput(next.join(', '))
    setDirty(true)
  }

  const canApprove =
    Boolean(existingDraft) &&
    !dirty &&
    (existingDraft?.lintIssues.length ?? 1) === 0 &&
    !busyAction

  return (
    <div className="kb-workbench" data-testid="kb-draft-workbench">
      <div className="kb-workbench-head">
        <div>
          <div className="kb-eyebrow kb-mono">
            {existingDraft ? `待入盒草稿 · ${existingDraft.draftId}` : '起草新提案（未入盒）'}
          </div>
          <h2 className="kb-serif-title">
            {existingDraft ? existingDraft.summaryTitle : '卡片起草与结构门禁工作台'}
          </h2>
        </div>

        <div className="kb-head-actions">
          {!existingDraft && onCancelNew ? (
            <button type="button" className="kb-ghost-btn" onClick={onCancelNew}>
              取消
            </button>
          ) : null}
          {existingDraft ? (
            <button
              type="button"
              className="kb-ghost-btn"
              data-testid="kb-discard-draft-btn"
              disabled={Boolean(busyAction)}
              onClick={() => void controller.discardDraft(existingDraft.draftId)}
            >
              丢弃草稿
            </button>
          ) : null}
          <button
            type="button"
            className="kb-secondary-btn"
            data-testid="kb-save-draft-btn"
            disabled={Boolean(busyAction)}
            onClick={() => void handleSaveDraft()}
          >
            {busyAction === 'save-draft'
              ? '校验保存中…'
              : existingDraft
                ? '保存并重跑门禁'
                : '提交进待入盒队列'}
          </button>
          {existingDraft ? (
            <button
              type="button"
              className="kb-primary-btn"
              data-testid="kb-approve-draft-btn"
              disabled={!canApprove}
              title={
                dirty
                  ? '请先点击「保存并重跑门禁」校验最新改动'
                  : existingDraft.lintIssues.length > 0
                    ? existingDraft.lintIssues[0]?.message
                    : '原子赋号并提交进 Git HEAD 基线'
              }
              onClick={() => void handleApprove()}
            >
              {busyAction === 'approve' ? '入盒提交中…' : 'Approve 确认入盒'}
            </button>
          ) : null}
        </div>
      </div>

      {/* 门禁校验横幅 */}
      {existingDraft ? (
        <div
          className={`kb-lint-box ${
            existingDraft.lintIssues.length === 0 && !dirty ? 'is-ok' : 'is-warn'
          }`}
          data-testid="kb-lint-status-box"
        >
          {dirty ? (
            <div className="kb-lint-summary">
              表单有未保存改动，请先保存以重跑门禁校验。
            </div>
          ) : existingDraft.lintIssues.length === 0 ? (
            <div className="kb-lint-summary">
              ✓ 门禁校验全部通过，可一键确认入盒。
            </div>
          ) : (
            <div>
              <div className="kb-lint-summary">
                ! 门禁拦截（共 {existingDraft.lintIssues.length} 项未通过，Approve 已锁定）：
              </div>
              <ul className="kb-lint-list">
                {existingDraft.lintIssues.map((iss, idx) => (
                  <li key={idx} data-testid="kb-lint-issue-item">
                    <span className="kb-mono">[{iss.code}]</span> {iss.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : null}

      {action === 'evolve_structure' ? (
        /* 多结构卡原子演化编辑器 */
        <div className="kb-evolve-editor">
          <label className="kb-field">
            <span className="kb-field-title">演化提案说明（可选）</span>
            <input
              type="text"
              className="kb-input"
              placeholder="例如：从 S0 苗圃收编提炼 S1，或将分叉抽枝分裂为子结构卡"
              value={note}
              onChange={(e) => {
                setNote(e.target.value)
                setDirty(true)
              }}
            />
          </label>

          {structures.map((st, sIdx) => {
            const stTitleWords = countInlineWords(st.title)
            const stContentStats = countCardWords(st.content)
            const isS0 = st.id === 'S0'
            return (
              <div key={sIdx} className="kb-struct-patch-card" data-testid={`kb-struct-patch-${sIdx}`}>
                <div className="kb-struct-patch-head">
                  <span className="kb-mono">
                    结构卡 #{sIdx + 1} ·{' '}
                    {!st.id || st.id === 'NEW'
                      ? `新建结构卡（占位符 ${st.tempRef || `$NEW_${sIdx + 1}`}）`
                      : `更新现有结构卡 ${st.id}`}
                  </span>
                  {structures.length > 1 ? (
                    <button
                      type="button"
                      className="kb-mini-btn"
                      onClick={() => {
                        setStructures((prev) => prev.filter((_, i) => i !== sIdx))
                        setDirty(true)
                      }}
                    >
                      移除此卡变更
                    </button>
                  ) : null}
                </div>

                <div className="kb-form-grid">
                  <label className="kb-field">
                    <span className="kb-field-title">目标结构卡编号</span>
                    <input
                      type="text"
                      className="kb-input kb-mono"
                      placeholder="NEW 或既有 S1、S2…"
                      value={st.id ?? 'NEW'}
                      onChange={(e) => {
                        const val = e.target.value
                        setStructures((prev) =>
                          prev.map((item, i) => (i === sIdx ? { ...item, id: val } : item)),
                        )
                        setDirty(true)
                      }}
                    />
                  </label>

                  <label className="kb-field">
                    <span className="kb-field-title">
                      共性概念标题
                      <span
                        className={`kb-counter kb-mono ${
                          stTitleWords > 9 || stTitleWords === 0 ? 'is-bad' : 'is-good'
                        }`}
                      >
                        {stTitleWords} / 9 字
                      </span>
                    </span>
                    <input
                      type="text"
                      className="kb-input"
                      data-testid={`kb-struct-title-${sIdx}`}
                      disabled={isS0}
                      placeholder="≤ 9 字共性句柄"
                      value={isS0 ? '未分化前沿苗圃' : st.title}
                      onChange={(e) => {
                        const val = e.target.value
                        setStructures((prev) =>
                          prev.map((item, i) => (i === sIdx ? { ...item, title: val } : item)),
                        )
                        setDirty(true)
                      }}
                    />
                  </label>
                </div>

                <label className="kb-field">
                  <span className="kb-field-title">
                    共性思考正文
                    {!isS0 ? (
                      <span
                        className={`kb-counter kb-mono ${
                          stContentStats.total < 150 ||
                          stContentStats.total > 350 ||
                          stContentStats.svgCount > 1
                            ? 'is-bad'
                            : 'is-good'
                        }`}
                      >
                        {stContentStats.total} / 350 字 · SVG {stContentStats.svgCount}/1
                      </span>
                    ) : (
                      <span className="kb-counter kb-mono">S0 苗圃豁免字数下限</span>
                    )}
                  </span>
                  <textarea
                    rows={5}
                    className="kb-textarea"
                    data-testid={`kb-struct-content-${sIdx}`}
                    placeholder="提炼所统摄卡片集合的共同本质与差异视角（150–350 字，可内嵌 1 张 SVG）…"
                    value={st.content}
                    onChange={(e) => {
                      const val = e.target.value
                      setStructures((prev) =>
                        prev.map((item, i) => (i === sIdx ? { ...item, content: val } : item)),
                      )
                      setDirty(true)
                    }}
                  />
                </label>

                <div className="kb-ports-editor">
                  <div className="kb-ports-editor-head">
                    <span className="kb-field-title">
                      差异分叉端口（{isS0 ? '苗圃端口' : '须 2~4 路，以二叉为主'} · 当前 {st.ports.length} 路）
                    </span>
                    {st.ports.length < 4 ? (
                      <button
                        type="button"
                        className="kb-mini-btn"
                        onClick={() => {
                          setStructures((prev) =>
                            prev.map((item, i) =>
                              i === sIdx
                                ? { ...item, ports: [...item.ports, { name: '', entries: [] }] }
                                : item,
                            ),
                          )
                          setDirty(true)
                        }}
                      >
                        + 新增分叉端口
                      </button>
                    ) : null}
                  </div>

                  {st.ports.map((port, pIdx) => (
                    <div key={pIdx} className="kb-port-edit-box">
                      <div className="kb-port-edit-top">
                        <input
                          type="text"
                          className="kb-input"
                          data-testid={`kb-struct-${sIdx}-port-${pIdx}-name`}
                          placeholder={`分叉 ${pIdx + 1} 名称`}
                          value={port.name}
                          onChange={(e) => {
                            const val = e.target.value
                            setStructures((prev) =>
                              prev.map((item, i) =>
                                i === sIdx
                                  ? {
                                      ...item,
                                      ports: item.ports.map((p, pi) =>
                                        pi === pIdx ? { ...p, name: val } : p,
                                      ),
                                    }
                                  : item,
                              ),
                            )
                            setDirty(true)
                          }}
                        />
                        <button
                          type="button"
                          className="kb-mini-btn"
                          data-testid={`kb-struct-${sIdx}-port-${pIdx}-add-entry`}
                          onClick={() => {
                            setStructures((prev) =>
                              prev.map((item, i) =>
                                i === sIdx
                                  ? {
                                      ...item,
                                      ports: item.ports.map((p, pi) =>
                                        pi === pIdx
                                          ? {
                                              ...p,
                                              entries: [...p.entries, { targetId: '', reason: '' }],
                                            }
                                          : p,
                                      ),
                                    }
                                  : item,
                              ),
                            )
                            setDirty(true)
                          }}
                        >
                          + 挂入卡片
                        </button>
                        {st.ports.length > (isS0 ? 1 : 2) ? (
                          <button
                            type="button"
                            className="kb-mini-btn"
                            onClick={() => {
                              setStructures((prev) =>
                                prev.map((item, i) =>
                                  i === sIdx
                                    ? {
                                        ...item,
                                        ports: item.ports.filter((_, pi) => pi !== pIdx),
                                      }
                                    : item,
                                ),
                              )
                              setDirty(true)
                            }}
                          >
                            删端口
                          </button>
                        ) : null}
                      </div>

                      {port.entries.map((entry, eIdx) => (
                        <div key={eIdx} className="kb-port-entry-row">
                          <input
                            type="text"
                            className="kb-input kb-mono is-id-input"
                            data-testid={`kb-struct-${sIdx}-port-${pIdx}-entry-${eIdx}-id`}
                            placeholder="编号(如 1 或 $NEW_2)"
                            value={entry.targetId}
                            onChange={(e) => {
                              const val = e.target.value
                              setStructures((prev) =>
                                prev.map((item, i) =>
                                  i === sIdx
                                    ? {
                                        ...item,
                                        ports: item.ports.map((p, pi) =>
                                          pi === pIdx
                                            ? {
                                                ...p,
                                                entries: p.entries.map((en, ei) =>
                                                  ei === eIdx ? { ...en, targetId: val } : en,
                                                ),
                                              }
                                            : p,
                                        ),
                                      }
                                    : item,
                                ),
                              )
                              setDirty(true)
                            }}
                          />
                          <input
                            type="text"
                            className="kb-input"
                            data-testid={`kb-struct-${sIdx}-port-${pIdx}-entry-${eIdx}-reason`}
                            placeholder="落位原因（必填）"
                            value={entry.reason}
                            onChange={(e) => {
                              const val = e.target.value
                              setStructures((prev) =>
                                prev.map((item, i) =>
                                  i === sIdx
                                    ? {
                                        ...item,
                                        ports: item.ports.map((p, pi) =>
                                          pi === pIdx
                                            ? {
                                                ...p,
                                                entries: p.entries.map((en, ei) =>
                                                  ei === eIdx ? { ...en, reason: val } : en,
                                                ),
                                              }
                                            : p,
                                        ),
                                      }
                                    : item,
                                ),
                              )
                              setDirty(true)
                            }}
                          />
                          <button
                            type="button"
                            className="kb-mini-btn"
                            onClick={() => {
                              setStructures((prev) =>
                                prev.map((item, i) =>
                                  i === sIdx
                                    ? {
                                        ...item,
                                        ports: item.ports.map((p, pi) =>
                                          pi === pIdx
                                            ? {
                                                ...p,
                                                entries: p.entries.filter((_, ei) => ei !== eIdx),
                                              }
                                            : p,
                                        ),
                                      }
                                    : item,
                                ),
                              )
                              setDirty(true)
                            }}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            )
          })}

          <button
            type="button"
            className="kb-secondary-btn"
            onClick={() => {
              const idx = structures.length + 1
              setStructures((prev) => [
                ...prev,
                {
                  id: 'NEW',
                  tempRef: `$NEW_${idx}`,
                  title: '',
                  cues: [],
                  content: '',
                  ports: [
                    { name: '', entries: [] },
                    { name: '', entries: [] },
                  ],
                },
              ])
              setDirty(true)
            }}
          >
            + 联动另一张结构卡（支持分裂、收编、换根）
          </button>
        </div>
      ) : (
        /* 单卡编辑器（新知识卡 / 孪生续卡 / 修订知识卡或单张结构卡） */
        <div className="kb-editor-split">
          <div className="kb-editor-form">
            {action === 'create_twin' ? (
              <div className="kb-info-banner">
                孪生续卡绑定主卡 <strong className="kb-mono">#{mainId}</strong>，共用其结构槽位，合并计为 1 个逻辑单元。
              </div>
            ) : null}

            <div className="kb-form-grid">
              <label className="kb-field">
                <span className="kb-field-title">
                  标题（上限 9 字）
                  <span
                    className={`kb-counter kb-mono ${
                      titleWords > 9 || titleWords === 0 ? 'is-bad' : 'is-good'
                    }`}
                    data-testid="kb-title-word-counter"
                  >
                    {titleWords} / 9 字
                  </span>
                </span>
                <input
                  type="text"
                  className="kb-input"
                  data-testid="kb-draft-title-input"
                  disabled={isNurseryTarget}
                  placeholder="如：虚拟地址映射反查"
                  value={title}
                  onChange={(e) => {
                    setTitle(e.target.value)
                    setDirty(true)
                  }}
                />
              </label>

              <label className="kb-field">
                <span className="kb-field-title">钩子词 cues（逗号分隔，可选）</span>
                <input
                  type="text"
                  className="kb-input kb-mono"
                  data-testid="kb-draft-cues-input"
                  placeholder="例如：FakeIP, 198.18.0.0/15, UDP443"
                  value={cuesInput}
                  onChange={(e) => {
                    setCuesInput(e.target.value)
                    setDirty(true)
                  }}
                />
              </label>
            </div>

            {/* 有效参考引文链 refs（知识卡专属） */}
            {!isUpdatingStructure ? (
              <div className="kb-field">
                <span className="kb-field-title">有效参考 refs（写作本卡时实际参考的卡片，可选）</span>
                <input
                  type="text"
                  className="kb-input kb-mono"
                  data-testid="kb-draft-refs-input"
                  placeholder="填卡片编号，逗号分隔（如：1, 2a, S1）；一手原生观察留空"
                  value={refsInput}
                  onChange={(e) => {
                    setRefsInput(e.target.value)
                    setDirty(true)
                  }}
                />
                {(overview?.cards.length ?? 0) > 0 ? (
                  <div className="kb-quick-chips">
                    {refCandidates
                      .map((c) => {
                        const selected = parseCommaList(refsInput).includes(c.id)
                        return (
                          <button
                            key={c.id}
                            type="button"
                            data-testid={`kb-ref-chip-${c.id}`}
                            className={`kb-chip kb-mono ${selected ? 'is-selected' : ''}`}
                            onClick={() => toggleRefChip(c.id)}
                          >
                            {c.kind === 'structure' ? c.id : `#${c.id}`} {c.title}
                          </button>
                        )
                      })}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* 结构分叉挂载区（新主知识卡 / 修订主知识卡） */}
            {(action === 'create_knowledge' ||
              (action === 'update_card' && /^\d+$/.test(targetId))) ? (
              <div className="kb-placements-editor">
                <div className="kb-ports-editor-head">
                  <span className="kb-field-title">
                    结构卡挂载（至少 1 处）
                  </span>
                  <button
                    type="button"
                    className="kb-mini-btn"
                    onClick={() => {
                      const def = allStructureCards[0]
                      setPlacements((prev) => [
                        ...prev,
                        {
                          structureId: def?.id ?? 'S0',
                          portName: def?.ports[0] ?? '待归拢前沿卡片',
                          reason: '',
                        },
                      ])
                      setDirty(true)
                    }}
                  >
                    + 增加跨结构挂载
                  </button>
                </div>

                {placements.map((pl, idx) => {
                  const matchedStruct = allStructureCards.find((s) => s.id === pl.structureId)
                  const availablePorts = matchedStruct?.ports ?? []
                  return (
                    <div key={idx} className="kb-placement-row">
                      <select
                        className="kb-select kb-mono"
                        data-testid={`kb-placement-${idx}-structure`}
                        aria-label="目标结构卡"
                        value={pl.structureId}
                        onChange={(e) => {
                          const nextStructId = e.target.value
                          const nextStruct = allStructureCards.find((s) => s.id === nextStructId)
                          setPlacements((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? {
                                    ...item,
                                    structureId: nextStructId,
                                    portName: nextStruct?.ports[0] ?? '',
                                  }
                                : item,
                            ),
                          )
                          setDirty(true)
                        }}
                      >
                        {allStructureCards.map((sc) => (
                          <option key={sc.id} value={sc.id}>
                            {sc.id} {sc.title.length > 6 ? `${sc.title.slice(0, 6)}…` : sc.title}
                          </option>
                        ))}
                      </select>

                      {availablePorts.length > 0 ? (
                        <select
                          className="kb-select"
                          data-testid={`kb-placement-${idx}-port`}
                          aria-label="目标分叉端口"
                          value={pl.portName}
                          onChange={(e) => {
                            const val = e.target.value
                            setPlacements((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, portName: val } : item,
                              ),
                            )
                            setDirty(true)
                          }}
                        >
                          {availablePorts.map((pName) => (
                            <option key={pName} value={pName}>
                              {pName}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type="text"
                          className="kb-input"
                          placeholder="分叉端口名"
                          value={pl.portName}
                          onChange={(e) => {
                            const val = e.target.value
                            setPlacements((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, portName: val } : item,
                              ),
                            )
                            setDirty(true)
                          }}
                        />
                      )}

                      <input
                        type="text"
                        className="kb-input"
                        data-testid={`kb-placement-${idx}-reason`}
                        placeholder="落位原因（必填）"
                        value={pl.reason}
                        onChange={(e) => {
                          const val = e.target.value
                          setPlacements((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, reason: val } : item)),
                          )
                          setDirty(true)
                        }}
                      />

                      {placements.length > 1 ? (
                        <button
                          type="button"
                          className="kb-mini-btn"
                          onClick={() => {
                            setPlacements((prev) => prev.filter((_, i) => i !== idx))
                            setDirty(true)
                          }}
                        >
                          ×
                        </button>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            ) : null}

            {/* 正文编辑器 + 单 SVG 插入工具 */}
            <div className="kb-field">
              <div className="kb-ports-editor-head">
                <span className="kb-field-title">
                  {isUpdatingStructure ? '共性思考正文' : '原子论述正文'}
                  {!isNurseryTarget ? (
                    <span
                      className={`kb-counter kb-mono ${
                        contentStats.total < 150 ||
                        contentStats.total > 350 ||
                        contentStats.svgCount > 1 ||
                        contentStats.hasUnclosedSvg
                          ? 'is-bad'
                          : 'is-good'
                      }`}
                      data-testid="kb-content-word-counter"
                    >
                      {contentStats.total} / 350 字 · SVG {contentStats.svgCount}/1
                    </span>
                  ) : null}
                </span>

                <div className="kb-inline-tools">
                  <button
                    type="button"
                    className="kb-mini-btn"
                    data-testid="kb-insert-svg-btn"
                    disabled={contentStats.svgCount >= 1}
                    title="插入 1 张 SVG 示意图（不计入字数）"
                    onClick={() => {
                      setContent((prev) =>
                        prev.trim() ? `${prev.trim()}\n\n${SAMPLE_SVG_TEMPLATE}` : SAMPLE_SVG_TEMPLATE,
                      )
                      setDirty(true)
                    }}
                  >
                    + 插入 SVG 图
                  </button>

                  {host.dispatchAgent || host.prompt ? (
                    <>
                      {host.dispatchAgent ? (
                        <select
                          className="kb-select is-compact kb-mono"
                          value={agentTarget}
                          onChange={(e) =>
                            controller.setAgentTarget(e.target.value as 'pi' | 'agy')
                          }
                        >
                          <option value="pi">pi</option>
                          <option value="agy">agy</option>
                        </select>
                      ) : null}
                      <button
                        type="button"
                        className="kb-mini-btn"
                        disabled={Boolean(busyAction)}
                        onClick={() => {
                          const instruct = `请将以下卡片草稿精炼为严格 150–350 字的自包含高密度论述（保持至多 1 张 SVG 原样不动），仅输出正文内容：\n标题：${title}\n草稿：\n${content}`
                          void controller.polishWithAgent(instruct).then((ans) => {
                            if (ans && ans.trim()) {
                              setContent(ans.trim())
                              setDirty(true)
                            }
                          })
                        }}
                      >
                        Agent 润色
                      </button>
                    </>
                  ) : null}
                </div>
              </div>

              <textarea
                rows={10}
                className="kb-textarea"
                data-testid="kb-draft-content-textarea"
                placeholder="150–350 字自包含论述，可内嵌最多 1 张 <svg>…"
                value={content}
                onChange={(e) => {
                  setContent(e.target.value)
                  setDirty(true)
                }}
              />
            </div>

            {/* 单张结构卡修订时的分叉端口编辑器 */}
            {isUpdatingStructure ? (
              <div className="kb-ports-editor">
                <div className="kb-ports-editor-head">
                  <span className="kb-field-title">
                    差异分叉端口（{isNurseryTarget ? '苗圃端口' : '2~4 路'}）
                  </span>
                  {ports.length < 4 ? (
                    <button
                      type="button"
                      className="kb-mini-btn"
                      onClick={() => {
                        setPorts((prev) => [...prev, { name: '', entries: [] }])
                        setDirty(true)
                      }}
                    >
                      + 新增端口
                    </button>
                  ) : null}
                </div>
                {ports.map((port, pIdx) => (
                  <div key={pIdx} className="kb-port-edit-box">
                    <div className="kb-port-edit-top">
                      <input
                        type="text"
                        className="kb-input"
                        placeholder="差异分叉名"
                        value={port.name}
                        onChange={(e) => {
                          const val = e.target.value
                          setPorts((prev) =>
                            prev.map((p, i) => (i === pIdx ? { ...p, name: val } : p)),
                          )
                          setDirty(true)
                        }}
                      />
                      <button
                        type="button"
                        className="kb-mini-btn"
                        onClick={() => {
                          setPorts((prev) =>
                            prev.map((p, i) =>
                              i === pIdx
                                ? { ...p, entries: [...p.entries, { targetId: '', reason: '' }] }
                                : p,
                            ),
                          )
                          setDirty(true)
                        }}
                      >
                        + 挂载项
                      </button>
                    </div>
                    {port.entries.map((en, eIdx) => (
                      <div key={eIdx} className="kb-port-entry-row">
                        <input
                          type="text"
                          className="kb-input kb-mono is-id-input"
                          placeholder="编号"
                          value={en.targetId}
                          onChange={(e) => {
                            const val = e.target.value
                            setPorts((prev) =>
                              prev.map((p, i) =>
                                i === pIdx
                                  ? {
                                      ...p,
                                      entries: p.entries.map((item, ei) =>
                                        ei === eIdx ? { ...item, targetId: val } : item,
                                      ),
                                    }
                                  : p,
                              ),
                            )
                            setDirty(true)
                          }}
                        />
                        <input
                          type="text"
                          className="kb-input"
                          placeholder="落位原因"
                          value={en.reason}
                          onChange={(e) => {
                            const val = e.target.value
                            setPorts((prev) =>
                              prev.map((p, i) =>
                                i === pIdx
                                  ? {
                                      ...p,
                                      entries: p.entries.map((item, ei) =>
                                        ei === eIdx ? { ...item, reason: val } : item,
                                      ),
                                    }
                                  : p,
                              ),
                            )
                            setDirty(true)
                          }}
                        />
                        <button
                          type="button"
                          className="kb-mini-btn"
                          onClick={() => {
                            setPorts((prev) =>
                              prev.map((p, i) =>
                                i === pIdx
                                  ? { ...p, entries: p.entries.filter((_, ei) => ei !== eIdx) }
                                  : p,
                              ),
                            )
                            setDirty(true)
                          }}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          {/* 右侧实时渲染预览 */}
          <div className="kb-editor-preview">
            <div className="kb-section-cap">
              <span>实时预览</span>
              <span className="kb-mono">{title || '未命名标题'}</span>
            </div>
            <div className="kb-preview-card">
              <h3 className="kb-serif-title">{title || '（待填写 ≤ 9 字标题）'}</h3>
              <KbCardContentRenderer
                content={content}
                onSelectCard={(id) => controller.selectTarget(id)}
              />
            </div>

            {existingDraft && existingDraft.previewFiles.length > 0 ? (
              <details className="kb-raw-preview">
                <summary className="kb-mono">
                  写入文件预览（{existingDraft.previewFiles.length} 个）
                </summary>
                {existingDraft.previewFiles.map((f) => (
                  <div key={f.id} className="kb-raw-file-block">
                    <div className="kb-raw-filename kb-mono">{f.filename}</div>
                    <pre className="kb-code-block kb-mono">{f.raw}</pre>
                  </div>
                ))}
              </details>
            ) : null}
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 已入盒卡片详情阅读器（同构结构卡视图 + 知识卡三条正交链路视图）
// ---------------------------------------------------------------------------

function KbCardDetailView({
  card,
  onLaunchComposer,
}: {
  card: KbCardDetail
  onLaunchComposer: (payload: KbDraftPayload) => void
}) {
  const { controller } = useKbStore()
  const [expandAllTwins, setExpandAllTwins] = useState(false)

  const handleJumpCard = (id: string, title?: string) => {
    controller.selectTarget(id, title ? `${id} · ${title}` : id)
  }

  const handleEditCard = () => {
    if (card.kind === 'structure') {
      onLaunchComposer({
        action: 'update_card',
        targetId: card.id,
        title: card.title,
        cues: card.cues,
        content: card.content,
        ports: card.ports.map((p) => ({
          name: p.name,
          entries: p.entries.map((e) => ({ targetId: e.targetId, reason: e.reason })),
        })),
      })
      return
    }
    onLaunchComposer({
      action: 'update_card',
      targetId: card.id,
      title: card.title,
      cues: card.cues,
      refs: card.refs.map((r) => r.id),
      content: card.content,
      placements:
        card.twinSuffix === null
          ? card.placements.map((pl) => ({
              structureId: pl.structureId,
              portName: pl.portName,
              reason: pl.reason,
            }))
          : undefined,
    })
  }

  const handleCreateTwin = () => {
    const mainId = card.mainId ?? card.id
    onLaunchComposer({
      action: 'create_twin',
      mainId,
      title: '',
      cues: [...card.cues],
      refs: [card.id],
      content: '',
    })
  }

  const handleSplitPort = (portIndex: number) => {
    const targetPort = card.ports[portIndex]
    if (!targetPort) return
    const entries = targetPort.entries
    const mid = Math.max(1, Math.ceil(entries.length / 2))
    const leftEntries = entries
      .slice(0, mid)
      .map((e) => ({ targetId: e.targetId, reason: e.reason }))
    const rightEntries = entries
      .slice(mid)
      .map((e) => ({ targetId: e.targetId, reason: e.reason }))

    const updatedParentPorts: KbDraftStructurePortInput[] = card.isNursery
      ? card.ports.map((p, idx) =>
          idx === portIndex ? { name: p.name, entries: [] } : {
            name: p.name,
            entries: p.entries.map((e) => ({ targetId: e.targetId, reason: e.reason })),
          },
        )
      : card.ports.map((p, idx) =>
          idx === portIndex
            ? {
                name: p.name,
                entries: [{ targetId: '$NEW_1', reason: `承接「${p.name}」进一步分化的子共性与差异` }],
              }
            : {
                name: p.name,
                entries: p.entries.map((e) => ({ targetId: e.targetId, reason: e.reason })),
              },
        )

    onLaunchComposer({
      action: 'evolve_structure',
      note: card.isNursery
        ? `从苗圃 ${card.id} 收编提炼新结构卡`
        : `将 ${card.id} 分叉「${targetPort.name}」抽枝分裂为子结构卡`,
      structures: [
        {
          id: 'NEW',
          tempRef: '$NEW_1',
          title: '',
          cues: [],
          content: '',
          ports: [
            { name: '', entries: leftEntries },
            { name: '', entries: rightEntries },
          ],
        },
        {
          id: card.id,
          title: card.title,
          cues: card.cues,
          content: card.content,
          ports: updatedParentPorts,
        },
      ],
    })
  }

  const handleRerootAbove = () => {
    onLaunchComposer({
      action: 'evolve_structure',
      note: `在结构卡 ${card.id} 之上立新根（换根旋转）`,
      structures: [
        {
          id: 'NEW',
          tempRef: '$NEW_ROOT',
          title: '',
          cues: [],
          content: '',
          ports: [
            {
              name: '',
              entries: [{ targetId: card.id, reason: '' }],
            },
            {
              name: '',
              entries: [],
            },
          ],
        },
      ],
    })
  }

  const totalUnits = card.ports.reduce((s, p) => s + p.unitCount, 0)

  return (
    <div className="kb-card-view" data-testid={`kb-card-view-${card.id}`}>
      <div className="kb-card-header">
        <div>
          <div className="kb-card-meta-line kb-mono">
            <span className={`kb-id-pill ${card.kind === 'structure' ? 'is-structure' : ''}`}>
              {card.kind === 'structure' ? card.id : `#${card.id}`}
            </span>
            <span>
              {card.wordCount} 字{card.svgCount > 0 ? ` · ${card.svgCount} 图` : ''}
            </span>
            {card.kind === 'structure' ? (
              <>
                <span>·</span>
                <span data-testid="kb-structure-unit-count">逻辑单元 {totalUnits} 组</span>
              </>
            ) : null}
            <span>·</span>
            <span title={card.created}>{card.created.slice(5)}</span>
          </div>
          <h1 className="kb-serif-title kb-card-main-title">{card.title}</h1>
          {card.cues.length > 0 ? (
            <div className="kb-cues-row">
              {card.cues.map((cue) => (
                <span key={cue} className="kb-cue-tag kb-mono">
                  {cue}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <div className="kb-head-actions">
          <button
            type="button"
            className="kb-ghost-btn"
            data-testid="kb-edit-card-btn"
            onClick={handleEditCard}
          >
            编辑修订
          </button>
          {card.kind === 'knowledge' ? (
            <button
              type="button"
              className="kb-secondary-btn"
              data-testid="kb-new-twin-btn"
              onClick={handleCreateTwin}
            >
              + 同源孪生续卡
            </button>
          ) : (
            <>
              {!card.isNursery ? (
                <button
                  type="button"
                  className="kb-ghost-btn"
                  data-testid="kb-reroot-btn"
                  onClick={handleRerootAbove}
                >
                  向上换根
                </button>
              ) : null}
              <button
                type="button"
                className="kb-secondary-btn"
                data-testid="kb-add-knowledge-under-struct-btn"
                onClick={() =>
                  onLaunchComposer({
                    action: 'create_knowledge',
                    title: '',
                    cues: [],
                    refs: [],
                    content: '',
                    placements: [
                      {
                        structureId: card.id,
                        portName: card.ports[0]?.name ?? '待归拢前沿卡片',
                        reason: '',
                      },
                    ],
                  })
                }
              >
                + 挂入新知识卡
              </button>
            </>
          )}
        </div>
      </div>

      {/* 同源孪生连载条（链路二） */}
      {card.kind === 'knowledge' && card.twins.length > 1 ? (
        <div className="kb-twins-bar" data-testid="kb-twins-bar">
          <div className="kb-twins-tabs">
            <span className="kb-eyebrow kb-mono">连载：</span>
            {card.twins.map((tw) => (
              <button
                key={tw.id}
                type="button"
                data-testid={`kb-twin-tab-${tw.id}`}
                className={`kb-twin-tab kb-mono ${tw.id === card.id ? 'is-active' : ''}`}
                onClick={() => handleJumpCard(tw.id, tw.title)}
              >
                #{tw.id} {tw.title}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="kb-mini-btn"
            onClick={() => setExpandAllTwins((v) => !v)}
          >
            {expandAllTwins ? '仅看当前页' : `连读全组 (${card.twins.length} 张)`}
          </button>
        </div>
      ) : null}

      {/* 卡片正文与矢量图 */}
      {card.kind === 'knowledge' && expandAllTwins && card.twins.length > 1 ? (
        <div className="kb-twin-stack">
          {card.twins.map((tw) => (
            <article key={tw.id} className="kb-card-paper">
              <div className="kb-section-cap">
                <span className="kb-mono">
                  #{tw.id} · {tw.title}
                </span>
                <span className="kb-mono">{tw.wordCount} 字</span>
              </div>
              <KbCardContentRenderer
                content={tw.content}
                onSelectCard={(id) => handleJumpCard(id)}
              />
            </article>
          ))}
        </div>
      ) : (
        <article className="kb-card-paper">
          {card.kind === 'structure' ? (
            <div className="kb-section-cap">
              <span>共性思考</span>
              <span className="kb-mono">{card.wordCount} 字</span>
            </div>
          ) : null}
          <KbCardContentRenderer
            content={card.content}
            onSelectCard={(id) => handleJumpCard(id)}
          />
        </article>
      )}

      {/* 结构卡专属：共性中的差异分叉端口列表 */}
      {card.kind === 'structure' ? (
        <section className="kb-ports-section" data-testid="kb-structure-ports">
          <div className="kb-section-cap">
            <span>差异分叉（{card.ports.length} 路）</span>
          </div>

          <div className="kb-ports-grid">
            {card.ports.map((port, pIdx) => (
              <div key={port.name} className="kb-port-panel" data-testid={`kb-port-panel-${pIdx}`}>
                <div className="kb-port-panel-head">
                  <div>
                    <h3 className="kb-port-title">{port.name}</h3>
                    <span className="kb-port-count kb-mono">{port.unitCount} 组</span>
                  </div>
                  <div className="kb-inline-tools">
                    <button
                      type="button"
                      className="kb-mini-btn"
                      onClick={() =>
                        onLaunchComposer({
                          action: 'create_knowledge',
                          title: '',
                          cues: [],
                          refs: [],
                          content: '',
                          placements: [
                            {
                              structureId: card.id,
                              portName: port.name,
                              reason: '',
                            },
                          ],
                        })
                      }
                    >
                      + 挂知识卡
                    </button>
                    {port.entries.length >= 2 ? (
                      <button
                        type="button"
                        className="kb-mini-btn"
                        data-testid={`kb-split-port-btn-${pIdx}`}
                        title={
                          card.isNursery
                            ? '将苗圃中的卡片收编提炼为正式结构卡'
                            : '将该分叉端口下属卡片提炼抽枝为下一级子结构卡'
                        }
                        onClick={() => handleSplitPort(pIdx)}
                      >
                        {card.isNursery ? '提炼新结构卡' : '抽枝分裂'}
                      </button>
                    ) : null}
                  </div>
                </div>

                {port.entries.length === 0 ? (
                  <div className="kb-empty-hint">暂无挂载卡片</div>
                ) : (
                  <ul className="kb-port-entry-list">
                    {port.entries.map((entry) => (
                      <li key={entry.targetId} className="kb-port-entry-item">
                        <div className="kb-port-entry-main">
                          <button
                            type="button"
                            className="kb-card-link"
                            data-testid={`kb-port-link-${entry.targetId}`}
                            onClick={() => handleJumpCard(entry.targetId, entry.title)}
                          >
                            <span
                              className={`kb-id-pill kb-mono ${
                                entry.targetKind === 'structure' ? 'is-structure' : ''
                              }`}
                            >
                              {entry.targetKind === 'structure'
                                ? entry.targetId
                                : `#${entry.targetId}`}
                            </span>
                            <strong>{entry.title}</strong>
                          </button>
                          {entry.twinIds.map((tid) => (
                            <button
                              key={tid}
                              type="button"
                              className="kb-twin-badge kb-mono"
                              title={`查看同源续卡 #${tid}`}
                              onClick={() => handleJumpCard(tid)}
                            >
                              +{tid}
                            </button>
                          ))}
                        </div>
                        <div className="kb-port-reason">思考原因：{entry.reason}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* 三条正交链路底栏（结构归属 + 认知血缘引文网） */}
      <section className="kb-links-panel" data-testid="kb-links-panel">
        <div className="kb-links-col">
          <div className="kb-section-cap">
            <span>
              {card.kind === 'structure' ? '上位父结构归属' : '链路一 · 所属结构卡与差异原因'}
            </span>
            <span className="kb-mono">{card.placements.length}</span>
          </div>
          {card.placements.length === 0 ? (
            <div className="kb-empty-hint">
              {card.kind === 'structure'
                ? card.isNursery
                  ? '系统预置前沿苗圃根卡'
                  : '顶层根结构卡（无上位父节点）'
                : '未挂载结构卡'}
            </div>
          ) : (
            card.placements.map((pl, idx) => (
              <div key={idx} className="kb-placement-card">
                <div className="kb-placement-path">
                  {pl.path.map((node, ni) => (
                    <span key={node.id}>
                      {ni > 0 ? <span className="kb-sep"> › </span> : null}
                      <button
                        type="button"
                        className="kb-link-inline"
                        data-testid={`kb-placement-jump-${node.id}`}
                        onClick={() => handleJumpCard(node.id, node.title)}
                      >
                        <span className="kb-mono">{node.id}</span> {node.title}
                      </button>
                    </span>
                  ))}
                  <span className="kb-sep"> # </span>
                  <span className="kb-port-chip">{pl.portName}</span>
                </div>
                <div className="kb-port-reason">思考原因：{pl.reason}</div>
              </div>
            ))
          )}
        </div>

        <div className="kb-links-col">
          <div className="kb-section-cap">
            <span>参考与被引</span>
            <span className="kb-mono">
              参考 {card.refs.length} · 被引 {card.citedBy.length}
            </span>
          </div>

          <div className="kb-citations-split">
            <div>
              <div className="kb-subcap">有效参考 refs</div>
              {card.refs.length === 0 ? (
                <div className="kb-empty-hint">无，原生一手卡片</div>
              ) : (
                <div className="kb-ref-list">
                  {card.refs.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      className="kb-ref-row"
                      data-testid={`kb-ref-link-${r.id}`}
                      onClick={() => handleJumpCard(r.id, r.title)}
                    >
                      <span
                        className={`kb-id-pill kb-mono ${
                          r.kind === 'structure' ? 'is-structure' : ''
                        }`}
                      >
                        {r.kind === 'structure' ? r.id : `#${r.id}`}
                      </span>
                      <span>{r.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div className="kb-subcap">被引 citedBy</div>
              {card.citedBy.length === 0 ? (
                <div className="kb-empty-hint">暂无下游引用</div>
              ) : (
                <div className="kb-ref-list">
                  {card.citedBy.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="kb-ref-row"
                      data-testid={`kb-citedby-link-${c.id}`}
                      onClick={() => handleJumpCard(c.id, c.title)}
                    >
                      <span
                        className={`kb-id-pill kb-mono ${
                          c.kind === 'structure' ? 'is-structure' : ''
                        }`}
                      >
                        {c.kind === 'structure' ? c.id : `#${c.id}`}
                      </span>
                      <span>{c.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 主工作区与目录配置对话框
// ---------------------------------------------------------------------------

function KbWorkspace({
  host,
  composer,
  onLaunchComposer,
  onCloseComposer,
  configOpen,
  onCloseConfig,
}: {
  host: KbModuleHost
  composer: ComposerLaunchState
  onLaunchComposer: (payload: KbDraftPayload) => void
  onCloseComposer: () => void
  configOpen: boolean
  onCloseConfig: () => void
}) {
  const { selection } = useWorkspace()
  const { overview, activeCardDetail, cardLoading, error, notice, busyAction, controller } =
    useKbStore()
  const [manualHomeInput, setManualHomeInput] = useState('')

  useEffect(() => {
    if (configOpen) {
      setManualHomeInput(overview?.kbHome ?? '')
    }
  }, [configOpen, overview?.kbHome])

  const selectedId = selection?.kind === KB_ENTRY_KIND ? selection.id : null
  const selectedDraftId = parseDraftSelectionId(selectedId)
  const selectedDraft = useMemo(
    () =>
      selectedDraftId
        ? (overview?.drafts.find((d) => d.draftId === selectedDraftId) ?? null)
        : null,
    [overview?.drafts, selectedDraftId],
  )

  return (
    <div className="kb-module kb-workspace">
      {error ? (
        <div className="kb-banner is-error" role="alert" data-testid="kb-error-banner">
          <span>{error}</span>
          <button type="button" className="kb-mini-btn" onClick={() => controller.clearError()}>
            关闭
          </button>
        </div>
      ) : null}

      {notice ? (
        <div className="kb-banner is-notice" data-testid="kb-notice-banner">
          <span>{notice}</span>
          <button type="button" className="kb-mini-btn" onClick={() => controller.clearNotice()}>
            ×
          </button>
        </div>
      ) : null}

      <div className="kb-workspace-scroll">
        {composer.mode === 'open' ? (
          <KbDraftWorkbench
            existingDraft={null}
            initialPayload={composer.initialPayload}
            onCancelNew={onCloseComposer}
            host={host}
          />
        ) : selectedDraft ? (
          <KbDraftWorkbench existingDraft={selectedDraft} initialPayload={null} host={host} />
        ) : cardLoading ? (
          <div className="kb-empty-state">正在读取卡片详情…</div>
        ) : activeCardDetail ? (
          <KbCardDetailView card={activeCardDetail} onLaunchComposer={onLaunchComposer} />
        ) : (
          <div className="kb-empty-state">
            <div className="kb-head-actions">
              <button
                type="button"
                className="kb-primary-btn"
                onClick={() =>
                  onLaunchComposer({
                    action: 'create_knowledge',
                    title: '',
                    cues: [],
                    refs: [],
                    content: '',
                    placements: [
                      { structureId: 'S0', portName: '待归拢前沿卡片', reason: '' },
                    ],
                  })
                }
              >
                + 起草第一张知识卡
              </button>
            </div>
          </div>
        )}
      </div>

      <Dialog open={configOpen} title="切换卡片盒根目录" width={540} onClose={onCloseConfig}>
        <div className="kb-module kb-dialog-content">
          <p className="kb-dialog-desc">
            指定本机版本化扁平 Markdown 卡片盒目录（仅接受 <code>file://</code> 或本机绝对路径）。初始化时自动生成{' '}
            <code>AGENTS.md</code> 与 <code>S0-未分化前沿苗圃.md</code>。
          </p>
          {host.listDir ? (
            <DirCompleter
              variant="dialog"
              initial={overview?.kbHome ?? '~'}
              listDir={host.listDir}
              createDir={host.createDir}
              submitLabel="使用此目录"
              pending={busyAction === 'config'}
              onPick={(uri) => {
                void controller.updateKbHome(uri).then((ok) => {
                  if (ok) onCloseConfig()
                })
              }}
              onCancel={onCloseConfig}
            />
          ) : (
            <div className="kb-dialog-form">
              <input
                type="text"
                className="kb-input kb-mono"
                data-testid="kb-config-path-input"
                placeholder="例如 /home/user/.ursi/kb 或 file:///data/kb"
                value={manualHomeInput}
                onChange={(e) => setManualHomeInput(e.target.value)}
              />
              <div className="kb-dialog-foot">
                <button type="button" className="kb-ghost-btn" onClick={onCloseConfig}>
                  取消
                </button>
                <button
                  type="button"
                  className="kb-primary-btn"
                  data-testid="kb-config-save-btn"
                  disabled={!manualHomeInput.trim() || busyAction === 'config'}
                  onClick={() => {
                    void controller.updateKbHome(manualHomeInput).then((ok) => {
                      if (ok) onCloseConfig()
                    })
                  }}
                >
                  保存并加载
                </button>
              </div>
            </div>
          )}
        </div>
      </Dialog>
    </div>
  )
}

function KbStatus() {
  const { selection } = useWorkspace()
  const { overview } = useKbStore()
  const s = overview?.stats
  const cur = selection?.kind === KB_ENTRY_KIND ? selection.id : null
  return (
    <span>
      卡片盒 知识 {s?.knowledgeMainCount ?? 0}
      {s?.knowledgeTwinCount ? `(+${s.knowledgeTwinCount}续)` : ''} · 结构 {s?.structureCount ?? 0} · 待入盒{' '}
      {s?.draftCount ?? 0}
      {cur ? ` · ${cur}` : ''}
    </span>
  )
}

// ---------------------------------------------------------------------------
// 模块工厂（符合 MODULE-CONTRACT 规范）
// ---------------------------------------------------------------------------

export function createKbModule(
  options: KbModuleOptions = {},
): WorkspaceModule & {
  commands: KbCommands
  controller: KbController
  entityProvider: EntityProvider
} {
  const apiBaseUrl = options.apiBaseUrl ?? '/api/kb-web'
  const storageKey = options.storageKey ?? 'ursi.kb'
  const host: KbModuleHost = options.host ?? {}

  const controller = createKbController(apiBaseUrl, storageKey, host)

  const uiListeners = new Set<() => void>()
  let uiState: {
    composer: ComposerLaunchState
    configOpen: boolean
  } = {
    composer: { mode: 'closed', initialPayload: null },
    configOpen: false,
  }

  function patchUi(partial: Partial<typeof uiState>) {
    uiState = { ...uiState, ...partial }
    for (const fn of uiListeners) fn()
  }

  function SidebarWrapper(props: ModuleSidebarProps) {
    const [, force] = useState(0)
    useEffect(() => {
      const fn = () => force((n) => n + 1)
      uiListeners.add(fn)
      return () => {
        uiListeners.delete(fn)
      }
    }, [])
    return (
      <KbSidebar
        {...props}
        onLaunchComposer={(payload) =>
          patchUi({ composer: { mode: 'open', initialPayload: payload } })
        }
        onOpenConfig={() => patchUi({ configOpen: true })}
      />
    )
  }

  function WorkspaceWrapper() {
    const { selection } = useWorkspace()
    const [, force] = useState(0)
    useEffect(() => {
      const fn = () => force((n) => n + 1)
      uiListeners.add(fn)
      return () => {
        uiListeners.delete(fn)
      }
    }, [])

    const prevSelRef = useRef(selection?.id)
    useEffect(() => {
      if (prevSelRef.current !== selection?.id) {
        prevSelRef.current = selection?.id
        if (uiState.composer.mode === 'open') {
          patchUi({ composer: { mode: 'closed', initialPayload: null } })
        }
      }
    }, [selection?.id])

    return (
      <KbWorkspace
        host={host}
        composer={uiState.composer}
        onLaunchComposer={(payload) =>
          patchUi({ composer: { mode: 'open', initialPayload: payload } })
        }
        onCloseComposer={() => patchUi({ composer: { mode: 'closed', initialPayload: null } })}
        configOpen={uiState.configOpen}
        onCloseConfig={() => patchUi({ configOpen: false })}
      />
    )
  }

  const actions: WorkspaceAction[] = [
    {
      id: 'kb.approve',
      label: 'Approve 确认入盒',
      appliesTo: (sel) => sel?.kind === KB_ENTRY_KIND,
      disabledReason: (sel) => {
        if (!sel) return '未选中条目'
        const draftId = parseDraftSelectionId(sel.id)
        if (!draftId) return '当前卡片已在正式基线 HEAD 中'
        const draft = controller.getState().overview?.drafts.find((d) => d.draftId === draftId)
        if (!draft) return '未找到待入盒草稿'
        if (draft.lintIssues.length > 0) {
          return `门禁未通过：${draft.lintIssues[0]?.message}`
        }
        return null
      },
      confirm: (sel) => `确认将草稿 ${sel.label ?? sel.id} 原子赋号并提交至卡片盒基线？`,
      run: async (sel) => {
        if (!sel) return
        const draftId = parseDraftSelectionId(sel.id)
        if (draftId) {
          await controller.approveDraft(draftId)
        }
      },
    },
    {
      id: 'kb.copy-markdown',
      label: '复制卡片全文',
      appliesTo: (sel) => sel?.kind === KB_ENTRY_KIND,
      run: async (sel) => {
        if (!sel) return
        const draftId = parseDraftSelectionId(sel.id)
        if (draftId) {
          const draft = controller.getState().overview?.drafts.find((d) => d.draftId === draftId)
          const raw = draft?.previewFiles.map((f) => f.raw).join('\n') ?? ''
          if (raw) await copyText(raw)
          return
        }
        const res = await controller.api.getCard(sel.id)
        if (res.card.raw) await copyText(res.card.raw)
      },
    },
    {
      id: 'kb.open-in-files',
      label: '在文件栏打开卡片文件',
      appliesTo: (sel) => sel?.kind === KB_ENTRY_KIND,
      disabledReason: (sel, shell) => {
        if (!host.openInFiles) return '未注入文件模块能力'
        if (!shell.enabled('fs-web')) return '文件模块未在当前 profile 中启用'
        if (!sel || parseDraftSelectionId(sel.id)) return '未入盒草稿尚未落盘为基线文件'
        if (!controller.getState().overview?.rootDir) return '知识库根目录尚未就绪'
        return null
      },
      run: async (sel, shell) => {
        if (!sel || !host.openInFiles) return
        const ov = controller.getState().overview
        if (!ov?.rootDir) return
        const card = ov.cards.find((c) => c.id === sel.id)
        const filename = card?.filename
        await host.openInFiles({
          uri: build('file', ov.rootDir).uri,
          filePath: filename ? `${ov.rootDir}/${filename}` : undefined,
          source: '知识库',
          label: filename ?? sel.id,
        })
        shell.reveal('fs-web')
      },
    },
    {
      id: 'kb.delete-card',
      label: '删除已入盒卡片',
      appliesTo: (sel) =>
        Boolean(sel?.kind === KB_ENTRY_KIND && !parseDraftSelectionId(sel.id) && sel.id !== 'S0'),
      disabledReason: (sel) => {
        if (!sel) return '未选中卡片'
        const card = controller.getState().overview?.cards.find((c) => c.id === sel.id)
        if (!card) return '卡片不存在'
        if (card.citedBy.length > 0) {
          return `仍被卡片 ${card.citedBy.join('、')} 在 refs 中有效引用`
        }
        if (card.twinIds.length > 0) {
          return `主卡仍包含孪生续卡 ${card.twinIds.join('、')}`
        }
        return null
      },
      confirm: (sel) => `确认从版本基线中安全移除卡片 ${sel.label ?? sel.id}？`,
      run: async (sel) => {
        if (!sel) return
        await controller.deleteCard(sel.id)
      },
    },
  ]

  const commands: KbCommands = {
    openCard: ({ id }) => {
      const clean = id.trim()
      controller.selectTarget(clean, clean)
    },
    openEntry: ({ path }) => {
      const clean = path.trim().replace(/\.md$/, '')
      const dash = clean.indexOf('-')
      const id = clean.startsWith( 'draft:') ? clean : dash > 0 ? clean.slice(0, dash) : clean
      controller.selectTarget(id, clean)
    },
    search: (params) => controller.api.search(params),
    query: (input) => controller.api.entityQuery(input),
    getForest: () => controller.api.getForest(),
    getCard: (id) => controller.api.getCard(id),
  }

  const entityProvider: EntityProvider = {
    meta: () => controller.api.entityMeta(),
    listObjects: (filter) => controller.api.entityObjects(filter),
    resolve: (uris) => controller.api.entityResolve(uris),
  }

  return {
    id: 'kb',
    title: '知识库',
    version,
    Provider: ({ children }) => <KbProvider controller={controller}>{children}</KbProvider>,
    Sidebar: SidebarWrapper,
    Workspace: WorkspaceWrapper,
    context: {
      kind: KB_ENTRY_KIND,
      summary: (selection) => selection.label ?? selection.id,
      Status: KbStatus,
    },
    actions,
    collapsedSidebarSize: 32,
    minSidebarSize: 260,
    keepMounted: false,
    commands,
    controller,
    entityProvider,
  }
}
