export interface PaneOptionDef {
  key: string
  label: string
  placeholder?: string
}

export interface PaneCommandContext {
  sessionId: string
  locationUri: string
  cwd: string
  isNew: boolean
  options: Record<string, string>
}

export interface PaneCommandSpec {
  argv: string[]
  commandEnv?: Record<string, string>
}

export interface PaneConfig {
  /** 配置唯一标识（如 `shell`、`agy`、`pi`）。 */
  id: string
  /** 界面展示名称。 */
  label: string
  /** 受管 tmux 会话前缀（全局唯一）。 */
  prefix: string
  /** 新建会话时前端可填的轻量参数声明。 */
  options?: PaneOptionDef[]
  /** 构造在 tmux 窗格内运行的命令与环境变量。 */
  buildCommand(ctx: PaneCommandContext): PaneCommandSpec
}
