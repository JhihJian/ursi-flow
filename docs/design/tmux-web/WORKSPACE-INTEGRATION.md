# tmux-web 工作区集成

## 当前边界

tmux-web 是一个可独立运行、也可嵌入工作区的终端模块。模块只负责 tmux 会话、终端与设备资源展示，不持有设备连接表，不保存自己的数据库。

设备清单和设备连接参数归 fs-web。tmux-web 通过组合根注入的设备能力取得设备，并以设备名构造位置目标。远程文件、进程、PTY 和命令执行统一交给 `@ursi/resource-engine`，tmux-web 不直接创建 SSH 连接、不直接调用本机 SSH 或 PTY API。

## 组合关系

```mermaid
flowchart LR
  shell[工作区外壳]
  module[tmux-web 模块]
  fs[fs-web 设备与位置事实源]
  engine[resource-engine]
  agent[远端 ursi-agent]
  tmux[远端 tmux]

  shell -->|注入设备能力与位置选择| module
  module -->|同源 API| server[tmux-web server]
  server -->|查询设备与 ssh 参数| fs
  server -->|ResourceTarget + Request| engine
  engine -->|复用连接与 PTY/Exec| agent
  agent --> tmux
```

工作区只接入前端模块。后端仍是独立进程，由反向代理把 `/api/tmux-web/*` 重写到服务端的 `/api/*`，WebSocket 使用相同的前缀规则。独立入口直接使用 `/api`。

## 模块契约

- 模块 id 为 `tmux`，导出 `Provider`、`Sidebar`、`Workspace` 和状态栏上下文。
- `Provider` 创建模块自己的 API client 和 zustand store，不使用模块级全局 store。
- API 前缀和 localStorage 前缀由组合根传入。独立入口使用 `/api`，工作区使用 `/api/tmux-web`。
- `Sidebar` 展示设备树和设备下的 tmux 会话，`Workspace` 展示标签栏与终端，两个区域共享同一模块 provider。
- 模块只通过组合根接收设备清单、位置选择和文件位置同步能力，不 import fs-web 的实现，也不复制设备或目录事实。
- 模块向组合根提供 `openTerminal({ device, cwd })` 等命令。跨模块目录使用 `ssh://<设备>/<绝对路径>` 位置 URI。

## 服务端边界

服务端的状态只有 fs-web client、资源引擎和终端租约。设备连接参数按设备短暂缓存并单飞，设备清单仍由 fs-web 提供。

所有远程操作都构造 `ResourceTarget { device, ssh_args }`，再通过资源引擎发送 `Exec`、`PtyOpen` 或相关请求。资源引擎负责远程 agent、连接复用、输入输出、取消和错误模型。WebSocket 关闭时取消 PTY 流并释放服务端终端租约，同一设备的同一 tmux 会话同时只允许一条终端 WebSocket。

远端 tmux 会话是会话持久性的事实源。tmux-web 不保存会话注册表，也不保存终端输出。指标采样通过资源引擎执行独立命令，延迟使用复用设备连接的 ping 结果。

## 验收边界

- 独立入口和工作区入口都能加载设备、打开 tmux 会话、输入输出、调整尺寸和切换标签。
- 工作区折叠后前端终端卸载，重新打开时通过远端 tmux 恢复会话。
- 同一设备和 tmux 会话的第二条终端连接得到 `409 terminal_in_use`，原连接不受影响。
- fs-web 不可用时设备相关请求返回 `fs_unavailable`，设备不存在时返回 `device_not_found`。
- 远程命令、PTY、window 操作和指标采样都不绕过资源引擎。
- 终端和 API 的状态不写入工作区外壳的公共 store，也不在 tmux-web 建立第二份设备事实源。

## 相关契约

- [tmux-web SPEC](../../../apps/tmux-web/SPEC.md)
- [tmux-web HTTP](../../../apps/tmux-web/server/HTTP.md)
- [位置 URI 契约](../location/URI-CONTRACT.md)
- [资源引擎契约](../../../packages/resource-engine/SPEC.md)
- [工作区模块契约](../../../packages/workspace-shell/MODULE-CONTRACT.md)
