/**
 * 模块之间经组合根注入的宿主能力类型。
 *
 * 组合根把 fs-web 的 `commands` 接给各模块，接收方不 import fs-web，只声明
 * 「我需要哪几个函数」。这套声明原本在每个接收方各写一遍，形状靠人对照，
 * 改一处字段名不会有任何编译错误，直到运行期才发现注入的函数被忽略。
 *
 * 所以类型在这里定一份，接收方用 `Pick` 取自己需要的部分。
 */

/** 指向某个位置的目标：目录用位置 URI 表达，可带来源与要展开的文件。 */
export interface FilesTarget {
  /** 目录位置 URI（`file:///abs/path` 或 `ssh://<设备>/abs/path`）。 */
  uri: string
  /** 来源模块标识，例如 `'tmux'`、`'pi'`。 */
  source?: string
  /** 来源摘要，例如项目名或 `设备:会话`。 */
  label?: string
}

/** 在文件栏打开：`filePath` 会在该目录下展开并在工作区打开文件视图。 */
export interface FilesOpenTarget extends FilesTarget {
  /** 绝对路径或相对 `uri` 的路径。 */
  filePath?: string
}

/**
 * fs-web 对外提供、各模块按需注入的宿主能力。
 *
 * 全部可选：组合根没接线时模块要能正常显示（入口按钮不出现），而不是崩掉。
 */
export interface FilesHostBindings {
  /** 主动在文件栏打开目录或文件（例如点终端输出里的路径链接）。 */
  openInFiles?: (target: FilesOpenTarget) => Promise<void>
  /**
   * 被动同步当前活动模块的工作目录，供文件栏跟随。传 `null` 清空跟随目标。
   * 只在跟随开关打开并且文件面板展开时才真的加载。
   */
  syncFilesLocation?: (target: FilesTarget | null) => void
  /** 读取文件栏当前选中的目录位置 URI，未选中时为 `null`。 */
  getSelectedLocation?: () => string | null
  /** 订阅文件栏选中位置的变化，返回取消订阅函数。 */
  subscribeSelectedLocation?: (listener: (uri: string | null) => void) => () => void
}

/**
 * tmux-web 对外提供、fs-web 与 todo-web 按需注入的「在此打开终端」。
 *
 * 终端归 tmux-web，设备与目录归 fs-web；两者之间只有这一个函数。
 */
export interface TerminalHostBindings {
  /** 在某台设备的某个目录打开终端。`cwd` 为设备内的绝对路径。 */
  openTerminal?: (target: { device: string; cwd: string }) => Promise<void>
}
