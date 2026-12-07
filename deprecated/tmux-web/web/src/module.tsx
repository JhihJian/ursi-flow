import type { ReactNode } from 'react'
import type { WorkspaceModule } from '@ursi/workspace-shell'
import { TmuxSidebar } from './TmuxSidebar'
import { TmuxWorkspaceArea } from './TmuxWorkspaceArea'
import { TmuxStatus } from './components/TmuxStatus'
import {
  createTmuxController,
  TmuxModuleProvider,
  type TmuxControllerOptions,
  type TmuxHostBindings,
} from './tmux-context'
import { version } from '../package.json'

export type { TmuxHostBindings }
export interface TmuxWebModuleOptions extends TmuxControllerOptions {}

/**
 * tmux-web 模块对外提供的具名能力：由工厂导出，交给组合根注入给需要的模块（如 fs-web、todo-web）。
 * 设备清单不在这里：它已经是 fs-web 的 `commands.listDevices`，组合根直接注入即可，本模块不再代理。
 * 调用方只认识设备名与设备内路径这类普通值，不需要知道 tmux 会话或 API 形状。
 */
export interface TmuxCommands {
  /** 在指定设备的指定目录打开终端：已打开则激活，否则新开一个标签并 cd 到 cwd。 */
  openTerminal: (target: { device: string; cwd: string }) => Promise<void>
}

/**
 * tmux-web 模块工厂。一个工厂一条 controller（API 通道 + store）实例：
 * apiBaseUrl、storageKey 都在这里注入，组件经 Context 取用，不设模块级单例。
 * 工作区一页一个实例；折叠即卸载，重开按会话重新 attach。
 */
export function createTmuxModule(
  options: TmuxWebModuleOptions = {},
): WorkspaceModule & { commands: TmuxCommands } {
  const controller = createTmuxController(options)

  /**
   * 命令直接走工厂闭包里的 controller（api + store），不依赖 Provider 是否已挂载：
   * tmux-web 未在当前 profile 里展开时，跨模块调用依然要能工作。
   */
  const commands: TmuxCommands = {
    openTerminal: async ({ device, cwd }) => {
      // Provider 未挂载时 store 里还没有设备清单，先拉一次；已拉过就不再请求。
      // 不在这里核对设备名：清单是 fs-web 的事，这里只把 (设备名, 目录) 交给终端，
      // 设备不存在时由服务端回 device_not_found，错误直接落在终端事件条上。
      const store = controller.store
      if (store.getState().devices.length === 0) await store.getState().loadDevices()
      store.getState().openTerminal(device, null, cwd)
    },
  }

  const host: TmuxHostBindings = options.host ?? {}
  const Provider = ({ children }: { children: ReactNode }) => (
    <TmuxModuleProvider controller={controller} host={host}>{children}</TmuxModuleProvider>
  )

  return {
    commands,
    id: 'tmux-web',
    title: '终端',
    version,
    Provider,
    Sidebar: TmuxSidebar,
    Workspace: TmuxWorkspaceArea,
    context: { Status: TmuxStatus },
    /** 折叠即卸载，远端 tmux 会话继续运行；重新展开后按会话重新 attach。 */
    keepMounted: false,
  }
}
