import type { WorkspaceModule, WorkspaceProfile, WorkspaceView } from '@ursi/workspace-shell'
import { ProfilesEditor, createProfilesStore, useProfiles, useWorkspace } from '@ursi/workspace-shell'
import { region } from '@demand/react'
import { createTodoModule } from '@ursi/todo-web/module'
import { createFlowModule } from '@ursi/flow-web/module'
import { createFsModule } from '@ursi/fs-web/module'
import { createTmuxModule } from '@ursi/tmux-web/module'
import { createSandboxModule } from '@ursi/sandbox-web/module'
import { createPiModule } from '@ursi/pi-web/module'
import { createAgyModule } from '@ursi/agy-web/module'
import { createKbModule } from '@ursi/kb-web/module'
import { createReviewModule } from '@ursi/review-web/module'
import { createRouterModule } from '@ursi/router-web/module'
import { createTriggerModule } from '@ursi/trigger-web/module'
import { createAgentModule } from '@ursi/agent-web/module'
import { createCrossingModule } from '@ursi/crossing-web/module'
import {
  buildEntityUri,
  invokeItemAction,
  invokeObjectAction,
  tryParseEntityUri,
  type EntityUri,
} from '@ursi/entity'
import '@ursi/sidebar/style.css'
import '@ursi/crossing-web/module.css'
import '@ursi/fs-web/module.css'
import '@ursi/tmux-web/module.css'
import '@ursi/sandbox-web/module.css'
import '@ursi/pi-web/module.css'
import '@ursi/agy-web/module.css'
import '@ursi/kb-web/module.css'
import '@ursi/router-web/module.css'
import '@ursi/trigger-web/module.css'
import '@ursi/review-web/module.css'
import '@ursi/agent-web/module.css'
import '@ursi/flow-web/styles.css'
// 轨迹组件库的样式是全局前缀类（dsw- / trajectory-*），在这里引一次即可。
import 'pi-agent-trajectory-viewer/style.css'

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
  'tmux-web': '@ursi/tmux-web/module',
  'sandbox': '@ursi/sandbox-web/module',
  'flow': '@ursi/flow-web/module',
  'pi': '@ursi/pi-web/module',
  'agy': '@ursi/agy-web/module',
  'kb': '@ursi/kb-web/module',
  'router': '@ursi/router-web/module',
  'trigger': '@ursi/trigger-web/module',
  'review-web': '@ursi/review-web/module',
  'agent-web': '@ursi/agent-web/module',
  'crossing-web': '@ursi/crossing-web/module',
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
/**
 * tmux-web 与 fs-web 双向注入：
 * - fs-web 的「在此打开终端」调 tmux.commands.openTerminal
 * - tmux-web 的终端 cwd 同步与路径链接跳转调 files.commands.syncLocation / openLocation
 * 设备清单归 fs-web，终端归 tmux-web。
 */
let syncFilesLocation:
  | ((target: { uri: string; source?: string; label?: string } | null) => void)
  | undefined
let openInFiles:
  | ((target: { uri: string; source?: string; label?: string; filePath?: string }) => Promise<void>)
  | undefined
let getFilesSelectedLocation: (() => string | null) | undefined

const tmux = createTmuxModule({
  apiBaseUrl: '/api/tmux-web',
  host: {
    syncFilesLocation: (target) => syncFilesLocation?.(target),
    openInFiles: (target) => openInFiles?.(target) ?? Promise.resolve(),
    getSelectedLocation: () => getFilesSelectedLocation?.() ?? null,
  },
})

/**
 * fs 自己列设备清单（选目录器用），终端由 tmux-web 提供（目录右键用）。
 * fs 不 import tmux-web，只接一个函数；tmux-web 被移除时这里编译失败。
 */
const files = createFsModule({
  apiBaseUrl: '/api/fs-web',
  host: { openTerminal: tmux.commands.openTerminal },
})

syncFilesLocation = files.commands.syncLocation
openInFiles = files.commands.openLocation
getFilesSelectedLocation = files.commands.getSelectedLocation

