import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  ModuleSidebarProps,
  Selection,
  ShellHandle,
  WorkspaceModule,
  WorkspaceProfile,
  WorkspaceView,
} from './contracts'
import { ShellProvider, useWorkspace } from './context'
import { ChevronIcon } from './icons'
import { useVisualViewport } from './layout'
import {
  ModuleHost,
  Slot,
  sidebarSlotName,
  workspaceSlotName,
} from './slots'

interface MobileSurfaceProps {
  modules: WorkspaceModule[]
  rightModules: WorkspaceModule[]
  activeRightModule: WorkspaceModule | undefined
  setActiveRightId: (id: string) => void
  views: WorkspaceView[]
  profile: WorkspaceProfile
  title: string
  settings?: ReactNode
  onSettings?: () => void
  profiles: WorkspaceProfile[]
  activeProfileId: string
  onProfileChange: (id: string) => void
}

function findView(views: WorkspaceView[], selection: Selection | null): WorkspaceView | null {
  if (!selection) return null
  return views.find((view) => view.kind === selection.kind) ?? null
}

/**
 * 移动端外壳：单列焦点舞台 + 两级下钻（列表 / 详情）+ 底部固定导航栏。
 * 所有模块保持与桌面端完全一致的契约与 keepMounted 保活语义，切换 tab 不触发终端重连。
 */
