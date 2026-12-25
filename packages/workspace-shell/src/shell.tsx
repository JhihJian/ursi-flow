import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Group, Panel, Separator, usePanelRef } from 'react-resizable-panels'
import { region } from '@demand/react'
import type {
  ModuleSidebarProps,
  Selection,
  ShellHandle,
  WorkspaceModule,
  WorkspaceProfile,
  WorkspaceShellProps,
  WorkspaceView,
} from './contracts'
import { ShellProvider, useWorkspace, WorkspaceProvider } from './context'
import { ChevronIcon, PanelToggleIcon } from './icons'
import { useLayoutMode } from './layout'
import { MobileSurface } from './mobile-surface'
import {
  ModuleHost,
  Slot,
  SlotProvider,
  sidebarSlotName,
  statusSlotName,
  workspaceSlotName,
} from './slots'
import './shell.css'

const DEFAULT_COLLAPSED_SIZE = 32
/** 侧边栏最小宽度缺省值；模块可声明更大的 `minSidebarSize`。 */
const DEFAULT_SIDEBAR_MIN_SIZE = 200
/** 左侧边栏与右侧控制面板折叠后的边缘竖条宽度。 */
const RAIL_SIZE = 28

/** localStorage 写入按 key 合并延迟，拖动分隔线时不会每帧写盘。 */
const pendingWrites = new Map<string, ReturnType<typeof setTimeout>>()

function readNumber(key: string): number | null {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return null
    const value = Number(raw)
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

function saveNumber(key: string, value: number): void {
  const timer = pendingWrites.get(key)
  if (timer) clearTimeout(timer)
  pendingWrites.set(
    key,
    setTimeout(() => {
      pendingWrites.delete(key)
      try {
        window.localStorage.setItem(key, String(Math.round(value)))
      } catch (error) {
        console.error(error)
      }
    }, 150),
  )
}

/** 侧边栏只有一节展开，存单个模块 id；没有展开项时不写盘。 */
function readExpandedId(key: string): string | null {
  try {
    const raw = window.localStorage.getItem(key)
    return raw && raw.trim() ? raw.trim() : null
  } catch {
    return null
  }
}

function saveExpandedId(key: string, moduleId: string | null): void {
  try {
    if (moduleId) window.localStorage.setItem(key, moduleId)
    else window.localStorage.removeItem(key)
  } catch (error) {
    console.error(error)
  }
}

/** 面板尺寸：读取已保存的像素值，写入时延迟合并；ref 保证同会话内折叠再展开仍恢复最新宽度。 */
function useStoredSize(key: string, fallback: number): [number, (pixels: number) => void] {
  const sizeRef = useRef(readNumber(key) ?? fallback)
  const save = useCallback(
    (pixels: number) => {
      if (pixels <= 0) return
      sizeRef.current = pixels
      saveNumber(key, pixels)
    },
    [key],
  )
  return [sizeRef.current, save]
}

/** 面板折叠状态：读持久化的选择，从未设置过时取默认折叠态。 */
function readCollapsed(key: string, defaultCollapsed: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key)
    return raw === null ? defaultCollapsed : raw === '1'
  } catch {
    return defaultCollapsed
  }
}

function useStoredCollapsed(
  key: string,
  defaultCollapsed: boolean,
): [boolean, (collapsed: boolean) => void] {
  const [state, setState] = useState<{ key: string; value: boolean }>(() => ({
    key,
    value: readCollapsed(key, defaultCollapsed),
  }))
  const collapsed = state.key === key ? state.value : readCollapsed(key, defaultCollapsed)
  const update = useCallback(
    (next: boolean) => {
      setState({ key, value: next })
      try {
        window.localStorage.setItem(key, next ? '1' : '0')
      } catch (error) {
        console.error(error)
      }
    },
    [key],
  )
  return [collapsed, update]
}