/** Pi Web 是一个模块：配置、对话、会话共用同一份 home 与会话实体。 */
// pi 的选 home 目录也走 fs 的 browse：仓库里只有这一份浏览实现，pi 自己的路由已删。
// pi 进程仍只在本机跑，DirCompleter 选中 ssh 位置时 pi 侧会拒绝。
const piModule = createPiModule({
  apiBaseUrl: '/api/pi',
  storageKey: 'ursi.pi',
  host: {
    listDir: files.commands.browse,
    createDir: files.commands.createDir,
    devices: files.commands.listDevices,
    deviceCommandOf: (device) => files.commands.deviceCommandOf(device),
    openInFiles: files.commands.openLocation,
    getSelectedLocation: files.commands.getSelectedLocation,
    subscribeSelectedLocation: files.commands.subscribeSelectedLocation,
  },
})

const agyModule = createAgyModule({
  apiBaseUrl: '/api/agy',
  storageKey: 'ursi.agy',
  host: {
    openInFiles: files.commands.openLocation,
    getSelectedLocation: files.commands.getSelectedLocation,
    subscribeSelectedLocation: files.commands.subscribeSelectedLocation,
  },
})

const agentModule = createAgentModule({
  piApiBaseUrl: '/api/pi',
  agyApiBaseUrl: '/api/agy',
  host: {
    openPiSession: piModule.commands.openSession,
    openAgySession: agyModule.commands.openSession,
    promptAgy: agyModule.commands.prompt,
    promptPi: piModule.commands.prompt,
    openInFiles: files.commands.openLocation,
    openTerminal: tmux.commands.openTerminal,
  },
})

const kbModule = createKbModule({
  apiBaseUrl: '/api/kb-web',
  storageKey: 'ursi.kb',
  host: {
    listDir: files.commands.browse,
    createDir: files.commands.createDir,
    openInFiles: files.commands.openLocation,
    dispatchAgent: agentModule.commands.dispatch,
  },
})

let routeTaskFromTodo:
  | ((target: {
      taskId: string
      title: string
      log?: string
      tags?: string[]
      priority?: 'high' | 'medium' | 'low'
      projectId?: string | null
      projectName?: string | null
      locationUri?: string | null
    }) => Promise<{ ticketId: string }>)
  | undefined

const todoModule = createTodoModule({
  openRootInFiles: files.commands.openRoot,
  host: {
    listDir: files.commands.browse,
    createDir: files.commands.createDir,
    devices: files.commands.listDevices,
    deviceCommandOf: (device) => files.commands.deviceCommandOf(device),
    openTerminal: tmux.commands.openTerminal,
    syncFilesLocation: files.commands.syncLocation,
    openInFiles: files.commands.openLocation,
    routeTask: (target) => {
      if (!routeTaskFromTodo) throw new Error('Router 模块尚未初始化')
      return routeTaskFromTodo(target)
    },
  },
})

const routerModule = createRouterModule({
  apiBaseUrl: '/api/router-web',
  storageKey: 'ursi.router',
  executors: [
    { id: 'agy', label: 'Agy Agent' },
    { id: 'pi', label: 'Pi Agent' },
  ],
  host: {
    contextProvider: async (query, caller) => {
      const res = caller
        ? (
            await invokeItemAction({
              action: kbModule.commands.query,
              input: { caller, query, limit: 6 },
              verb: 'query',
              saveRelation: routerModule.commands.saveRelation,
            })
          ).data
        : await kbModule.commands.search({ query, limit: 6 })
      return res.snippets.map((s) => ({
        id: s.ref,
        title: s.title,
        content: s.content,
        source: s.path,
      }))
    },
    executor: async (req) => {
      const target = req.executorId === 'pi' ? 'pi' : 'agy'
      if (req.caller) {
        const receipt = await invokeItemAction({
          action: target === 'pi' ? piModule.commands.entityPrompt : agyModule.commands.entityPrompt,
          input: { caller: req.caller, instruct: req.instruction },
          verb: 'prompt',
          saveRelation: routerModule.commands.saveRelation,
        })
        return {
          runId: `${target}:${receipt.data.sessionId}`,
          output: receipt.data.answer ?? '',
        }
      }
      const res = await agentModule.commands.dispatch({
        target,
        instruct: req.instruction,
        wait: true,
      })
      return {
        runId: `${res.target}:${res.sessionId}`,
        output: res.answer ?? '',
      }
    },
    onTicketClosed: async (ticket) => {
      const ticketUri = buildEntityUri({
        app: 'router',
        entityType: 'object',
        kind: 'ticket',
        localId: ticket.id,
      })
      const resolved = await todoModule.entityProvider.resolve([ticketUri]).catch(() => null)
      const rel = resolved?.relations.find(
        (r) => r.to === ticketUri && r.verb === 'submit' && r.from.startsWith('entity://todo/object/task/'),
      )
      const parsedTask = rel ? tryParseEntityUri(rel.from) : null
      if (!parsedTask || parsedTask.app !== 'todo') return
      await todoModule.commands.updateTaskOutcome({
        taskId: parsedTask.localId,
        status: ticket.resolution === 'delivered' ? 'done' : 'blocked',
        logAppend: `[Router ${ticket.id}] ${ticket.resolutionReason ?? ''}`,
        resultAppend: ticket.resolution === 'delivered' ? ticket.output : undefined,
        blockedReason: ticket.resolution === 'rejected' ? (ticket.resolutionReason ?? undefined) : undefined,
      })
    },
  },
})

