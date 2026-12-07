---
parent: ../../SPEC.md
references:
  - ../pty-relay/SPEC.md
  - ../location/SPEC.md
---

# tmux 受管会话

## 功能意图

`pi-web` 与 `agy-web` 都通过 `tmux` 在本机或远程设备上托管各自的终端会话，原先各自维护一份会话命名、启动脚本拼接、环境变量兜底与存活探测逻辑。

`@ursi/tmux-session` 把这组与具体 Agent 无关的 `tmux` 会话管理能力收成一份共享包：**以 `tmux` 作为终端会话存活的唯一事实源**，提供确定性命名、跨本机与远程的启动命令构造、存活窗格扫描与会话销毁。具体的 CLI 参数组装与业务元数据装饰仍由各模块自行负责。

## 关键功能与验收

### 会话命名与身份

受管 `tmux` 会话以 `<prefix>-<shortId>` 命名（`shortId` 取自清洗后的 `sessionId` 前 12 位），并在创建或附着时将完整 `sessionId` 与工作目录位置 URI 写入 `tmux` 会话选项（`@ursi_session_id`、`@ursi_cwd`），避免短名截断丢失完整标识。

#### 验收

- `tmuxSessionNameOf(prefix, sessionId)` 对同一 `(prefix, sessionId)` 生成确定性的合法 `tmux` 会话名。
- 扫描结果优先还原 `@ursi_session_id` 记录的完整会话标识；未设置该选项时退回去掉 `<prefix>-` 前缀的会话名。

### 启动命令构造

`buildTmuxLaunch` 接收通用启动描述（`prefix`、`sessionId`、`locationUri`、`cwd`、`argv`、可选 `commandEnv` 与 `tmuxPane`），生成包装在 `sh -lc` 中的启动脚本，配合 `@ursi/pty-relay` 与 `@ursi/resource-engine` 打开本机或远程 PTY。

#### 验收

- 环境必须具备 `tmux`；缺少 `tmux` 时立即以非零退出码报错退出，不静默回退。
- 已有受管会话或传入有效 `tmuxPane` 时直接 `attach-session`；否则先 `new-session -d` 启动主进程，再设置 `mouse`、`set-clipboard`、`allow-passthrough` 与会话标识选项后 `attach-session`。
- `buildPtyEnv` 在缺少 UTF-8 locale 时自动补齐 `en_US.UTF-8`，已有 UTF-8 locale 时保留原值。

### 跨设备存活扫描与销毁

`scanTmuxSessions` 通过资源执行器在本机（`file:///`）或远程设备（`ssh://<device>/`）执行 `tmux ls -F ... | grep '^<prefix>-'`，直接利用 `tmux` 原生字段（`pane_current_path`、`pane_current_command`、`@status`、`@title`、`pane_id`、`pane_pid`）返回当前存活的受管会话列表；`killTmuxSession` 终止指定的受管 `tmux` 会话。

#### 验收

- `tmux` 服务尚未启动或无匹配会话时返回空结果，不抛异常。
- 原生提取当前工作目录、前台命令 `cmd`、状态 `@status`（`running` / `idle`）与标题 `@title`。
- 远程 `ssh://` 扫描自动将窗格目录映射为 `ssh://<device>/<path>` 位置 URI。

## 边界

- 不直接读写 WebSocket 或管理 PTY 连接（由 `@ursi/pty-relay` 负责）。
- 不理解具体 Agent 的业务参数、心跳文件或数据库摘要。
- 仅在受管会话（`<prefix>-*`）范围内工作，不接管外部未按约定命名的终端。

## 归属

- 父级：[ursi-flow](../../SPEC.md)。
- 使用方：`agy-web` 与 `pi-web` 的 Node 服务端。
