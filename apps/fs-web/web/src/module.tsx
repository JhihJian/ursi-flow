import type { ReactNode } from 'react'
import { parse } from '@ursi/location'
import type { CreateDirFn, DirListing, ListDirFn } from '@ursi/directory-picker'
import { useWorkspace } from '@ursi/workspace-shell'
import type { ModuleSidebarProps, WorkspaceModule } from '@ursi/workspace-shell'
import { WorkspaceApi, keyName, keySegments, makeKey } from './api.ts'
import { useEditorStore } from './editor-store.ts'
import { reloadParentOf } from './explorer.tsx'
import { resolveFollowTargetAndFile } from './follow-path.ts'
import { useGitStore } from './git-store.ts'
import { resolveSelectedLocationUri, useTreeStore, type FollowTarget, type FsHostBindings } from './tree-store.ts'
import { FsScope, FsSidebar, FsWorkspace, SIDEBAR_COMPACT_MIN_SIZE } from './parts.tsx'
import { version } from '../package.json'

export type { FollowTarget }

export interface OpenLocationTarget extends FollowTarget {
  /** 可选文件路径（绝对路径或相对 `uri` 的路径）；传入时会展开目录并在工作区打开预览。 */
  filePath?: string
}

export interface FsWebModuleOptions {
  apiBaseUrl?: string
  /** 宿主注入的跨模块能力：「在某位置的目录打开终端」。不传则 fs-web 不提供终端入口。 */
  host?: FsHostBindings
}

/**
 * fs 模块对外提供的具名能力：由工厂导出，交给组合根注入给需要的模块。
 * 调用方只认识目录路径这类普通值，不需要知道 fs 的 workspaceId、树结构或 API 形状。
 */
export interface FsCommands {
  /** 按位置查找已登记的目录；入参是位置 URI 或本机路径简写，只读，不产生登记。 */
  findRoot: (root: string) => Promise<{ id: string; label: string; root: string } | null>
  /** 按位置打开目录：已登记则激活，未登记则登记后激活。会修改 fs 的目录清单。 */
  openRoot: (root: string) => Promise<{ id: string; label: string; root: string }>
  /**
   * 浏览任意位置的子目录（本机与 ssh 设备），给选目录组件当数据源。
   * 浏览是 fs 的能力：todo、flow 等模块的选目录器经组合根接这一条，自己不加浏览路由。
   */
  browse: (target: string) => Promise<DirListing>
  /**
   * 在已存在的目录下新建子目录，与 browse 配套（选目录时顺手建一层）。
   * 与 browse 同级：不经 workspace 清单，但校验与错误处理复用 provider。
   */
  createDir: CreateDirFn
  /**
   * 已登记的设备清单，给需要「本机 / 远程设备」切换的选目录器用。
   * 设备清单是 fs-web 自己管的事实（sqlite 里的 devices 表），不再向其它模块借。
   */
  listDevices: () => Promise<Array<{ device: string; label: string }>>
  /** 设备名 → ssh 命令，给选目录器的设备检索一并匹配（搜端口或主机名片段也能搜到）。 */
  deviceCommandOf: (device: string) => Promise<string | undefined>
  /**
   * 被动同步当前活动模块的工作目录：仅当跟随开启且文件面板展开时才加载（临时槽位，不落盘）。
   * 传 null 表示清空当前跟随目标。
   */
  syncLocation: (target: FollowTarget | null) => void
  /**
   * 主动打开指定目录或文件（例如点击终端里的文件路径链接）：使用临时跟随槽位（不污染固定目录列表），
   * 传入 filePath 时自动展开路径并在工作区打开文件视图。
   */
  openLocation: (target: OpenLocationTarget) => Promise<void>
  /** 获取当前 fs-web 选中的目录位置 URI（file:///... 或 ssh://...），未选中时返回 null。 */
  getSelectedLocation: () => string | null
  /** 订阅 fs-web 选中目录位置 URI 的变化，返回取消订阅函数。 */
  subscribeSelectedLocation: (listener: (uri: string | null) => void) => () => void
}

const KIND = 'workspace.file'

let fileUiOpener: ((key: string) => void) | null = null
export function registerFileUiOpener(fn: ((key: string) => void) | null): void {
  fileUiOpener = fn
}

/** 状态栏：打开数、未保存数与当前文件名。 */
function FsStatus() {
  const editors = useEditorStore((state) => state.editors)
  const activeFileKey = useEditorStore((state) => state.activeFileKey)
  const { selection } = useWorkspace()
  const open = Object.keys(editors).length
  const dirty = Object.values(editors).filter((entry) => entry.dirty).length
  const currentKey = activeFileKey ?? (selection?.kind === KIND ? selection.id : null)
  const name = currentKey ? keyName(currentKey) : ''
  return (
    <span>
      文件 {open}
      {dirty > 0 ? ` · 未保存 ${dirty}` : ''}
      {name ? ` · ${name}` : ''}
    </span>
  )
}