routeTaskFromTodo = async (target) => {
  const briefParts = [
    target.log?.trim(),
    target.projectName ? `项目: ${target.projectName}` : '',
    target.locationUri ? `位置: ${target.locationUri}` : '',
  ].filter(Boolean)
  const caller = buildEntityUri({
    app: 'todo',
    entityType: 'object',
    kind: 'task',
    localId: target.taskId,
  })
  const receipt = await invokeObjectAction({
    action: routerModule.commands.entitySubmit,
    input: {
      caller,
      title: target.title,
      brief: briefParts.join('\n') || target.title,
      tags: target.tags,
      source: 'todo',
    },
    verb: 'submit',
    saveRelation: todoModule.commands.saveRelation,
  })
  return { ticketId: receipt.data?.ticketId ?? '' }
}

const triggerModule = createTriggerModule({
  storageKey: 'ursi.trigger',
  host: {
    enqueueTodoTask: todoModule.commands.enqueueTask,
    openTodoTask: todoModule.commands.openTaskById,
    routeTrigger: async (input) => {
      if (input.todoTaskId) {
        const caller = buildEntityUri({
          app: 'todo',
          entityType: 'object',
          kind: 'task',
          localId: input.todoTaskId,
        })
        const receipt = await invokeObjectAction({
          action: routerModule.commands.entitySubmit,
          input: {
            caller,
            title: input.title,
            brief: input.rawBody || input.title,
            tags: input.tags,
            source: 'trigger',
          },
          verb: 'submit',
          saveRelation: todoModule.commands.saveRelation,
        })
        return { ticketId: receipt.data?.ticketId ?? '' }
      }
      return routerModule.commands.submit({
        title: input.title,
        brief: input.rawBody || input.title,
        tags: input.tags,
        source: 'trigger',
      })
    },
    listDir: files.commands.browse,
    createDir: files.commands.createDir,
    devices: files.commands.listDevices,
    deviceCommandOf: (device) => files.commands.deviceCommandOf(device),
  },
})

const flowModule = createFlowModule({
  apiBaseUrl: '/api/flow-web',
  openRootInFiles: files.commands.openRoot,
  host: { listDir: files.commands.browse, createDir: files.commands.createDir },
})

