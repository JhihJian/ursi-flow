import { createContext, useContext } from 'react'
import { parse } from '@ursi/location'
import type { CreateDirFn, DeviceOption, ListDirFn } from '@ursi/directory-picker'

/** pi 模块需要的宿主能力；由组合根经工厂选项注入，组件经 React context 读取，不进 store。 */
export interface PiHost {
  /** 浏览目录，给选 pi home 的选目录器当数据源。组合根注入 fs-web 的浏览命令。 */
  listDir?: ListDirFn
  /** 在选目录器当前位置下新建子目录（组合根接 fs-web 的 `commands.createDir`）；不传则没有新建入口。 */
  createDir?: CreateDirFn
  /** 已登记设备清单；选目录器左栏列出它们。没接时空清单（只有本机）。 */
  devices?: () => Promise<DeviceOption[]>
  /** 设备 → ssh 命令，左栏检索时一并匹配。 */
  deviceCommandOf?: (device: string) => Promise<string | undefined> | string | undefined
  /** 在右侧常驻 fs-web 文件管理器中打开项目目录。 */
  openInFiles?: (target: {
    uri: string
    source?: string
    label?: string
    filePath?: string
  }) => Promise<void>
  /** 读取 fs-web 当前选中的目录位置 URI。 */
  getSelectedLocation?: () => string | null
  /** 订阅 fs-web 选中目录位置 URI 的变化。 */
  subscribeSelectedLocation?: (listener: (uri: string | null) => void) => () => void
}

/**
 * 文件栏选中位置 → pi 工作目录。返回服务端 `resolvePiCwdUri` 认得的形态：
 * 本机目录返回绝对路径，远程目录原样返回 `ssh://<设备>/abs/path`，两种都直接启动 TUI 与无头任务。
 */
export function resolvePiCwdFromUri(uri: string | null | undefined): {
  cwd: string | null
  isRemote: boolean
} {
  if (!uri) return { cwd: null, isRemote: false }
  try {
    const loc = parse(uri)
    if (loc.scheme === 'file') return { cwd: loc.path, isRemote: false }
    if (loc.scheme === 'ssh') return { cwd: loc.uri, isRemote: true }
    return { cwd: null, isRemote: false }
  } catch {
    return { cwd: null, isRemote: false }
  }
}

export const PiHostContext = createContext<PiHost>({})

/** 组合根没接 `host` 时返回空对象，调用方按 `listDir` 是否存在决定要不要显示选目录器。 */
export function usePiHost(): PiHost {
  return useContext(PiHostContext)
}