export function MobileSurface({
  modules,
  rightModules,
  activeRightModule,
  setActiveRightId,
  views,
  profile,
  title,
  settings,
  onSettings,
  profiles,
  activeProfileId,
  onProfileChange,
}: MobileSurfaceProps) {
  const { selection, select, companionOpen, setCompanionOpen } = useWorkspace()
  const enabled = useMemo(
    () =>
      profile.modules
        .map((id) => modules.find((module) => module.id === id))
        .filter((module): module is WorkspaceModule => Boolean(module)),
    [modules, profile.modules],
  )
  const navModules = useMemo(() => [...enabled, ...rightModules], [enabled, rightModules])

  const [activeId, setActiveId] = useState<string>(() => {
    const declared = enabled.find((module) => module.defaultExpanded)
    return declared?.id ?? navModules[0]?.id ?? ''
  })
  const [pane, setPane] = useState<'list' | 'detail'>('list')
  const [moreOpen, setMoreOpen] = useState(false)

  useEffect(() => {
    if (!navModules.some((module) => module.id === activeId)) {
      const declared = enabled.find((module) => module.defaultExpanded)
      setActiveId(declared?.id ?? navModules[0]?.id ?? '')
      setPane('list')
    }
  }, [navModules, enabled, activeId])

  const activeModule = navModules.find((module) => module.id === activeId) ?? navModules[0] ?? null
  const isRightActive = Boolean(activeModule && rightModules.some((m) => m.id === activeModule.id))
  const view = findView(views, selection)
  const View = view?.Component

  // 当模块内部发起新的 selection 或打开伴随文件预览时，自动下钻到详情视图。
  const prevSelectionKeyRef = useRef<string | null>(
    selection ? `${selection.kind}:${selection.id}` : null,
  )
  useEffect(() => {
    const nextKey = selection ? `${selection.kind}:${selection.id}` : null
    if (selection && nextKey && nextKey !== prevSelectionKeyRef.current) {
      if (findView(views, selection)) {
        setPane('detail')
      } else {
        const owner = navModules.find((m) => m.context.kind === selection.kind)
        if (owner) {
          setActiveId(owner.id)
          if (rightModules.some((r) => r.id === owner.id)) setActiveRightId(owner.id)
        }
        setPane('detail')
      }
    }
    prevSelectionKeyRef.current = nextKey
  }, [selection, views, navModules, rightModules, setActiveRightId])

  const prevCompanionRef = useRef(companionOpen)
  useEffect(() => {
    if (companionOpen && !prevCompanionRef.current && activeRightModule) {
      setActiveId(activeRightModule.id)
      setActiveRightId(activeRightModule.id)
      setPane('detail')
    }
    prevCompanionRef.current = companionOpen
  }, [companionOpen, activeRightModule, setActiveRightId])

  const shell = useMemo<ShellHandle>(() => {
    const enabledIds = new Set(navModules.map((module) => module.id))
    const viewKinds = new Set(views.map((item) => item.kind))
    return {
      enabled: (moduleId) => enabledIds.has(moduleId),
      reveal: (moduleId) => {
        if (!enabledIds.has(moduleId)) {
          throw new Error(`模块 ${moduleId} 未在当前 profile 中启用`)
        }
        if (rightModules.some((right) => right.id === moduleId)) {
          setActiveRightId(moduleId)
        }
        setActiveId(moduleId)
        setPane('list')
        if (selection && viewKinds.has(selection.kind)) select(null)
      },
    }
  }, [navModules, rightModules, views, selection, select, setActiveRightId])

  const handleTabClick = useCallback(
    (module: WorkspaceModule) => {
      setMoreOpen(false)
      if (view) select(null)
      if (rightModules.some((r) => r.id === module.id)) {
        setActiveRightId(module.id)
      }
      if (module.id === activeId) {
        setPane((prev) => (prev === 'detail' ? 'list' : 'detail'))
      } else {
        setActiveId(module.id)
        setPane('list')
      }
    },
    [activeId, view, select, rightModules, setActiveRightId],
  )

  const handleBack = useCallback(() => {
    if (view) {
      select(null)
      setPane('list')
      return
    }
    if (isRightActive && companionOpen) {
      setCompanionOpen(false)
    }
    setPane('list')
  }, [view, select, isRightActive, companionOpen, setCompanionOpen])

  const { style: viewportStyle, keyboardOpen } = useVisualViewport(true)
  const showingDetail = Boolean(view || pane === 'detail')
  const headerTitle = view
    ? (view.summary?.(selection!) ?? title)
    : activeModule?.title ?? title

  const keepMountedList = useMemo(
    () => navModules.filter((m) => m.keepMounted),
    [navModules],
  )

  return (
    <ShellProvider shell={shell}>
      <div
        className={[
          'ws-mobile-shell',
          showingDetail ? 'is-detail' : 'is-list',
          keyboardOpen ? 'is-keyboard-open' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={viewportStyle}
      >
        {/* 软键盘唤起时自动收起顶部导航栏，把最大纵向空间让给具体工作区（终端/输入框）。 */}
        {!keyboardOpen ? (
          <header className="ws-mobile-header">
            {showingDetail ? (
              <button
                type="button"
                className="ws-mobile-back"
                onClick={handleBack}
                aria-label="返回列表"
              >
                <ChevronIcon direction="left" />
                <span>返回</span>
              </button>
            ) : (
              <span className="ws-mobile-title ws-mobile-title--left">{headerTitle}</span>
            )}
            {showingDetail ? <span className="ws-mobile-title ws-mobile-title--compact">{headerTitle}</span> : null}
            <div className="ws-mobile-header-actions">
              {!showingDetail && activeModule ? (
                <button
                  type="button"
                  className="ws-mobile-icon-btn"
                  onClick={() => setPane('detail')}
                  aria-label={`进入${activeModule.title}工作区`}
                >
                  打开
                </button>
              ) : null}
              <button
                type="button"
                className={moreOpen ? 'ws-mobile-icon-btn is-active' : 'ws-mobile-icon-btn'}
                onClick={() => setMoreOpen((prev) => !prev)}
                aria-label="更多选项"
                aria-expanded={moreOpen}
              >
                ⋯
              </button>
            </div>
          </header>
        ) : null}

        <main className="ws-mobile-stage">
          {/* 列表层（各模块 sidebar slot），切到详情时隐藏但保持挂载。 */}
          {navModules.map((module) => {
            const visible = !showingDetail && activeModule?.id === module.id
            return (
              <section
                key={`list:${module.id}`}
                className={visible ? 'ws-mobile-layer is-active' : 'ws-mobile-layer is-hidden'}
                aria-hidden={!visible || undefined}
                inert={!visible || undefined}
              >
                <Slot name={sidebarSlotName(module.id)} className="ws-slot" />
              </section>
            )
          })}

          {/* keepMounted 详情工作区（如终端），跨 tab/list 切换永远保活不重连。 */}
          {keepMountedList.map((module) => {
            const visible = showingDetail && !view && activeModule?.id === module.id
            return (
              <section
                key={`ws:${module.id}`}
                className={visible ? 'ws-mobile-layer is-active' : 'ws-mobile-layer is-hidden'}
                aria-hidden={!visible || undefined}
                inert={!visible || undefined}
              >
                <Slot name={workspaceSlotName(module.id)} className="ws-slot" />
              </section>
            )
          })}

          {/* 非 keepMounted 模块详情层。 */}
          {showingDetail && !view && activeModule && !activeModule.keepMounted ? (
            <section className="ws-mobile-layer is-active">
              <Slot name={workspaceSlotName(activeModule.id)} className="ws-slot" />
            </section>
          ) : null}

          {/* 宿主页面（Profiles / Registry）。 */}
          {View && selection ? (
            <section className="ws-mobile-layer is-active">
              <View selection={selection} />
            </section>
          ) : null}
        </main>

        {/* 更多面板（profile 切换与设置）。 */}
        {moreOpen ? (
          <div
            className="ws-mobile-sheet-backdrop"
            onClick={(event) => {
              if (event.target === event.currentTarget) setMoreOpen(false)
            }}
          >
            <div className="ws-mobile-sheet" role="dialog" aria-label="更多设置">
              <div className="ws-mobile-sheet-handle" aria-hidden="true" />
              {profiles.length >= 2 ? (
                <div className="ws-mobile-sheet-group">
                  <div className="ws-mobile-sheet-label">工作区 Profile</div>
                  <div className="ws-mobile-profile-list">
                    {profiles.map((item) => {
                      const active = item.id === activeProfileId
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={active ? 'ws-mobile-profile-btn is-active' : 'ws-mobile-profile-btn'}
                          onClick={() => {
                            onProfileChange(item.id)
                            setMoreOpen(false)
                          }}
                        >
                          {item.title}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ) : null}
              <div className="ws-mobile-sheet-group">
                {settings ??
                  (onSettings ? (
                    <button
                      type="button"
                      className="ws-mobile-sheet-action"
                      onClick={() => {
                        setMoreOpen(false)
                        onSettings()
                      }}
                    >
                      设置
                    </button>
                  ) : null)}
              </div>
              <button
                type="button"
                className="ws-mobile-sheet-cancel"
                onClick={() => setMoreOpen(false)}
              >
                关闭
              </button>
            </div>
          </div>
        ) : null}

        {!keyboardOpen ? (
          <nav className="ws-mobile-tabbar" aria-label="模块导航">
            {navModules.map((module) => {
              const active = !view && activeModule?.id === module.id
              return (
                <button
                  key={module.id}
                  type="button"
                  className={active ? 'ws-mobile-tab is-active' : 'ws-mobile-tab'}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => handleTabClick(module)}
                >
                  <span className="ws-mobile-tab-title">{module.title}</span>
                </button>
              )
            })}
          </nav>
        ) : null}

        {/* 所有模块 Provider 始终挂载在骨架之外。 */}
        {navModules.map((module) => {
          const isRight = rightModules.some((r) => r.id === module.id)
          const sidebarProps: ModuleSidebarProps = {
            collapsed: false,
            collapse: () => setPane('detail'),
            expand: () => {
              setActiveId(module.id)
              if (isRight) setActiveRightId(module.id)
              setPane('list')
            },
            dock: isRight ? 'right' : 'left',
          }
          const workspaceVisible = showingDetail && !view && activeModule?.id === module.id
          return (
            <ModuleHost
              key={module.id}
              module={module}
              sidebarProps={sidebarProps}
              workspaceVisible={workspaceVisible}
              statusVisible={activeModule?.id === module.id}
            />
          )
        })}
      </div>
    </ShellProvider>
  )
}
