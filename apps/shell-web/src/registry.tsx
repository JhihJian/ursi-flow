import type { WorkspaceModule, WorkspaceProfile, WorkspaceView } from '@ursi/workspace-shell'
import { ProfilesEditor, createProfilesStore, useProfiles, useWorkspace } from '@ursi/workspace-shell'
import { region } from '@demand/react'
import { createTodoModule } from '@ursi/todo-web/module'
import { createFsModule } from '@ursi/fs-web/module'
import { createPaneModule } from '@ursi/pane-web/module'
import { createWorklogModule } from '@ursi/worklog-web/module'
import '@ursi/sidebar/style.css'
import '@ursi/fs-web/module.css'
import '@ursi/pane-web/module.css'
import '@ursi/worklog-web/module.css'

/**
 * 组合根：整个应用唯一允许出现宿主胶水代码的地方。
 * 模块清单、模块 options 注入、不占侧边栏的宿主页面都在这里显式声明；
 * profile 只决定启用哪些模块以及顺序，布局骨架由外壳固定。
 */
export interface ShellRegistry {
  modules: WorkspaceModule[]
  rightModule: WorkspaceModule
  rightModules: WorkspaceModule[]
  views: WorkspaceView[]
  profiles: WorkspaceProfile[]
}

/** profile 配置页：定义有哪些 profile、每个启用哪些模块。 */
export const PROFILES = { kind: 'app.profiles', id: 'profiles' } as const

/** 注册信息页同上。 */
export const REGISTRY = { kind: 'app.registry', id: 'registry' } as const

/**
 * 宿主与外壳共用的存储前缀：激活的 profile、各 profile 的展开状态、自定义 profile 都在它下面。
 * v4：fs-web 迁至右侧常驻边栏，工作 profile 左侧只留 todo / tmux-web / pi。
 */
export const STORAGE_KEY = 'ursi.workspace.v4'

/** 模块来源标注：包名或仓库内路径。id 撞上未登记来源时显式报错。 */
const SOURCES: Record<string, string> = {
  'todo': '@ursi/todo-web/module',
  'fs-web': '@ursi/fs-web/module',
  'pane-web': '@ursi/pane-web/module',
  'worklog-web': '@ursi/worklog-web/module',
}

function BackToWorkspaceButton() {
  const { select } = useWorkspace()
  return (
    <button type="button" className="ws-profiles-button" onClick={() => select(null)}>
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path
          d="M7.75 2.5L4.25 6L7.75 9.5"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="square"
          strokeLinejoin="miter"
        />
      </svg>
      返回工作区
    </button>
  )
}