/** 侧边栏堆叠：同一时刻只有一节展开，其余模块压成一条横向窄条。 */
function SidebarStack({
  modules,
  expandedId,
}: {
  modules: WorkspaceModule[]
  expandedId: string | null
}) {
  return (
    <div className="ws-sidebar-stack">
      {modules.map((module) => {
        const expanded = module.id === expandedId
        return (
          <section
            key={module.id}
            className={expanded ? 'ws-sidebar-section' : 'ws-sidebar-section ws-sidebar-section-collapsed'}
            style={
              expanded
                ? { flex: '1 1 0', minHeight: 0 }
                : { flex: `0 0 ${module.collapsedSidebarSize ?? DEFAULT_COLLAPSED_SIZE}px` }
            }
          >
            <Slot name={sidebarSlotName(module.id)} className="ws-slot" />
          </section>
        )
      })}
    </div>
  )
}

/** 右侧集成控制面板：只列当前选中可用的操作，操作来自已启用模块。 */
function ControlPanel({
  modules,
  shell,
  onError,
}: {
  modules: WorkspaceModule[]
  shell: ShellHandle
  onError: (error: unknown) => void
}) {
  const { selection } = useWorkspace()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const items = modules.flatMap((module) =>
    (module.actions ?? []).map((action) => ({ module, action })),
  )
  const applicable = selection
    ? items.filter(({ action }) => action.appliesTo(selection, shell))
    : []
  const summary = selection ? summaryFor(modules, selection) : '未选中'

  const run = async (actionId: string, execute: () => Promise<void>) => {
    setError(null)
    setBusy(actionId)
    try {
      await execute()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
      onError(caught)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="ws-control">
      <div className="ws-control-body">
        <p className={selection ? 'ws-control-selection' : 'ws-control-selection ws-control-selection--empty'}>
          {summary}
        </p>
        <div className="ws-control-list">
          {applicable.length === 0 ? (
            <span className="ws-control-empty">当前选中没有可用操作。</span>
          ) : (
            applicable.map(({ module, action }) => {
              const reason = selection ? (action.disabledReason?.(selection, shell) ?? null) : null
              return (
                <button
                  key={`${module.id}:${action.id}`}
                  type="button"
                  className="ws-action"
                  disabled={Boolean(reason) || busy !== null}
                  title={reason ?? undefined}
                  onClick={() => {
                    if (!selection) return
                    const confirmText =
                      typeof action.confirm === 'function'
                        ? action.confirm(selection, shell)
                        : action.confirm
                    if (confirmText && !window.confirm(confirmText)) return
                    void run(action.id, () => action.run(selection, shell))
                  }}
                >
                  {busy === action.id ? '进行中…' : action.label}
                </button>
              )
            })
          )}
          {error ? <span className="ws-control-error">{error}</span> : null}
        </div>
      </div>
    </div>
  )
}

function summaryFor(modules: WorkspaceModule[], selection: Selection): string {
  for (const module of modules) {
    if (module.context.kind === selection.kind && module.context.summary) {
      return module.context.summary(selection)
    }
  }
  return selection.label ?? selection.id
}

function findView(views: WorkspaceView[], selection: Selection | null): WorkspaceView | null {
  if (!selection) return null
  return views.find((view) => view.kind === selection.kind) ?? null
}

function MainWorkspaceContent({
  module,
  keepMountedModules,
  views,
  selection,
}: {
  module: WorkspaceModule | null
  keepMountedModules: WorkspaceModule[]
  views: WorkspaceView[]
  selection: Selection | null
}) {
  const view = findView(views, selection)
  const View = view?.Component
  const foreground = View ? (
    <div className="ws-workspace-view ws-workspace-foreground">
      <View selection={selection!} />
    </div>
  ) : !module ? (
    <div className="ws-placeholder ws-workspace-foreground">
      <span className="ws-placeholder-title">Workspace</span>
      <span className="ws-placeholder-text">展开左侧任一模块的侧边栏以显示它的工作区。</span>
    </div>
  ) : module.keepMounted ? null : (
    <div className="ws-workspace-column ws-workspace-foreground">
      <Slot name={workspaceSlotName(module.id)} className="ws-slot" />
    </div>
  )

  if (keepMountedModules.length === 0) return foreground

  return (
    <div className="ws-workspace-stage">
      {keepMountedModules.map((km) => {
        const active = !view && module?.id === km.id
        return (
          <div
            key={km.id}
            className={active ? 'ws-workspace-keepalive is-active' : 'ws-workspace-keepalive is-hidden'}
            aria-hidden={!active || undefined}
            inert={!active || undefined}
          >
            <Slot name={workspaceSlotName(km.id)} className="ws-slot" />
          </div>
        )
      })}
      {foreground}
    </div>
  )
}

/** 工作区：宿主页面优先；有右侧伴随模块激活时支持并排分屏或独显，同时保活主工作区不重挂。 */
function WorkspaceArea({
  module,
  keepMountedModules,
  views,
  rightModule,
}: {
  module: WorkspaceModule | null
  keepMountedModules: WorkspaceModule[]
  views: WorkspaceView[]
  rightModule?: WorkspaceModule
}) {
  const { selection, companionOpen, companionMode } = useWorkspace()
  const mainPanelRef = usePanelRef()
  const view = findView(views, selection)
  const showCompanion = Boolean(rightModule && companionOpen && !view)
  const hideMain = showCompanion && companionMode === 'focus'

  useEffect(() => {
    const panel = mainPanelRef.current
    if (!panel) return
    if (hideMain) {
      if (!panel.isCollapsed()) panel.collapse()
    } else if (panel.isCollapsed()) {
      panel.expand()
    }
  }, [hideMain, mainPanelRef])

  if (!rightModule) {
    return (
      <MainWorkspaceContent
        module={module}
        keepMountedModules={keepMountedModules}
        views={views}
        selection={selection}
      />
    )
  }

  return (
    <Group orientation="horizontal" className="ws-workspace-split">
      <Panel
        id="workspace-main"
        panelRef={mainPanelRef}
        collapsible
        collapsedSize={0}
        minSize={200}
        className={hideMain ? 'ws-workspace-main ws-workspace-main--hidden' : 'ws-workspace-main'}
      >
        <div className="ws-workspace-main-inner" aria-hidden={hideMain || undefined}>
          <MainWorkspaceContent
            module={module}
            keepMountedModules={keepMountedModules}
            views={views}
            selection={selection}
          />
        </div>
      </Panel>
      {showCompanion ? (
        <>
          <Separator className={hideMain ? 'ws-separator ws-separator--hidden' : 'ws-separator'} />
          <Panel id="workspace-companion" minSize={220} defaultSize="48%" className="ws-workspace-companion">
            <Slot name={workspaceSlotName(rightModule.id)} className="ws-slot" />
          </Panel>
        </>
      ) : null}
    </Group>
  )
}

/** 状态栏里的模块上下文：有 Status 组件就留槽位，否则显示本模块的选中摘要。 */
function StatusSegments({
  modules,
  selection,
}: {
  modules: WorkspaceModule[]
  selection: Selection | null
}) {
  const segments = modules.flatMap((module) => {
    if (module.context.Status) {
      return [{ module, node: <Slot key={module.id} name={statusSlotName(module.id)} /> }]
    }
    if (
      selection &&
      module.context.kind === selection.kind &&
      module.context.summary
    ) {
      return [{ module, node: <span key={module.id}>{module.context.summary(selection)}</span> }]
    }
    return []
  })

  if (segments.length === 0) {
    return <span className="ws-status-selection">{selection ? selection.id : 'No selection'}</span>
  }
  return (
    <>
      {segments.map((segment, index) => (
        <Fragment key={segment.module.id}>
          {index > 0 ? <span className="ws-status-sep">·</span> : null}
          <span className="ws-status-item">{segment.node}</span>
        </Fragment>
      ))}
    </>
  )
}

interface SurfaceProps {
  modules: WorkspaceModule[]
  rightModules: WorkspaceModule[]
  activeRightModule: WorkspaceModule | undefined
  setActiveRightId: (id: string) => void
  views: WorkspaceView[]
  profile: WorkspaceProfile
  storageKey: string
  rootStorageKey: string
  sidebarCollapsed: boolean
  setSidebarCollapsed: (collapsed: boolean) => void
  controlCollapsed: boolean
  rightCollapsed: boolean
  setRightCollapsed: (collapsed: boolean) => void
  setControlCollapsed: (collapsed: boolean) => void
  status?: ReactNode
  onError: (error: unknown) => void
}

/** 一个 profile 的固定骨架：侧边栏堆叠 + 工作区 + 右侧栏/控制面板。profile 切换时整体重挂。 */
function Surface({
  modules,
  rightModules,
  activeRightModule,
  setActiveRightId,
  views,
  profile,
  storageKey,
  rootStorageKey,
  sidebarCollapsed,
  setSidebarCollapsed,
  controlCollapsed,
  rightCollapsed,
  setRightCollapsed,
  setControlCollapsed,
  status,
  onError,
}: SurfaceProps) {
  const enabled = useMemo(
    () =>
      profile.modules
        .map((id) => modules.find((module) => module.id === id))
        .filter((module): module is WorkspaceModule => Boolean(module)),
    [modules, profile.modules],
  )
  const enabledKey = enabled.map((module) => module.id).join(',')

  const expandedKey = `${storageKey}:expanded`
  const [expandedId, setExpandedId] = useState<string | null>(() => {
    const stored = readExpandedId(expandedKey)
    if (stored && profile.modules.includes(stored)) return stored
    const declared = enabled.find((module) => module.defaultExpanded)
    return declared ? declared.id : (enabled[0]?.id ?? null)
  })

  useEffect(() => {
    saveExpandedId(expandedKey, expandedId)
  }, [expandedKey, expandedId])

  // profile 或模块集合变化后，丢掉不再启用的展开项，并回退到默认展开的那个。
  useEffect(() => {
    setExpandedId((previous) => {
      if (previous && enabled.some((module) => module.id === previous)) return previous
      const declared = enabled.find((module) => module.defaultExpanded)
      return declared ? declared.id : (enabled[0]?.id ?? null)
    })
  }, [enabledKey, enabled])

  const onExpandedChange = useCallback((moduleId: string, expanded: boolean) => {
    setExpandedId((previous) => (expanded ? moduleId : previous === moduleId ? null : previous))
  }, [])

  const { selection, select, companionOpen, companionMode, setCompanionMode } = useWorkspace()
  const view = findView(views, selection)
  const companionSplitActive = Boolean(
    activeRightModule && companionOpen && !view && companionMode === 'split',
  )
  const expandedModule = view ? null : (enabled.find((module) => module.id === expandedId) ?? null)
  const visibleIds = new Set(expandedModule ? [expandedModule.id] : [])

  const [sidebarSize, saveSidebarSize] = useStoredSize(`${storageKey}:body:sidebar`, 300)
  const [controlSize, saveControlSize] = useStoredSize(`${storageKey}:body:control`, 260)
  const [rightSize, saveRightSize] = useStoredSize(`${rootStorageKey}:body:right`, 360)
  const leftRailLabel = expandedModule?.title ?? enabled[0]?.title ?? null

  /** 交给模块操作的外壳能力：启用集合按当前 profile 计算（含右侧模块），reveal 支持展开左侧或右侧模块。 */
  const shell = useMemo<ShellHandle>(() => {
    const enabledIds = new Set(enabled.map((module) => module.id))
    for (const right of rightModules) enabledIds.add(right.id)
    const viewKinds = new Set(views.map((view) => view.kind))
    return {
      enabled: (moduleId) => enabledIds.has(moduleId),
      reveal: (moduleId) => {
        if (!enabledIds.has(moduleId)) {
          throw new Error(`模块 ${moduleId} 未在当前 profile 中启用`)
        }
        if (rightModules.some((right) => right.id === moduleId)) {
          setActiveRightId(moduleId)
          setRightCollapsed(false)
        } else {
          setExpandedId(moduleId)
          if (companionOpen && companionMode === 'focus') {
            setCompanionMode('split')
          }
        }
        // 宿主页面占着工作区时先退回模块视图，否则展开后仍然看不见目标模块。
        if (selection && viewKinds.has(selection.kind)) select(null)
      },
    }
  }, [enabled, rightModules, views, selection, select, setRightCollapsed, setActiveRightId, companionOpen, companionMode, setCompanionMode])

  // 侧栏宽度由所有启用模块共享，最小宽度取它们声明的最大值，切模块时不跳。
  const sidebarMinSize = Math.max(
    DEFAULT_SIDEBAR_MIN_SIZE,
    ...enabled.map((module) => module.minSidebarSize ?? 0),
  )
  const rightMinSize = Math.max(
    DEFAULT_SIDEBAR_MIN_SIZE,
    ...rightModules.map((module) => module.minSidebarSize ?? 0),
  )
  const allActiveModules = rightModules.length ? [...enabled, ...rightModules] : enabled

  return (
    <ShellProvider shell={shell}>
      <div className="ws-body">
        <Group orientation="horizontal" className="ws-body-group">
          {sidebarCollapsed ? (
            <button
              type="button"
              className="ws-sidebar-rail"
              style={{ width: RAIL_SIZE }}
              title={leftRailLabel ? `展开 ${leftRailLabel}` : '展开侧边栏'}
              aria-label={leftRailLabel ? `展开 ${leftRailLabel}` : '展开侧边栏'}
              onClick={() => setSidebarCollapsed(false)}
            >
              <span className="ws-sidebar-rail-toggle" aria-hidden="true">
                <ChevronIcon direction="right" />
              </span>
              {leftRailLabel ? <span className="ws-sidebar-rail-title">{leftRailLabel}</span> : null}
            </button>
          ) : (
            <>
              <Panel
                id="sidebar"
                className="ws-sidebar"
                defaultSize={Math.max(sidebarSize, sidebarMinSize)}
                minSize={sidebarMinSize}
                maxSize={560}
                groupResizeBehavior="preserve-pixel-size"
                onResize={(size) => saveSidebarSize(size.inPixels)}
              >
                <div className="ws-sidebar-panel">
                  <div className="ws-sidebar-head">
                    <span className="ws-panel-head-title">模块</span>
                    <button
                      type="button"
                      className="ws-panel-collapse"
                      title="向左折叠侧边栏"
                      aria-label="向左折叠侧边栏"
                      onClick={() => setSidebarCollapsed(true)}
                    >
                      <ChevronIcon direction="left" />
                    </button>
                  </div>
                  <SidebarStack modules={enabled} expandedId={expandedId} />
                </div>
              </Panel>
              <Separator className="ws-separator" />
            </>
          )}
          <Panel id="workspace" className="ws-workspace" minSize={companionSplitActive ? 420 : 320}>
            <WorkspaceArea
              module={expandedModule}
              keepMountedModules={enabled.filter((m) => m.keepMounted)}
              views={views}
              rightModule={activeRightModule}
            />
          </Panel>
          {activeRightModule ? (
            rightCollapsed ? (
              <button
                type="button"
                className="ws-control-rail"
                style={{ width: RAIL_SIZE }}
                title={`展开${activeRightModule.title}`}
                aria-label={`展开${activeRightModule.title}`}
                onClick={() => setRightCollapsed(false)}
              >
                <span className="ws-control-rail-toggle" aria-hidden="true">
                  <ChevronIcon direction="left" />
                </span>
                <span className="ws-control-rail-title">
                  {rightModules.length > 1
                    ? rightModules.map((m) => m.title).join(' / ')
                    : activeRightModule.title}
                </span>
              </button>
            ) : (
              <>
                <Separator className="ws-separator" />
                <Panel
                  id="right-sidebar"
                  className="ws-right-panel"
                  defaultSize={Math.max(rightSize, rightMinSize)}
                  minSize={rightMinSize}
                  maxSize={640}
                  groupResizeBehavior="preserve-pixel-size"
                  onResize={(size) => saveRightSize(size.inPixels)}
                >
                  <div className="ws-right-sidebar">
                    <div className="ws-right-tabs" role={rightModules.length > 1 ? 'tablist' : undefined} aria-label="右侧栏切换">
                      {rightModules.length > 1 ? (
                        rightModules.map((mod) => {
                          const active = mod.id === activeRightModule.id
                          return (
                            <button
                              key={mod.id}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              className={active ? 'ws-right-tab is-active' : 'ws-right-tab'}
                              onClick={() => setActiveRightId(mod.id)}
                            >
                              {mod.title}
                            </button>
                          )
                        })
                      ) : (
                        <span className="ws-panel-head-title ws-right-head-title">{activeRightModule.title}</span>
                      )}
                      <button
                        type="button"
                        className="ws-panel-collapse ws-panel-collapse--right"
                        title={`向右折叠${activeRightModule.title}`}
                        aria-label={`向右折叠${activeRightModule.title}`}
                        onClick={() => setRightCollapsed(true)}
                      >
                        <ChevronIcon direction="right" />
                      </button>
                    </div>
                    <div className="ws-right-tab-body">
                      <Slot name={sidebarSlotName(activeRightModule.id)} className="ws-slot" />
                    </div>
                  </div>
                </Panel>
              </>
            )
          ) : controlCollapsed ? (
            <button
              type="button"
              className="ws-control-rail"
              style={{ width: RAIL_SIZE }}
              title="展开控制面板"
              aria-label="展开控制面板"
              onClick={() => setControlCollapsed(false)}
            >
              <span className="ws-control-rail-toggle" aria-hidden="true">
                <ChevronIcon direction="left" />
              </span>
              <span className="ws-control-rail-title">控制</span>
            </button>
          ) : (
            <>
              <Separator className="ws-separator" />
              <Panel
                id="control"
                className="ws-control-panel"
                defaultSize={controlSize}
                minSize={200}
                maxSize={420}
                groupResizeBehavior="preserve-pixel-size"
                onResize={(size) => saveControlSize(size.inPixels)}
              >
                <div className="ws-right-sidebar">
                  <div className="ws-right-tabs">
                    <span className="ws-panel-head-title ws-right-head-title">控制</span>
                    <button
                      type="button"
                      className="ws-panel-collapse ws-panel-collapse--right"
                      title="向右折叠控制面板"
                      aria-label="向右折叠控制面板"
                      onClick={() => setControlCollapsed(true)}
                    >
                      <ChevronIcon direction="right" />
                    </button>
                  </div>
                  <div className="ws-right-tab-body">
                    <ControlPanel
                      modules={enabled}
                      shell={shell}
                      onError={onError}
                    />
                  </div>
                </div>
              </Panel>
            </>
          )}
        </Group>
        {/* ModuleHost 挂在骨架之外，整栏折叠时各模块 Provider、工作区与状态栏保持挂载。 */}
        {enabled.map((module) => {
          const expanded = module.id === expandedId
          const sidebarProps: ModuleSidebarProps = {
            collapsed: !expanded,
            collapse: () => onExpandedChange(module.id, false),
            expand: () => onExpandedChange(module.id, true),
            dock: 'left',
          }
          return (
            <ModuleHost
              key={module.id}
              module={module}
              sidebarProps={sidebarProps}
              workspaceVisible={visibleIds.has(module.id)}
              statusVisible={expanded}
            />
          )
        })}
        {rightModules.map((mod) => (
          <ModuleHost
            key={mod.id}
            module={mod}
            sidebarProps={{
              collapsed: rightCollapsed || mod.id !== activeRightModule?.id,
              collapse: () => setRightCollapsed(true),
              expand: () => {
                setActiveRightId(mod.id)
                setRightCollapsed(false)
              },
              dock: 'right',
            }}
            workspaceVisible={Boolean(companionOpen && !view && mod.id === activeRightModule?.id)}
            statusVisible
          />
        ))}
      </div>
      <footer className="ws-statusbar" {...region('statusbar')}>
        <div className="ws-status-left">
          <StatusSegments modules={expandedModule ? [expandedModule] : []} selection={selection} />
        </div>
        {activeRightModule?.context.Status ? (
          <span className="ws-status-right-module">
            <Slot name={statusSlotName(activeRightModule.id)} />
          </span>
        ) : null}
        {status ? <span className="ws-status-extra">{status}</span> : null}
        <span className="ws-status-versions" title="启用模块的版本号">
          {allActiveModules.map((module) => `${module.id} ${module.version}`).join(' · ')}
        </span>
      </footer>
    </ShellProvider>
  )
}

function Shell({
  modules,
  rightModule,
  rightModules: rightModulesProp,
  views = [],
  profiles,
  title = 'Workspace',
  settings,
  onSettings,
  status,
  onError,
  storageKey,
}: Required<Pick<WorkspaceShellProps, 'storageKey'>> & WorkspaceShellProps) {
  const rightModules = useMemo(
    () => (rightModulesProp?.length ? rightModulesProp : rightModule ? [rightModule] : []),
    [rightModulesProp, rightModule],
  )
  const [activeRightId, setActiveRightId] = useState<string>(() => {
    const saved = window.localStorage.getItem(`${storageKey}:right:active`)
    if (saved && rightModules.some((m) => m.id === saved)) return saved
    return rightModules[0]?.id ?? ''
  })
  useEffect(() => {
    if (activeRightId) {
      window.localStorage.setItem(`${storageKey}:right:active`, activeRightId)
    }
  }, [storageKey, activeRightId])
  const activeRightModule =
    rightModules.find((m) => m.id === activeRightId) ?? rightModules[0]
  const reportError = useMemo(
    () => onError ?? ((error: unknown) => console.error(error)),
    [onError],
  )
  const moduleKey = modules.map((module) => module.id).join(',')
  /** 模块清单或宿主传入的 profile 变了才重算，避免每次渲染都建新数组。 */
  const activeProfiles = useMemo<WorkspaceProfile[]>(() => {
    if (profiles?.length) return profiles
    return [{ id: 'all', title: '全部', modules: moduleKey ? moduleKey.split(',') : [] }]
  }, [profiles, moduleKey])

  const [profileId, setProfileId] = useState<string | null>(() => {
    const saved = window.localStorage.getItem(`${storageKey}:profile`)
    return saved && activeProfiles.some((profile) => profile.id === saved) ? saved : null
  })
  // profile 可被界面编辑/删除，存下来的 id 可能已经失效；失效时退回第一个而不是留空选择器。
  const activeProfile =
    activeProfiles.find((profile) => profile.id === profileId) ?? activeProfiles[0]!

  useEffect(() => {
    if (profileId && !activeProfiles.some((profile) => profile.id === profileId)) {
      setProfileId(null)
      return
    }
    if (profileId) window.localStorage.setItem(`${storageKey}:profile`, profileId)
  }, [storageKey, profileId, activeProfiles])

  const surfaceStorageKey = `${storageKey}:${activeProfile.id}`
  // 侧边栏默认展开，可向左折叠成左缘竖条；控制面板与右侧辅助栏默认向右折叠成右缘竖条，各自持久化。
  const [sidebarCollapsed, setSidebarCollapsed] = useStoredCollapsed(
    `${surfaceStorageKey}:sidebar:collapsed`,
    false,
  )
  const [controlCollapsed, setControlCollapsed] = useStoredCollapsed(
    `${surfaceStorageKey}:control:collapsed`,
    true,
  )
  const [rightCollapsed, setRightCollapsed] = useStoredCollapsed(
    `${storageKey}:right:collapsed`,
    true,
  )
  const layoutMode = useLayoutMode()
  const rightPanelOpen = activeRightModule ? !rightCollapsed : !controlCollapsed
  const rightPanelTitle = activeRightModule ? activeRightModule.title : '控制面板'

  if (layoutMode === 'compact') {
    return (
      <SlotProvider>
        <MobileSurface
          key={`mobile:${activeProfile.id}:${storageKey}`}
          modules={modules}
          rightModules={rightModules}
          activeRightModule={activeRightModule}
          setActiveRightId={setActiveRightId}
          views={views}
          profile={activeProfile}
          title={title}
          settings={settings}
          onSettings={onSettings}
          profiles={activeProfiles}
          activeProfileId={activeProfile.id}
          onProfileChange={(nextId) => setProfileId(nextId)}
        />
      </SlotProvider>
    )
  }

  return (
    <div className="ws-shell">
      <header className="ws-titlebar">
        <button
          type="button"
          className={sidebarCollapsed ? 'ws-titlebar-toggle' : 'ws-titlebar-toggle is-active'}
          title={sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
          aria-label={sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
          aria-expanded={!sidebarCollapsed}
          onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
        >
          <PanelToggleIcon side="left" open={!sidebarCollapsed} />
        </button>
        <span className="ws-title">{title}</span>
        <div className="ws-titlebar-right">
          {activeProfiles.length >= 2 ? (
            <select
              className="ws-profile-select"
              value={activeProfile.id}
              aria-label="页面 profile"
              onChange={(event) => setProfileId(event.target.value)}
            >
              {activeProfiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.title}
                </option>
              ))}
            </select>
          ) : null}
          {settings ??
            (onSettings ? (
              <button type="button" className="ws-settings" onClick={onSettings}>
                设置
              </button>
            ) : null)}
          <button
            type="button"
            className={rightPanelOpen ? 'ws-titlebar-toggle is-active' : 'ws-titlebar-toggle'}
            title={rightPanelOpen ? `折叠${rightPanelTitle}` : `展开${rightPanelTitle}`}
            aria-label={rightPanelOpen ? `折叠${rightPanelTitle}` : `展开${rightPanelTitle}`}
            aria-expanded={rightPanelOpen}
            onClick={() =>
              activeRightModule
                ? setRightCollapsed(!rightCollapsed)
                : setControlCollapsed(!controlCollapsed)
            }
          >
            <PanelToggleIcon side="right" open={rightPanelOpen} />
          </button>
        </div>
      </header>
      <SlotProvider>
        <Surface
          key={`${activeProfile.id}:${storageKey}`}
          modules={modules}
          rightModules={rightModules}
          activeRightModule={activeRightModule}
          setActiveRightId={setActiveRightId}
          views={views}
          profile={activeProfile}
          storageKey={surfaceStorageKey}
          rootStorageKey={storageKey}
          sidebarCollapsed={sidebarCollapsed}
          setSidebarCollapsed={setSidebarCollapsed}
          controlCollapsed={controlCollapsed}
          rightCollapsed={rightCollapsed}
          setRightCollapsed={setRightCollapsed}
          setControlCollapsed={setControlCollapsed}
          status={status}
          onError={reportError}
        />
      </SlotProvider>
    </div>
  )
}

export function WorkspaceShell(props: WorkspaceShellProps) {
  const { storageKey = 'ursi.workspace-shell' } = props
  return (
    <WorkspaceProvider>
      <Shell {...props} storageKey={storageKey} />
    </WorkspaceProvider>
  )
}