const crossingModule = createCrossingModule({
  storageKey: 'ursi.crossing',
  providers: {
    todo: todoModule.entityProvider,
    trigger: triggerModule.entityProvider,
    router: routerModule.entityProvider,
    kb: kbModule.entityProvider,
    agy: agyModule.entityProvider,
    pi: piModule.entityProvider,
    flow: flowModule.entityProvider,
  },
  resolveSelectionUri: (sel): EntityUri | null => {
    if (!sel) return null
    if (sel.kind === 'todo.task') {
      return buildEntityUri({ app: 'todo', entityType: 'object', kind: 'task', localId: sel.id })
    }
    if (sel.kind === 'trigger.item') {
      return buildEntityUri({ app: 'trigger', entityType: 'object', kind: 'issue', localId: sel.id })
    }
    if (sel.kind === 'router.ticket') {
      return buildEntityUri({ app: 'router', entityType: 'object', kind: 'ticket', localId: sel.id })
    }
    if (sel.kind === 'agy.session') {
      return buildEntityUri({ app: 'agy', entityType: 'object', kind: 'session', localId: sel.id })
    }
    if (sel.kind === 'flow.run') {
      return buildEntityUri({ app: 'flow', entityType: 'object', kind: 'run', localId: sel.id })
    }
    if (sel.kind === 'kb.entry' && sel.id.startsWith('draft:')) {
      return buildEntityUri({
        app: 'kb',
        entityType: 'object',
        kind: 'proposal',
        localId: sel.id.slice('draft:'.length),
      })
    }
    return null
  },
  onNavigateEntity: async (uri, shell) => {
    const parsed = tryParseEntityUri(uri)
    if (!parsed) return
    if (parsed.app === 'todo' && parsed.kind === 'task') {
      if (shell?.enabled('todo')) shell.reveal('todo')
      await todoModule.commands.openTaskById({ taskId: parsed.localId })
    } else if (parsed.app === 'trigger' && parsed.kind === 'issue') {
      if (shell?.enabled('trigger')) shell.reveal('trigger')
      triggerModule.commands.openItem({ id: parsed.localId })
    } else if (parsed.app === 'router' && parsed.kind === 'ticket') {
      if (shell?.enabled('router')) shell.reveal('router')
      routerModule.commands.openTicket({ ticketId: parsed.localId })
    } else if (parsed.app === 'agy' && parsed.kind === 'session') {
      if (shell?.enabled('agy')) shell.reveal('agy')
      agyModule.commands.openSession({ sessionId: parsed.localId })
    } else if (parsed.app === 'pi' && parsed.kind === 'session') {
      if (shell?.enabled('pi')) shell.reveal('pi')
      piModule.commands.openSession({ sessionId: parsed.localId })
    } else if (parsed.app === 'kb' && parsed.kind === 'proposal') {
      if (shell?.enabled('kb')) shell.reveal('kb')
      kbModule.commands.openCard({ id: `draft:${parsed.localId}` })
    } else if (parsed.app === 'flow' && parsed.kind === 'run') {
      if (shell?.enabled('flow')) shell.reveal('flow')
    }
  },
  onOpenLocation: async (locationUri, shell) => {
    await files.commands.openLocation({ uri: locationUri, source: '交汇台' })
    if (shell?.enabled('fs-web')) shell.reveal('fs-web')
  },
})

/** 工厂在模块级只调一次，保持组件引用稳定，避免宿主重渲染时重挂模块内部状态。 */
const MODULES: WorkspaceModule[] = [
  triggerModule,
  todoModule,
  routerModule,
  kbModule,
  // flow 在工作台本机执行，flow home 只能是本机目录：只接浏览与新建，不接设备清单。
  flowModule,
  tmux,
  createSandboxModule({ apiBase: '/sbx' }),
  piModule,
  agyModule,
  agentModule,
  // 只读回看：数据全部经 /api/review 转发到 review-web 服务，shell 不持有任何会话状态。
  createReviewModule({ apiBaseUrl: '/api/review' }),
]

/** fs-web 与 crossing-web 作为工作台基础能力停靠在右侧常驻边栏，使用不同 App 与 profile 时都可按需切换展开。 */
const RIGHT_MODULE: WorkspaceModule = files
const RIGHT_MODULES: WorkspaceModule[] = [files, crossingModule]

