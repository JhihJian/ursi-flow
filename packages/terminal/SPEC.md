---
parent: ../../SPEC.md
references:
  - ../../../packages/terminal-channel/SPEC.md
---

# 浏览器终端层

## 功能意图

三个模块都把同一个 CLI 放进浏览器终端里：`tmux-web` 跑远端 shell 与 tmux，`pi-web` 跑 `pi` TUI，`agy-web` 跑 `agy` TUI。它们需要的东西是同一套：xterm 初始化与主题、WebGL 与 DOM 之间的渲染器降级、列行稳定与 DPR 修复、选中即复制与 `Ctrl/Cmd+C`、OSC 52 剪贴板写入、OSC 7 工作目录、可点击的 URL 与文件路径、写入合并与同步更新区间、内嵌搜索面板。

这套东西先是实现在 `tmux-web` 里，然后 `pi-web` 与 `agy-web` 各自 fork 了一份并逐步退化：失去了稳定列行与 DPR 修复，也失去了搜索面板与路径链接。`@ursi/terminal` 把这部分收成一份，浏览器侧只用它。

**这个库只管终端，不管哪个 CLI。** WebSocket 地址怎么拼、握手参数带什么、会话身份叫什么、拿到 `meta` 帧要更新哪个状态，全归调用方。库对外只开两个口子：`connect(size)` 交出建连权，`onEvent(frame)` 交出宿主事件。

## 关键功能与验收

### 建桥

`openTerminalBridge(options)` 在给定挂载点上开一个 xterm，量出列行后调 `connect` 建连，返回桥接句柄。卸下时 `dispose()` 断开 socket、释放渲染器与 addon、清掉全局监听。面板从隐藏状态恢复可见时，调用句柄的 `refresh()` 重新 fit、修复 DPR 并完整重绘视口，再交还输入焦点。

#### 验收

- 桥接顺序是先量尺寸再建连：`connect` 收到的列行就是面板实测值，不是 `80×24`。
- `connect` 抛错时不抛给调用方，桥接退回 `error` 状态并给出错误文案。
- `dispose()` 之后不再有任何 `terminal.write`、socket 事件回调或定时器触发。
- 主题切换、激活切换都不重建 socket：只有 `dispose` 会断开。

### 尺寸同步

列行由 `TerminalFitter` 管：`ResizeObserver` 抖动时用连续两帧稳定值落盘；跨屏拖动与系统缩放改 `devicePixelRatio` 时用 `matchMedia` 单独盯一次。只有真的变了才发 `resize` 帧，拖拽期间只发最后一次。

#### 验收

- 同尺寸重复触发不发 `resize` 帧。
- 拖拽分隔条产生的多次尺寸变化合并成一次 `resize` 帧。
- WebGL 与 DOM 的 cell 尺寸不同，渲染器切换后重排、重绘并把新列行同步给宿主。

### 输出与控制帧

输出走二进制帧，控制走 JSON 文本帧，帧格式见 `@ursi/terminal-channel`。输出经 `createTerminalWriteBatcher` 合并后再写。

#### 验收

- 同一渲染帧内的多个输出块合成一次 `terminal.write`。
- DEC Mode 2026 同步更新区间（`\x1b[?2026h ... \x1b[?2026l`）内的数据等到结束标记一起写，跨块拆分的标记也能识别。
- 结束标记超时未到达时兜底 flush，画面不会永久冻结。
- 收到 `error` / `closed` 时先把缓冲写干净，再写事件行。
- 不识别的文本帧、非法 JSON 一律忽略，不影响输出。

### 终端习惯

选中即复制；`Ctrl/Cmd+C` 在有选中时复制、无选中时保持中断语义；OSC 52 写入剪贴板；OSC 7 上报工作目录；⌘/Ctrl+点击打开 URL 与文件路径。

#### 验收

- 复制成功回调空串，失败回调失败原因，不抛出。
- OSC 52 查询请求（`;?`）与非法 base64 返回 `null`，不写剪贴板。
- 路径链接支持 `:line` / `:col` 后缀，与同行的 HTTP URL 重叠时让位给 URL。

## 边界

- 不实现 WebSocket 服务端、不解析 URL、不做重连：连接生命周期归调用方。
- 不定义会话身份、不渲染侧栏与工具栏：那是各模块自己的界面。
- 不持有配置：字重字号与字体链取自挂载点的 computed style，取不到时用内置兜底。
- 需要 `@xterm/*` 与 React 作为 peer 依赖，面板样式经 `@ursi/terminal/style.css` 引入，避免各模块各打一份 xterm。

## 归属

- 父级：[ursi-flow](../../SPEC.md)。
- 使用方：`tmux-web`、`pi-web`、`agy-web` 的终端面板。
- 协议：[终端通道契约](../terminal-channel/SPEC.md)。
