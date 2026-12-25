# apps 模块开发约定

本文件补充根目录 `AGENTS.md`，约束 `apps/*` 新建与维护模块时的共有包复用与工作台接入规范。

当前 `apps/` 仅保留 4 个核心应用：`fs-web`、`pane-web`、`shell-web`、`todo-web`。已退役模块（`tmux-web`、`pi-web`、`agy-web`、`router-web`、`kb-web`、`draw-web`、`assistant-web`、`crossing-web`）已迁入 `deprecated/`，默认不再加载或部署。

## 1. 共有能力复用（禁止重复实现）

- **目录选择**：统一使用 `@ursi/directory-picker`（`DirCompleter`），由 `shell-web` 组合根注入 `fs-web` 的 `browse`、`createDir`、`listDevices` 与 `getSelectedLocation`。
- **系统级 I/O 与执行**：用户工作目录内的文件读写、命令执行、目录监听与 PTY 打开一律走 `@ursi/location` + `@ursi/resource-engine`，不允许直接调用 `node:fs`、`child_process`/`exec`、`pty` 或自建 SSH 连接。
- **终端与会话基础设施**：浏览器终端统一使用 `@ursi/terminal`，WS/PTY 中继使用 `@ursi/pty-relay`，`tmux` 会话发现/启动/销毁使用 `@ursi/tmux-session`，工作台布局与侧边栏使用 `@ursi/workspace-shell` 和 `@ursi/sidebar`。

## 2. 接入 `shell-web` 与部署避坑清单

- **端口分配先查表**：新增服务端前先核对 `deploy/services.json` 已占端口，并在 `deploy/services.json`、`apps/shell-web/vite.config.ts` 同步登记代理前缀与启停单元。
- **侧边栏必须接入 `SidebarFrame` 与视图切换**：模块 `Sidebar` 需用 `@ursi/workspace-shell` 的 `SidebarFrame` 包裹并透传 `collapsed`/`collapse`/`expand`，点击或新建项时调用 `useWorkspace().select(...)` 切换主区视图，并在模块导出补全 `collapsedSidebarSize` 与 `minSidebarSize`。
- **WebSocket 地址兼容相对前缀**：在 `shell-web` 下 `apiBaseUrl` 为相对路径（如 `'/api/pane'`），拼装 `ws://`/`wss://` 地址时需判断前缀是否带 `http`，相对路径自动补全协议与 `window.location.host`，禁止直接对其调用 `new URL()`。
- **保持终端连接与尺寸稳定**：传给 `TerminalView` 的 `connect` 回调应通过 `useRef` 固定初始启动参数并仅依赖会话 `id`，防止 SSE 推送状态/标题更新时触发终端重连闪烁；多标签隐藏使用 `visibility` 保持容器尺寸，不使用 `display: none`。
- **并发扫描共享在途 Promise**：服务端定时扫描与接口即时查询共用同一份在途 `Promise`，避免并发请求早退返回旧数据；SSE 仅推送真实变化。
- **位置展示明确设备来源**：涉及本机与远程 `ssh://` 位置时，界面需明确标注所在设备名（如 `本机` / `<device>`）与路径。
- **禁止任何全页刷新逻辑**：前端状态更新一律通过 SSE 或局部状态增量同步，禁止调用 `window.location.reload()` 或整页跳转刷新。
