---
parent: ../../SPEC.md
references:
  - HTTP.md
  - DEMAND.md
  - ../../docs/design/pi-web/OVERVIEW.md
  - ../../packages/workspace-shell/MODULE-CONTRACT.md
  - ../../packages/location/SPEC.md
  - ../../packages/entity/SPEC.md
---

# Pi Web

## 功能意图

`pi coding agent` 的浏览器端专职工作台：在浏览器里与 CLI 共管同一份本机 `pi home` 配置、在本机或远程目录拉起可持久化的原生 `pi` CLI TUI、实时汇聚所有活着的 `pi` 会话，并对外暴露无头一次性任务、活跃会话集合流与标准实体契约。

一份 `pi home` 决定整套能力边界（模型、凭据、Skills、Subagents、Plugins、MCP、工具策略），是应用内唯一的能力上下文轴。会话只有一个身份 `sessionId`：界面发起的受管 TUI、其它终端运行中的 CLI 进程、无头一次性任务都是同一个 `PiSession` 实体的不同投影。

交付形态：

- `server/`：零依赖 Node 24 进程，托管 `/api/*`、WebSocket TUI 终端桥（`WS /api/sessions/:id/terminal`，PTY 一律经 `@ursi/resource-engine.openPty` 打开，本机 `file://` 与远程 `ssh://` 走同一条路径）与独立静态页面。
- `web/`：工作区模块 `pi`（`@ursi/pi-web/module`），单一侧栏（按需展开的 home 管理区、按工作目录分组的活跃会话列表、底部操作排）配两种常驻页面（原生 TUI 工作区 `PiTuiWorkspace`、配置页 `ConfigPage`）。
- 数据与状态：配置事实留在对应的 `pi home` 目录；工作台自身仅在 `$PI_WEB_STATE` 存放 home 登记清单、模型目录缓存、界面发起记录与单次问答实体快照。

边界：不做多用户与登录鉴权（入口防护由前置层承担）；不自建目录浏览路由、文件管理器或通用终端；不提供凭据明文编辑（登录归 `pi` CLI）；不扫描历史 `sessions/` 目录，也不做按日回看、分叉链树与长轨迹分页分析。

## 关键功能与验收

### 1. 管配置：与 CLI 安全共读写同一份 `pi home`

一份本机 `pi home` 决定整套能力上下文，网页端可视维护，不另造第二套配置存储。

#### 验收

- 支持初始化、复制、登记、重命名和移除本机 `pi home`（仅接受本机路径与 `file:///abs/path`，传入远程 `ssh://` 位置就地拒绝），切换后候选模型与活跃会话作用域同步更新；宿主注入目录浏览能力时提供弹框选目录器，未注入时保留手输。
- 配置页提供常规设置、模型（默认模型/思考档位、`enabledModels`、自定义 Provider 的上游模型发现、连通测试与合并写回）、Skills、Subagents、插件（含一键安装/卸载内置心跳扩展）与 MCP 六个分区，保存后落盘并返回递增的 `profileRevision`。
- 写入带文件级 `If-Match` 乐观锁与 `.bak-manager` 备份：目标文件已被外部进程修改时返回 409 拒绝覆盖且保留原文件；所有回显的 API Key 一律掩码脱敏，明文不出接口。

### 2. 跑对话：本机与远程同构的原生 `pi` TUI

不重造网页聊天界面，直接在目标工作目录拉起完整的原生 `pi` CLI TUI。

#### 验收

- 工作目录（`cwd`）优先跟随宿主注入的位置订阅回调（选中文件时取所在目录，未注入时回落默认目录），支持对本机 `file:///abs/path` 与远程 `ssh://<设备>/abs/path` 两种[位置契约](../../packages/location/SPEC.md) URI 一键拉起可交互的原生 `pi` TUI（完整保留斜杠命令、模型切换、扩展与工具确认）。
- 有 `tmux` 时会话持久托管于独立受管窗口：切换配置页、折叠侧栏（32px 窄条仅展示当前 home 名）或刷新浏览器均不中断运行；顶栏提供模型/思考档位预设、快捷指令发送（`/compact`、`/model`、`Esc`）、终端亮暗主题切换及受管会话关闭入口。
- 单次启动失败（目录不存在、`pi` 不在登录 shell `PATH`、PTY 创建失败）仅以错误帧回传当前面板并撤除登记，服务进程与其他会话不受影响。

### 3. 看活会话：跨进程实时感知与外部终端保护

不扫描历史会话目录，仅展示当前真正运行中的会话，且保护外部终端进程不被网页端误伤。

#### 验收

