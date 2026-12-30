---
parent: ../../SPEC.md
references:
  - ../../packages/tmux-session/SPEC.md
  - ../../packages/pty-relay/SPEC.md
  - ../../packages/location/SPEC.md
---

# Pane 工作台（pane-web）

## 功能意图

`pane-web` 是跨本机与远程设备的受管交互式终端工作台，向用户提供三项核心功能：

1. **按类型新建并操作终端**：输入工作目录（支持本机与远程设备），选择终端类型（如普通终端、Antigravity、Pi）即可直接打开可交互的终端窗口。
2. **查看所有正在运行的终端**：按项目目录分组，实时列出本机与远程设备上所有运行中的终端，展示每个终端的标题、当前命令与运行状态（忙碌或空闲）。
3. **切换、接管与关闭终端**：点击列表项即可多标签切换或接管已有终端画面（支持亮/暗主题切换），不需要时一键关闭并终止对应终端。

## 核心领域模型

1. **Pane Config**：定义一类终端的差异，任何新终端或 Agent 只需新增一份配置，无需改动工作台内核：
   - `id` 与 `label`：配置标识与界面展示名称（如 `shell`、`agy`、`pi`）。
   - `prefix`：受管会话前缀（如 `sh`、`agy`、`pi`），全局唯一，同时用于命名与扫描归类。
   - `buildCommand(ctx)`：给定 `sessionId`、`locationUri`、`cwd` 与启动选项，生成要在窗格内执行的入口命令与环境变量。
   - `options`（可选）：声明新建终端时前端可传的轻量参数（如 `model`、`prompt`）。
   - `hook`（可选）：声明状态上报脚本，在生命周期内将运行状态（`running` / `idle`）与标题直接写入宿主原生属性（`@status` / `@title`）。
2. **受管会话（Pane Session）**：工作台管理的唯一实体，不区分「网页发起」与「命令行发起」，所有受管会话拥有同等的可视、附着与关闭权限：
   - 核心属性：`id`、`configId`、`locationUri`、`cwd`、`cmd`、`status`、`title`、`tmuxSession`、`tmuxPane`。
3. **极简生命周期**：
   - **发现**：定时扫描本机与已登记远程设备上匹配已注册 `prefix` 的存活 `tmux` 会话，存在即活跃，退出即移除。
   - **启动与附着**：已有会话直接附着，不存在则按 `Pane Config` 创建并附着。
   - **销毁**：关闭会话直接终止底层受管 `tmux` 会话，列表实时移除。

## 关键功能与验收

### Pane Config 注册与命令构造

- 注册表启动时校验所有 `Pane Config` 的 `prefix` 唯一性，冲突时立即报错。
- `GET /api/pane-configs` 返回可用配置列表与可选参数声明。

### 多设备活跃发现与事件流

- `GET /api/panes` 与 `GET /api/panes/events`（SSE）基于 `@ursi/tmux-session` 扫描本机（`file:///`）与已登记远程设备（`ssh://<device>/`）上的所有存活 `tmux` 会话，按已注册 `prefix` 归类，未匹配任何前缀的会话默认归入普通终端（`shell`），并实时推送 `upserted` / `removed` 增量事件。
- 同一会话的 `cmd`、`status`、`title` 与 `cwd` 均直接来自 `tmux` 原生字段与 `@status`/`@title` 选项。

### 终端桥接与销毁

- `WS /api/panes/:id/terminal` 按 `config` 与 `cwd` 查询参数匹配 `Pane Config` 并经 `@ursi/pty-relay` 与 `@ursi/tmux-session` 打开或附着终端。
- `DELETE /api/panes/:id` 终止对应受管 `tmux` 会话并立即触发集合移除通知。
- 新建终端未手动填写工作目录时，优先使用外部注入的当前生效选中目录；若外部未提供或处于折叠失效态，则沿用当前选中终端的工作目录。
- 当宿主注入 `host.openInFiles` 时，在终端内按住 `Cmd`/`Ctrl` 点击文件路径会以当前会话工作目录 URI 为基准打开对应文件预览。

## 边界

- 不管理具体 Agent 的配置目录、历史记录库或账号额度。
- 不区分外部与内部会话来源，不维护独立于宿主之外的平行状态机。

## 归属

- 父级：[ursi-flow](../../SPEC.md)。
- 依赖包：`@ursi/tmux-session`、`@ursi/pty-relay`、`@ursi/resource-engine`、`@ursi/location`、`@ursi/terminal`。