/** fs-web 模块工厂。apiBaseUrl 由宿主注入，缺省走开发代理。 */
export function createFsModule(
  options: FsWebModuleOptions = {},
): WorkspaceModule & { commands: FsCommands } {
  const api = new WorkspaceApi(options.apiBaseUrl ?? '/api/fs-web')

  // 调用方可能给裸路径、URI 或 ~ 简写；统一成规范 URI 再比对，与服务端的判重口径一致。
  const normalize = (root: string) => parse(root).uri

  /**
   * 命令直接走工厂闭包里的 api 与 store，不依赖 Provider 是否已挂载：
   * fs 未在当前 profile 里展开时，跨模块调用依然要能工作。
   */
  const commands: FsCommands = {
    browse: (target) => api.listDir(target),
    createDir: (target, name) => api.createDir(target, name).then(() => undefined),
    // 设备名就是位置契约里的设备名，展示名暂时同名；将来有独立备注再在这里分叉。
    listDevices: async () => (await api.devices()).map(({ name }) => ({ device: name, label: name })),
    deviceCommandOf: async (device) => (await api.devices()).find(({ name }) => name === device)?.command,
    findRoot: async (root) => {
      const target = normalize(root)
      const list = await api.workspaces()
      const hit = list.find((item) => normalize(item.root) === target)
      return hit ? { id: hit.id, label: hit.label, root: hit.root } : null
    },
    openRoot: async (root) => {
      const existing = await commands.findRoot(root)
      if (existing) {
        useTreeStore.getState().setApi(api)
        await useTreeStore.getState().loadWorkspaces()
        useTreeStore.getState().selectWorkspace(existing.id)
        return existing
      }
      // 登记会持久化到 fs 的目录清单，属于越权面最大的操作，失败原因必须原样抛给调用方。
      const created = await api.addWorkspace(root)
      useTreeStore.getState().setApi(api)
      await useTreeStore.getState().loadWorkspaces()
      useTreeStore.getState().selectWorkspace(created.id)
      return { id: created.id, label: created.label, root: created.root }
    },
    syncLocation: (target) => {
      useTreeStore.getState().setApi(api)
      useTreeStore.getState().syncLocation(target)
    },
    openLocation: async ({ uri, source, label, filePath }) => {
      const store = useTreeStore.getState()
      store.setApi(api)
      const { dirUri, segments } = resolveFollowTargetAndFile(uri, filePath)
      const target: FollowTarget = { uri: dirUri, source, label }
      useTreeStore.setState({ followTarget: target, followError: null })
      const workspace = await store.followTargetNow(target)
      if (!workspace || !segments || segments.length === 0) return
      const fileKey = makeKey(workspace.id, segments)
      void store.revealPath(workspace.id, segments)
      await useEditorStore.getState().openFile(api, fileKey)
      fileUiOpener?.(fileKey)
    },
    getSelectedLocation: () => resolveSelectedLocationUri(useTreeStore.getState()),
    subscribeSelectedLocation: (listener) => {
      const store = useTreeStore.getState()
      store.setApi(api)
      if (store.workspaces.length === 0) {
        void store.loadWorkspaces()
      }
      let lastUri = resolveSelectedLocationUri(useTreeStore.getState())
      return useTreeStore.subscribe((state) => {
        const nextUri = resolveSelectedLocationUri(state)
        if (nextUri !== lastUri) {
          lastUri = nextUri
          listener(nextUri)
        }
      })
    },
  }

  // host 在工厂里固定引用，FsScope 的 effect 以引用比较，重组根每次渲染传新对象也不会反复注入。
  const host: FsHostBindings = options.host ?? {}
  const Provider = ({ children }: { children: ReactNode }) => (
    <FsScope api={api} host={host}>
      {children}
    </FsScope>
  )

  const Sidebar = ({ collapsed, collapse, expand, dock }: ModuleSidebarProps) => {
    const { select, selection, setCompanionOpen } = useWorkspace()
    const isRight = dock === 'right'

    // 移除 workspace 的集中善后：关闭其全部文件视图、清选中或收起伴随工作区；
    // 被移除的是激活目录时同步重置 git 快照。
    const handleWorkspaceRemoved = (workspaceId: string, wasActive: boolean): void => {
      useEditorStore.getState().closeWorkspaceFiles(workspaceId)
      if (isRight) {
        if (!useEditorStore.getState().activeFileKey) setCompanionOpen(false)
      } else if (selection?.kind === KIND && keySegments(selection.id).workspaceId === workspaceId) {
        select(null)
      }
      if (wasActive) useGitStore.getState().reset()
    }

    return (
      <FsSidebar
        api={api}
        dock={dock}
        collapsed={collapsed}
        collapse={collapse}
        expand={expand}
        onOpenFile={(key) => {
          void useEditorStore.getState().openFile(api, key)
          if (isRight) {
            setCompanionOpen(true)
          } else {
            select({ kind: KIND, id: key, label: keyName(key) })
          }
        }}
        onFileDeleted={(key) => {
          useEditorStore.getState().closeFile(key)
          reloadParentOf(key)
          if (isRight) {
            if (!useEditorStore.getState().activeFileKey) setCompanionOpen(false)
          } else if (selection?.kind === KIND && selection.id === key) {
            select(null)
          }
        }}
        onWorkspaceRemoved={handleWorkspaceRemoved}
      />
    )
  }

  const Workspace = () => {
    const { selection } = useWorkspace()
    const activeFileKey = useEditorStore((state) => state.activeFileKey)
    const fileKey = activeFileKey ?? (selection?.kind === KIND ? selection.id : null)
    return <FsWorkspace fileKey={fileKey} />
  }

  return {
    commands,
    id: 'fs-web',
    title: '文件',
    version,
    Provider,
    Sidebar,
    Workspace,
    context: {
      kind: KIND,
      summary: (selected) => keyName(selected.id),
      Status: FsStatus,
    },
    minSidebarSize: SIDEBAR_COMPACT_MIN_SIZE,
    actions: [],
  }
}