/** 注册信息从活的 modules 数组派生，不另存一份手工清单，避免漂移。 */
function RegistryView({
  modules,
  rightModules,
  profiles,
  wires,
}: {
  modules: WorkspaceModule[]
  rightModules?: WorkspaceModule[]
  profiles: WorkspaceProfile[]
  wires: Array<{ from: string; to: string; capability: string }>
}) {
  const rightIds = new Set((rightModules ?? []).map((m) => m.id))
  const allModules = rightModules?.length ? [...modules, ...rightModules] : modules
  return (
    <div className="app-page" {...region('registry')}>
      <div className="app-page-inner">
        <div className="app-page-head">
          <h2 className="app-page-title">Registry</h2>
          <div className="app-page-actions">
            <BackToWorkspaceButton />
          </div>
        </div>
        <p className="app-page-hint">
          组合根登记的模块。profile 只决定左侧启用哪些模块与顺序；右侧辅助模块跨 profile 常驻可用。
        </p>

        <h3 className="app-page-section-title">跨模块依赖 · {wires.length}</h3>
        {wires.map((wire) => (
          <div key={`${wire.from}:${wire.to}`} className="app-registry-item">
            <div className="app-registry-head">
              <span className="app-registry-title">
                {wire.from} → {wire.to}
              </span>
              <span className="app-registry-id">injected commands</span>
            </div>
            <dl className="app-registry-row">
              <dt>capability</dt>
              <dd>{wire.capability}</dd>
            </dl>
          </div>
        ))}

        <h3 className="app-page-section-title">已登记模块 · {allModules.length}</h3>
        {allModules.map((module) => {
          const isRight = rightIds.has(module.id)
          const enabledIn = isRight
            ? '全部（右侧常驻）'
            : profiles
                .filter((profile) => profile.modules.includes(module.id))
                .map((profile) => profile.title)
                .join('、')
          return (
            <div key={module.id} className="app-registry-item">
              <div className="app-registry-head">
                <span className="app-registry-title">{module.title}</span>
                <span className="app-registry-id">
                  {module.id} · v{module.version}
                </span>
              </div>
              <dl className="app-registry-row">
                <dt>source</dt>
                <dd>{SOURCES[module.id] ?? '未登记来源'}</dd>
              </dl>
              <dl className="app-registry-row">
                <dt>selection</dt>
                <dd>{module.context.kind ?? '-'}</dd>
              </dl>
              <dl className="app-registry-row">
                <dt>statusbar</dt>
                <dd>{module.context.Status ? '组件' : module.context.summary ? '摘要' : '-'}</dd>
              </dl>
              <dl className="app-registry-row">
                <dt>sidebar</dt>
                <dd>
                  {isRight ? '右侧常驻 · ' : `折叠条 ${module.collapsedSidebarSize ?? 32}px · `}
                  最小宽度 {module.minSidebarSize ?? 200}px ·
                  默认{module.defaultExpanded ? '展开' : '折叠'} · 工作区
                  {isRight ? '伴随分屏/独显' : module.keepMounted ? '常驻' : '折叠即卸载'}
                </dd>
              </dl>
              <dl className="app-registry-row">
                <dt>actions</dt>
                <dd>
                  {module.actions?.length
                    ? module.actions.map((action) => action.label).join('、')
                    : '-'}
                </dd>
              </dl>
              <dl className="app-registry-row">
                <dt>profiles</dt>
                <dd>{enabledIn || '-'}</dd>
              </dl>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** 开发期校验：模块 id 与 context.kind 全局唯一。 */
function assertRegistry(modules: WorkspaceModule[], views: WorkspaceView[]): void {
  const ids = new Set<string>()
  for (const module of modules) {
    if (ids.has(module.id)) throw new Error(`[shell-web] 模块 id 重复: ${module.id}`)
    ids.add(module.id)
    if (!SOURCES[module.id]) throw new Error(`[shell-web] 模块 ${module.id} 未登记来源`)
  }
  const kinds = new Set<string>()
  for (const view of views) {
    if (kinds.has(view.kind)) throw new Error(`[shell-web] 页面 kind 重复: ${view.kind}`)
    kinds.add(view.kind)
  }
  for (const module of modules) {
    const kind = module.context.kind
    if (!kind) continue
    if (kinds.has(kind)) throw new Error(`[shell-web] context.kind 重复: ${kind}`)
    kinds.add(kind)
  }
}

/**
 * 组合根是唯一同时看见多个模块的地方，跨模块的边在这里显式接线：
 * 用 import 连边，删掉文件模块会直接编译失败，不留运行期才发现的悬空调用。
 */
const files = createFsModule({
  apiBaseUrl: '/api/fs-web',
})

const todoModule = createTodoModule({
  openRootInFiles: files.commands.openRoot,
  host: {
    listDir: files.commands.browse,
    createDir: files.commands.createDir,
    devices: files.commands.listDevices,
    deviceCommandOf: (device) => files.commands.deviceCommandOf(device),
    syncFilesLocation: files.commands.syncLocation,
    openInFiles: files.commands.openLocation,
  },
})

const paneModule = createPaneModule({
  apiBaseUrl: '/api/pane',
  host: {
    listDir: files.commands.browse,
    createDir: files.commands.createDir,
    devices: files.commands.listDevices,
    getSelectedLocation: files.commands.getSelectedLocation,
    openInFiles: files.commands.openLocation,
  },
})

const worklogModule = createWorklogModule({
  apiBaseUrl: '/api/worklog',
})

/** 工厂在模块级只调一次，保持组件引用稳定，避免宿主重渲染时重挂模块内部状态。 */
const MODULES: WorkspaceModule[] = [
  worklogModule,
  todoModule,
  paneModule,
]

/** fs-web 作为工作台基础能力停靠在右侧常驻边栏，使用不同 App 与 profile 时都可按需切换展开。 */
const RIGHT_MODULE: WorkspaceModule = files
const RIGHT_MODULES: WorkspaceModule[] = [files]

/** 跨模块依赖的说明，Registry 页直接展示，避免边藏在代码里。 */
const WIRES: Array<{ from: string; to: string; capability: string }> = [
  {
    from: 'todo',
    to: 'fs-web',
    capability:
      'openRootInFiles → fs.commands.openRoot；host.listDir → fs.commands.browse；host.createDir → fs.commands.createDir；host.devices → fs.commands.listDevices；host.syncFilesLocation → fs.commands.syncLocation；host.openInFiles → fs.commands.openLocation',
  },
  {
    from: 'pane-web',
    to: 'fs-web',
    capability:
      'host.listDir → fs.commands.browse；host.createDir → fs.commands.createDir；host.devices → fs.commands.listDevices；host.getSelectedLocation → fs.commands.getSelectedLocation；host.openInFiles → fs.commands.openLocation',
  },
]

/**
 * 页面 profile：只声明左侧启用模块与顺序；fs-web 停靠在右侧常驻边栏，不占左侧手风琴。
 * 工作 profile 是日常入口，装 todo 与 pane-web；Agents 留独立 profile。
 */
const DEFAULT_PROFILES: WorkspaceProfile[] = [
  { id: 'work', title: '工作', modules: ['worklog-web', 'todo', 'pane-web'] },
  { id: 'agents', title: 'Agents', modules: ['pane-web'] },
]

/** profile 配置存在这里；编辑页与外壳读同一份快照，改配置不会重建编辑组件本身。 */
const PROFILES_STORE = createProfilesStore({ storageKey: STORAGE_KEY, defaults: DEFAULT_PROFILES })

function ProfilesPage() {
  return <ProfilesEditor modules={MODULES} store={PROFILES_STORE} />
}

/** 注册信息从活的 modules 与 profile 快照派生，不另存一份手工清单，避免漂移。 */
function RegistryPage() {
  const profiles = useProfiles(PROFILES_STORE)
  return <RegistryView modules={MODULES} rightModules={RIGHT_MODULES} profiles={profiles} wires={WIRES} />
}

/** 宿主页面在模块级登记，组件引用稳定；改 profile 不会让当前页面被重挂。 */
const VIEWS: WorkspaceView[] = [
  { kind: PROFILES.kind, summary: () => 'Profiles', Component: ProfilesPage },
  { kind: REGISTRY.kind, summary: () => 'Registry', Component: RegistryPage },
]

/** 组合根装配：模块与页面只建一次，profile 编辑与切换由外壳负责。 */
export function useShellRegistry(): ShellRegistry {
  const profiles = useProfiles(PROFILES_STORE)
  if (import.meta.env.DEV) assertRegistry([...MODULES, ...RIGHT_MODULES], VIEWS)
  return { modules: MODULES, rightModule: RIGHT_MODULE, rightModules: RIGHT_MODULES, views: VIEWS, profiles }
}