/** 跨模块依赖的说明，Registry 页直接展示，避免边藏在代码里。 */
const WIRES: Array<{ from: string; to: string; capability: string }> = [
  {
    from: 'todo',
    to: 'fs-web',
    capability:
      'openRootInFiles → fs.commands.openRoot；host.listDir → fs.commands.browse；host.createDir → fs.commands.createDir；host.devices → fs.commands.listDevices；host.syncFilesLocation → fs.commands.syncLocation；host.openInFiles → fs.commands.openLocation',
  },
  { from: 'todo', to: 'tmux-web', capability: 'host.openTerminal → tmux.commands.openTerminal' },
  {
    from: 'flow',
    to: 'fs-web',
    capability:
      'openRootInFiles → fs.commands.openRoot；host.listDir → fs.commands.browse；host.createDir → fs.commands.createDir',
  },
  {
    from: 'tmux-web',
    to: 'fs-web',
    capability:
      '前端：host.syncFilesLocation → fs.commands.syncLocation；host.openInFiles → fs.commands.openLocation；host.getSelectedLocation → fs.commands.getSelectedLocation；服务端：向 fs-web 查设备清单与 ssh 参数',
  },
  {
    from: 'agent-web',
    to: 'pi',
    capability:
      'host.openPiSession → pi.commands.openSession；实时消费 /api/pi/api/sessions 与 /api/pi/api/sessions/events 活跃会话流',
  },
  {
    from: 'agent-web',
    to: 'agy',
    capability:
      'host.openAgySession → agy.commands.openSession；实时消费 /api/agy/api/sessions 与 /api/agy/api/sessions/events 活跃会话流',
  },
  {
    from: 'agy',
    to: 'fs-web',
    capability:
      'host.openInFiles → fs.commands.openLocation；host.getSelectedLocation / subscribeSelectedLocation → fs.commands.getSelectedLocation / subscribeSelectedLocation',
  },
  {
    from: 'pi',
    to: 'fs-web',
    capability:
      'host.listDir / createDir / devices → fs.commands（Pi home 选择）；host.openInFiles → fs.commands.openLocation；host.getSelectedLocation / subscribeSelectedLocation → fs.commands.getSelectedLocation / subscribeSelectedLocation',
  },
  {
    from: 'agent-web',
    to: 'fs-web',
    capability: 'host.openInFiles → fs.commands.openLocation',
  },
  {
    from: 'agent-web',
    to: 'tmux-web',
    capability: 'host.openTerminal → tmux.commands.openTerminal',
  },
  {
    from: 'kb',
    to: 'fs-web',
    capability:
      'host.listDir → fs.commands.browse；host.createDir → fs.commands.createDir；host.openInFiles → fs.commands.openLocation',
  },
  {
    from: 'kb',
    to: 'agent-web',
    capability:
      'host.dispatchAgent → agent-web.commands.dispatch（支持选择 pi / agy 辅助起草与润色卡片草稿）',
  },
  {
    from: 'trigger',
    to: 'todo',
    capability: 'host.enqueueTodoTask → todo.commands.enqueueTask；host.openTodoTask → todo.commands.openTaskById',
  },
  {
    from: 'trigger',
    to: 'router',
    capability: 'host.routeTrigger → router.commands.submit',
  },
  {
    from: 'todo',
    to: 'router',
    capability: 'host.routeTask → router.commands.submit（将待办任务提交到 Router 把关）',
  },
  {
    from: 'router',
    to: 'kb',
    capability: 'host.contextProvider → kb.commands.search（可选参考上下文检索）',
  },
  {
    from: 'router',
    to: 'agent-web',
    capability: 'host.executor → agentWeb.commands.dispatch（抽象执行器派发）',
  },
  {
    from: 'router',
    to: 'todo',
    capability: 'host.onTicketClosed → todo.commands.updateTaskOutcome（组合根订阅终态回写）',
  },
  {
    from: 'agent-web',
    to: 'agy / pi',
    capability: 'host.promptAgy → agy.commands.prompt；host.promptPi → pi.commands.prompt（统一 Assignment & Executor）',
  },
]

/**
 * 页面 profile：只声明左侧启用模块与顺序；fs-web 停靠在右侧常驻边栏，不占左侧手风琴。
 * 工作 profile 是日常入口，装 todo、router、kb、tmux-web、pi、agy、agent-web；
 * 其余模块（知识库、沙箱、Flow、Review）各留独立 profile。
 */
const DEFAULT_PROFILES: WorkspaceProfile[] = [
  { id: 'work', title: '工作', modules: ['todo', 'router', 'kb', 'tmux-web', 'pi', 'agy', 'agent-web'] },
  { id: 'kb', title: '知识库', modules: ['kb'] },
  { id: 'agents', title: 'Agents', modules: ['agent-web', 'pi', 'agy'] },
  { id: 'sandbox', title: '沙箱', modules: ['sandbox'] },
  { id: 'flow', title: 'Flow', modules: ['flow'] },
  { id: 'review', title: 'Review', modules: ['review-web'] },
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
