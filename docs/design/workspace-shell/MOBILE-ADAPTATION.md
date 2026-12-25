# 工作区移动端适配设计

## 1. 目标与取舍

让 `ursi-flow` 在手机与触屏平板上获得接近原生伴侣 App 的交互体验，同时保持桌面端三栏工作台零回退。

参考开源项目 `stablyai/orca` 的实践（薄客户端、Chat/Raw Terminal 区分、终端辅助键栏、避开多端 Resize 抢占与中文 IME 冲突），本仓库采用 **双形态 Web 外壳（DesktopSurface + MobileSurface）**：不另建 React Native 工程，复用全部模块契约、`@ursi/location`、`@ursi/resource-engine` 与 `tmux` 持久化会话。

## 2. 形态判别

由 `@ursi/workspace-shell` 统一提供 `useLayoutMode()`，返回 `'desktop' | 'compact'`：

- 视口宽度 `< 768px`：强制 `compact`。
- 触控主指针（`pointer: coarse`）且视口宽度 `< 1024px`：进入 `compact`，确保热区与底部操作栏可用。
- 其余情况（含配键鼠的平板横屏与桌面）：保持 `desktop`。

## 3. 核心架构与交互改造

### 3.1 移动外壳（`MobileSurface`）

- 采用 `100dvh`、`env(safe-area-inset-top/bottom)` 与 `visualViewport` 实时监听，软键盘弹起时收缩主内容高度，避免底部输入框与终端末行被遮挡。
- 将桌面三栏拆解为 **单列焦点视图 + 底部导航栏**（左侧启用模块 + 右侧常驻模块 + 更多）。
- 模块内部遵循 **两级下钻**：默认显示模块导航列表（sidebar slot），选中项或打开伴随文件时切入详情工作区（workspace slot），顶部提供返回按钮与当前模块标题。

### 3.2 PTY 多端 Resize 仲裁（`@ursi/pty-relay`）

- 按 `sessionId` 维护共享会话的 `resizeOwner` 连接集合。
- 客户端建连时通过查询参数声明 `resizeMode`：
  - `auto`（桌面默认）：无 owner 时自动获得控制权并允许 resize。
  - `mirror`（移动默认）：只读跟随现有会话尺寸，忽略本连接的 resize 帧，防止手机打开或弹软键盘时压毁桌面端 `tmux` 排版。
  - `claim`：主动接管当前会话尺寸控制权并应用本端尺寸。
- 移动端在 `pane-web` 顶部提供「适应本屏 / 跟随桌面」一键切换。

### 3.3 终端移动端体验（`@ursi/terminal` + `pane-web`）

- 触控设备上默认使用 **DOM 渲染器**（规避移动端 WebGL 上下文上限与后台切回黑屏），关闭 `onSelectionChange` 自动复制以防滑动误触。
- 底部挂载 **MobileTerminalDock**：
  - **Compose 多行中文输入栏**：使用原生 `<textarea>` 完整支持拼音 IME、语音输入与多行粘贴，点击发送后写入终端并回车。
  - **终端辅助键栏**：提供 `Esc`、`Tab`、`⇧Tab`、`^C`、方向键、`Enter` 以及粘滞修饰键 `Ctrl` / `Alt`。
- 监听 `visibilitychange` 与 `online`，从后台切回且连接已断开时自动重连。

### 3.4 交互原语与业务模块

- `@ursi/sidebar` 的 `ContextMenu` 在 `compact` 视口下自动降级为底部 **Bottom Sheet**（带半透明遮罩与 `>= 44px` 触控项高度）。
- `fs-web` 在 `compact` 模式下不加载 `monaco-editor`，改为轻量 `<textarea>` 纯文本编辑与现有 Markdown/图片/HTML/Diff 预览。
- `todo-web` 在触控环境下提升按钮与行高热区，避免输入聚焦触发 iOS 自动缩放。