- 本机或远程活跃会话（受管 Web TUI、写有 `<home>/state/running-sessions/<id>.json` 心跳且存活的外部 CLI 进程、运行中无头任务）自动按工作目录平铺分组出现在侧栏，支持搜索过滤，实时展示阶段（思考 / 输出 / 工具调用 / 等待）、完成轮次与 Token 用量，进程退出或心跳失联后自动从列表移除。
- **内外分治**：从界面发起的会话带来源标识，支持随时重连 TUI、释放运行时或删除会话；外部进程发起的会话点击仅进入**只读状态观察面板**（展示阶段、模型、轮次、Token、宿主 PID / `tmuxPane` 与最新指令），调用中止或释放接口返回保护性拒绝（`409 external_session_protected`），并支持一键在同目录另建 Web TUI 会话。

### 4. 暴露契约：可编程任务、会话流与标准实体接口

除交互界面外，对外提供自洽的 HTTP/SSE 接口与前端模块导出契约，供任意宿主或调用方独立消费。接口字段与状态码细节见 [HTTP.md](HTTP.md)。

#### 验收

- **活跃会话流接口**：`GET /api/sessions` 返回当前活跃会话集合，`GET /api/sessions/events`（SSE）连接即推全量 `snapshot`（带 `epoch` 与 `revision`），集合变化时实时推送 `upserted` / `removed` 事件（含细粒度阶段、I/O 速率与 Token 遥测）。
- **无头一次性任务契约**：调用 `POST /api/session-tasks` 或模块导出的 `commands.prompt(options)`，按给定指令与可选 `home` / `cwd` / `model` / `thinkingLevel` / `subagent`（支持本机与远程 `ssh://` 目录）独立跑完单次任务并返回 `{ sessionId, answer }`，受并发上限与超时管控，支持通过 `POST /api/sessions/:id/abort` 中止。
- **模块导航与标准实体契约**：`createPiModule` 导出 `commands.openSession({ sessionId, cwd? })` 定位并打开指定会话；导出符合 [`@ursi/entity`](../../packages/entity/SPEC.md) 规范的 `entityProvider`（`meta` / `listObjects` / `resolve`）以及契约化单次问答动作 `commands.entityPrompt`（对应 `/api/entity/*` 路由），支持将 `session`（`object`）与单次问答 `prompt`（`item`）构造并解析为标准 `EntityCard`。

## 模块结构

- `server/src/server.ts`：入口与组合根（配置 → 路由 → WebSocket 升级 → 静态 → 信号），启动跨进程心跳定期合流。
- `server/src/config.ts`、`state.ts`：唯一读取环境变量与 `$PI_WEB_STATE` 状态目录布局的位置。
- `server/src/http/`：路由表（按条声明 home 校验策略）、JSON/流响应原语、静态资源托管。
- `server/src/shared/`：pi home 校验、SDK 按需加载、原子写与乐观锁、JSONC、frontmatter。
- `server/src/config/`：home 注册表、运行时候选快照（`runtime-options.ts`），以及 settings / skills / agents / mcp / models / plugins 的文件级读写与路由。
- `server/src/sessions/`：活跃会话实体注册表（`registry.ts`）、界面发起来源清单（`origins.ts`）、删除与集合流路由（不 import `runtime`）。
- `server/src/runtime/`：`pi` TUI 的启动命令与运行态登记（`pty-bridge.ts`，PTY 与 WebSocket 的骨架来自 `@ursi/pty-relay`）、远程位置与资源引擎适配（`remote.ts`）、无头一次性任务（`session-task.ts`）、跨进程心跳读取与合流（`live-sessions.ts`）、标准实体路由（`entity-routes.ts`）与运行时路由（`routes.ts`）。
- `extension/pi-session-heartbeat.ts`：内置 pi 会话心跳扩展，将会话阶段、Token 与宿主进程信息原子写入 `<home>/state/running-sessions/<sessionId>.json`。
- `web/src/module.tsx`、`pi-sidebar.tsx`、`pi-workspace.tsx`、`pi-status.tsx`：模块工厂（导出 `commands` 与 `entityProvider`）、唯一侧栏、常驻双页面容器与状态栏。
- `web/src/pi-store.ts`、`pi-nav.tsx`、`host.ts`：全局唯一 Home 状态真源、页面与工作目录状态、宿主注入能力。
- `web/src/views/tui/`、`terminal-bridge.ts`：原生 `pi` TUI 工作区（`PiTuiWorkspace.tsx`）、外部会话只读观察面板，以及只负责拼 WS 地址与启动参数的终端桥（终端本体来自共享的 `@ursi/terminal`）。
- `web/src/config-page.tsx`、`views/config/`、`views/sessions/`：配置页六个分区与侧栏活跃会话列表。
