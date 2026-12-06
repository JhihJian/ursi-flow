---
parent: ../../../packages/terminal/SPEC.md
references:
  - ../../../packages/terminal-channel/SPEC.md
  - ../../../packages/clipboard/SPEC.md
---

# `@ursi/terminal` 实现方案与测试映射

本文对应顶级规格 [packages/terminal/SPEC.md](../../../packages/terminal/SPEC.md)，记录 `@ursi/terminal` 精简后的 6 文件工程结构、公开 API 选型、状态机与资源托管机制、自包含样式规则、三个消费方的迁移接法，以及「SPEC 条款到测试用例」的一一映射。

---

## 一、6 文件架构与包配置

`packages/terminal/src/` 从原有的 16 个文件收口为 6 个核心文件（删除 `index.ts`、`color.ts`、`copy-shortcut.ts`、`fit.ts`、`http-url.ts`、`options.ts`、`osc7.ts`、`path-links.ts`、`prose-url.ts`、`renderer.ts`、`search.tsx`、`unicode.ts`）：

| 文件 | 职责 |
| --- | --- |
| `src/TerminalView.tsx` | 包主入口与声明式 React 组件：整合桥接生命周期、`visibility` 多标签保活、内嵌搜索栏、底部状态与复制提示条、链接悬停提示与渲染器角标，同时 re-export 底层桥接、批处理器、链接解析与主题工具 |
| `src/bridge.ts` | 核心终端桥接（`openTerminalBridge`）：初始化 `@xterm/xterm` 与官方 Addon、统一资源注册表 `cleanupFns`、WebSocket 状态机、输入输出帧与 OSC 52 / OSC 7 处理 |
| `src/batcher.ts` | 输出批处理器（`createWriteBatcher`）：同帧 chunk 合并与 DEC Mode 2026 同步更新区间缓冲 |
| `src/links.ts` | 轻量链接与路径识别（`extractTerminalHttpLinks`、`extractTerminalPathLinks`、`createTerminalLinkProvider`） |
| `src/theme.ts` | 静态亮暗双主题常量（`DARK_THEME`、`LIGHT_THEME`）与搜索装饰色 |
| `src/style.css` | 自包含样式：合并 `@xterm/xterm/css/xterm.css`、xterm 布局与输入法补丁、`data-theme` 变量及浮层定位 |

包配置关键约定（`packages/terminal/package.json` 与 `tsconfig.json`）：

- `exports`：`"."` 指向 `./src/TerminalView.tsx`，`"./style.css"` 指向 `./src/style.css`，`"sideEffects": ["./src/style.css"]`。
- 运行时依赖 `@ursi/clipboard` 与 `@ursi/terminal-channel`；`@xterm/xterm`、`@xterm/addon-fit`、`@xterm/addon-search`、`@xterm/addon-unicode11`、`@xterm/addon-webgl` 与 `react`、`react-dom` 声明为 `peerDependencies`，避免各应用打入多份实例。
- `tsconfig.json` 仅纳入 `src/**/*.ts`、`src/**/*.tsx`、`test/**/*.ts`、`test/**/*.tsx`（`preview/` 独立由 Vite 驱动，不进 `tsc` 检查）。

### 公开 API 选型与零私有字段约束

`packages/terminal/src/` 严格只使用 `@xterm/*` 公开 API，源码中不读写任何 `_` 私有字段（如 `_core`、`_renderer`、`_renderService`、`_gl` 等），也不向 `host.parentElement` 注入任何原生 DOM 节点：

1. **Unicode 宽度**：加载官方 `Unicode11Addon` 并设置 `terminal.unicode.activeVersion = '11'`。
2. **尺寸测量与防抖同步**：直接使用官方 `FitAddon`。`fitNow()` 仅在 `host.clientWidth > 0 && host.clientHeight > 0` 时调用 `fitAddon.fit()` 并经 `@ursi/terminal-channel` 的 `normalizeSize` 夹取（兜底 `FALLBACK_SIZE = { cols: 80, rows: 24 }`）。容器为 `0x0`（隐藏保活或无布局测试环境）时 `fitNow()` 返回 `null`，不发送 `resize` 帧。首次建连使用 `fitNow() ?? FALLBACK_SIZE`。`ResizeObserver`（带 `typeof ResizeObserver !== 'undefined'` 防护）在单次 `requestAnimationFrame` 内调用 `fitNow()`，通过 `80ms`（`RESIZE_DEBOUNCE_MS`）尾防抖发送 `resizeFrame`，并通知 `onSettled`。
3. **WebGL 降级**：`canUseWebgl()` 通过公开 `canvas.getContext('webgl2')` 与 `WEBGL_debug_renderer_info` 检测并排除软渲染器（`swiftshader`、`llvmpipe`、`softpipe` 等）后立即 `loseContext()`。支持时挂载 `new WebglAddon()` 并立即触发初始 `onRendererChange`；`onContextLoss` 触发时释放 `webglAddon` 引用并 `dispose()` 退回 DOM（60 秒窗口内丢失达 3 次则禁用本次重试），随后执行 `fitNow()` + `terminal.refresh(0, terminal.rows - 1)`，通知 `onRendererChange('dom')` 并在需要时同步新尺寸。
4. **搜索能力**：直接使用官方 `SearchAddon`（`findNext`、`findPrevious`、`clearDecorations`、`onDidChangeResults`），`TerminalView.tsx` 中的 `safeFind` 捕获无效正则过程中的 `only accepts positive integers` 瞬态异常。
5. **链接识别**：`links.ts` 通过 `terminal.buffer.active` 公开 API 跨软换行（`isWrapped`，上限 `MAX_WRAPPED_ROWS = 200` 与 `MAX_WRAPPED_CHARS = 20_000`）拼接逻辑行，实现 `ILinkProvider`。激活时要求 `event.metaKey || event.ctrlKey`，悬停提示通过 `onHoverLink` 回传给 `TerminalView` 声明式渲染。

---

## 二、静态主题定义（`src/theme.ts`）

删除动态算色模块 `color.ts`，`theme.ts` 直接定义出版物灰阶 + 六种低饱和印刷专色的静态 `ITheme` 常量：

- `DARK_THEME`：底色 `#1a1a1a`、前景色 `#e5e5e5`、选区 `#2b3c4d`、`overviewRulerBorder: 'transparent'`，最小对比度 `terminalMinimumContrastRatio(false) = 3`。
- `LIGHT_THEME`：底色 `#ffffff`、前景色 `#1a1a1a`、选区 `#b9cade`、`overviewRulerBorder: 'transparent'`，`white` 槽位取 `#b4b4b4` 保证反显与进度条在白底可见，最小对比度 `terminalMinimumContrastRatio(true) = 4.5`。
- 6 个静态滚动条 `rgba` 字面量：
  - 暗色：`rgba(229, 229, 229, 0.35)` / `0.55` / `0.7`
  - 亮色：`rgba(26, 26, 26, 0.35)` / `0.55` / `0.7`
- 搜索高亮 `DARK_SEARCH_DECORATIONS` 与 `LIGHT_SEARCH_DECORATIONS` 随亮暗主题切换，与选区色相区分。

---

## 三、桥接状态机与统一资源注册表（`src/bridge.ts`）

```mermaid
stateDiagram-v2
    [*] --> connecting: openTerminalBridge 测量 initialSize 后调 connect(size)
    connecting --> error: connect() 同步抛错 / onerror / 握手期 onclose / error 帧
    connecting --> live: socket.onopen（重测并按需补发 resizeFrame）
    live --> ended: closed 帧（先 batcher.flush 再 writeln）/ socket.onclose（先 flush）
    live --> error: error 帧（先 batcher.flush 再 writeln）/ socket.onerror
    connecting --> disposed: bridge.dispose()
    live --> disposed: bridge.dispose()
    ended --> disposed: bridge.dispose()
    error --> disposed: bridge.dispose()
```

核心不变量：

1. **统一资源注册表（`cleanupFns: Array<() => void>`）**：
   `terminal`、`fitAddon`、`searchAddon`、`unicodeAddon`、`linkProviderDisposable`、`selectionDisposable`、`titleDisposable`、`osc52Disposable`、`osc7Disposable`、`resizeRafId` / `resizeTimer`、`webglAddon` 与 `lossDisposable`、`dataDisposable`、`writeBatcher`、`resizeObserver` 以及 `activeSocket`（清理时将 `onopen`、`onmessage`、`onerror`、`onclose` 置 `null` 并调用 `close()`）全部注册进同一个 LIFO 列表。调用 `dispose()` 时按逆序安全释放全部资源。
2. **`connect(size)` 同步抛错隔离**：
   `try { socket = options.connect(initialSize) } catch` 捕获异常后置 `connectFailed = true` 并推进 `'error'` 状态，不向调用方 rethrow，返回安全无副作用的 `TerminalBridge` 句柄，且其 `dispose()` 仍可释放已创建的 xterm、addon 与 `ResizeObserver`。
3. **控制帧处理与多行消息归一化**：
   收到文本帧经 `parseEventFrame` 解析，合法帧派发 `onEvent`；无效 JSON 或未知类型静默忽略。收到 `error` / `closed` 帧时，先执行 `writeBatcher.flush()`，再在 `convertEol: false` 下将 `frame.message` 的 `\r\n|\r|\n` 统一替换为 `\r\n`，以 ANSI 颜色 `31`（错误）或 `33`（结束）调用 `terminal.writeln`，随后推进终态 `'error'` 或 `'ended'`。
4. **`socket.onclose` 消除假活与终态保护**：
   `onclose` 触发时必须先执行 `writeBatcher.flush()` 刷出积压输出。`setState` 守卫保证当前已处于 `'ended'` 或 `'error'` 时不再覆写状态；若此前仍为 `'connecting'` 则推进 `'error'`（默认消息 `'连接未建立即关闭'`），若为 `'live'` 则推进 `'ended'`。
5. **`dispose()` 幂等与静默**：
   置 `disposed = true` 后，一切写入、`onState` / `onEvent` / `onCwd` / `onTitleChange` / `onOpenPath` / `onCopyResult` / `onRendererChange` / `onSettled` / `onHoverLink` 回调与定时器均不再执行。
6. **输入背压与纯函数**：
   `sendInput` 在 `socket.bufferedAmount > MAX_BUFFERED`（1 MiB）时主动关闭 socket，否则按 `inputFrames(data)` 分片发送。导出纯函数 `isCopyShortcut`、`parseOsc7Cwd`、`decodeOsc52Payload`、`canUseWebgl`。

---

## 四、`WriteBatcher` 同步输出合并（`src/batcher.ts`）

`createWriteBatcher`（导出别名 `createTerminalWriteBatcher`）管理二进制输出缓冲：

1. **同帧合并**：默认通过 `requestAnimationFrame`（或回退 `setTimeout(..., 16)`）调度刷新。单块输出直接零拷贝透传给 `options.write(payload)`，多块合并为一个连续 `Uint8Array`。
2. **DEC 2026 同步更新区间**：逐字节扫描前缀 `SYNC_PREFIX = [0x1b, 0x5b, 0x3f, 0x32, 0x30, 0x32, 0x36]`（`\x1b[?2026`），支持跨 chunk 拆分。识别到 `h`（`0x68`）置 `inSyncUpdate = true`，取消帧调度并启动兜底定时器（默认 `syncTimeoutMs = 64`）；识别到 `l`（`0x6c`）置 `inSyncUpdate = false`，清除定时器并调度帧写出。
3. **上限保护与状态复位**：积压字节达到 `maxPendingBytes`（默认 `256 * 1024`）时立即 `flush()`。每次 `flush()` 与 `dispose()` 都清零 `inSyncUpdate = false` 与 **`syncMatchIndex = 0`**，防止超时截断的半截前缀污染后续数据包。

---

## 五、声明式 `<TerminalView />` 与自包含样式（`src/TerminalView.tsx`、`src/style.css`）

### `<TerminalView />` 生命周期与交互

- **稳定建桥**：`connect`、`onReady`、`onState`、`onEvent`、`onCwd`、`onTitleChange`、`onOpenPath`、`onCopyResult`、`onRendererChange`、`onSettled` 均经 ref 持有最新值；建桥 `useEffect` 仅在挂载/卸载时运行，不会因 `active`、`light`、`fontSize` 或回调引用变化重建 WebSocket（会话重建由调用方切换组件 `key` 控制）。
- **多标签保活**：根容器始终通过 `style.visibility = active ? 'visible' : 'hidden'` 控制显隐，保持盒模型尺寸不变，防止非激活标签被误缩尺寸；`active` 切为 `true` 时经 `requestAnimationFrame` 触发 `bridge.refresh()` 与 `bridge.focus()`。
- **内置搜索栏**：`onKeyDownCapture` 仅在 `active === true` 时拦截 `Ctrl/Cmd+F` 并 `stopPropagation()`，避免抢占宿主快捷键；支持 `Aa` 区分大小写、`.*` 正则、`Enter` / `Shift+Enter` 导航、`Esc` 关闭并调用 `bridge.focus()` 归还焦点。
- **底部提示条与扩展槽**：`.ursi-terminal-banner` 统一承接 `connecting`、`ended`、`error` 状态文案以及 1600ms 短时复制反馈（`.is-ok` / `.is-error`）；`.ursi-terminal-renderer`（由 `showRenderer` 控制）在右上角显示 `WebGL` / `DOM`；`.ursi-terminal-link-tooltip` 渲染在 `.ursi-terminal-stage` 内；支持 `header` 顶槽、`children` 尾槽与 `onContextMenu` 回调。

### `src/style.css` 自包含规则

- 顶部直接 `@import '@xterm/xterm/css/xterm.css';`，由 `TerminalView.tsx` 导入并配合打包器去重。
- 根容器基础样式使用零特异性 `:where(.ursi-terminal)` 并设置 `box-sizing: border-box`，确保消费方 `.tmux-terminal-pane` / `.pi-tui-pane` / `.agy-terminal-pane` 的 `position: absolute; inset: 0;` 无论样式导入顺序如何都稳定生效。
- **`.ursi-terminal-host` 严禁设置 `padding`**：`@xterm/addon-fit` 从 `parentElement` 读取盒尺寸且不扣减父元素 padding，所有内边距统一放在消费方外层容器类上。
- 内嵌 xterm 修复：`.xterm { height: 100%; }`、`.xterm-viewport { background-color: transparent; overflow-y: scroll; }`、`.xterm-slider { border-radius: 4px; }`、`.xterm-helpers { left: 0; }`（输入法候选框定位）、`.xterm-helper-textarea { caret-color: transparent; }`（隐藏辅助输入原生光标）。
- 内部主题变量 `--ut-surface`、`--ut-ink`、`--ut-muted`、`--ut-line`、`--ut-danger`、`--ut-ok` 随容器 `data-theme="light|dark"` 自动切换，不再依赖外部 `--ursi-terminal-*` 变量。

---

## 六、预览页与消费方集成

### `preview` 预览页

- `vite.preview.config.ts` 启动于 `0.0.0.0:5176`（`npm run dev -w @ursi/terminal`），不进入正式构建与 `tsc` 范围。
- `preview/main.tsx` 先引入 `../src/style.css` 再引入 `./preview.css`，与真实消费方保持同一样式加载顺序；内置纯浏览器端 Mock PTY WebSocket，支持输入回显、`help` / `sync`（DEC 2026）/ `osc7` / `title` / `clear` 命令、双标签 `active` 切换保活、主题与字号切换、`showRenderer` 角标、链接点击日志以及模拟关闭/异常控制。

### 三个消费方迁移结果

| 消费方 | 清理与替换内容 | 保留的业务扩展 |
| --- | --- | --- |
| `apps/tmux-web` | `TerminalPane.tsx` 改用 `<TerminalView />` 与 `TerminalViewHandle`；`TmuxWorkspaceArea.tsx` 移除 `searchKey` 透传；`module.css` 删除 `--ursi-terminal-*` 及重复 `.xterm*` / `.tmux-banner*` 规则 | `sessionKey` 重建身份、卸载置 `'closed'`、`header={<WindowBar />}`、`<ContextMenu />`、`onOpenPath`（拼 `ssh://` URI 调 `host.openInFiles`）、`.tmux-terminal-surface` 外层留白 |
| `apps/pi-web` | 删除 `web/src/terminal-bridge.ts`；`PiTuiWorkspace.tsx` 直接渲染 `<TerminalView className="pi-tui-pane" />`；`module.css` 移除旧变量与 banner，将 `padding: 6px 8px` 置于 `.pi-tui-pane`；`module.test.tsx` 改为 mock `@ursi/terminal` | `onReady` 句柄映射供 `/compact` / `/model` / `Esc` 按钮调用 `sendInput` + `focus`；`onState('ended')` 关闭标签并回到草稿页 |
| `apps/agy-web` | 删除 `web/src/terminal-bridge.ts`；`module.tsx` 直接渲染 `<TerminalView showRenderer className="agy-terminal-pane" />`；`module.css` 移除旧变量、banner 与 renderer 样式，将 `padding: 6px 8px` 置于 `.agy-terminal-pane` | `onReady` 句柄映射供 `/context` / `/compact` / `Esc` 按钮调用 `sendInput` + `focus`；`onState` 更新标签运行态 |

---

## 七、SPEC 条款到测试用例 1 对 1 映射

| SPEC 条款 | 测试文件 | 对应测试用例名称与验证要点 |
| --- | --- | --- |
| **A1** | `test/bridge.test.ts` | `先测量真实尺寸再调用 connect(size)，0x0 时回落 80x24；ResizeObserver 在 0x0 时不误发 80x24` |
| **A2** | `test/bridge.test.ts` | `connect(size) 同步抛错时不向外 rethrow，转为 error 状态且 dispose() 释放全部资源` |
| **A3** | `test/bridge.test.ts` | `socket.onerror 与握手期 onclose 正确进入 error 并随 dispose() 释放资源` |
| **A4** | `test/bridge.test.ts` | `dispose() 幂等、解绑 socket 全部事件并保证之后零写入/零回调/零定时器` |
| **A5** | `test/terminal-view.test.tsx` | `挂载后呈现 data-theme="dark\|light"，且 active/light/fontSize/回调切换均不重建 WebSocket` |
| **S1** | `test/bridge.test.ts` | `ResizeObserver 经单次 rAF 测量与 80ms 尾防抖发送 resizeFrame(normalizeSize(...))` |
| **S2** | `test/bridge.test.ts`、`test/terminal-view.test.tsx` | `先测量真实尺寸再调用 connect(size)，0x0 时回落 80x24；ResizeObserver 在 0x0 时不误发 80x24`；`挂载后呈现 data-theme="dark\|light"，且 active/light/fontSize/回调切换均不重建 WebSocket` |
| **S3** | `test/terminal-view.test.tsx`、`test/bridge.test.ts` | `支持 showRenderer 角标、header/children 槽位、onContextMenu 与容器内声明式链接悬停提示`；`packages/terminal/src 源码不依赖任何 _ 私有字段且不注入 host.parentElement` |
| **O1** | `test/write-batcher.test.ts` | `同一帧内的多次 push 合并为一次 write（单块零拷贝、多块合并）`；`dispose() 取消已调度的帧与同步定时器，并忽略后续 push 与 flush` |
| **O2** | `test/write-batcher.test.ts` | `检测到 DEC 2026 同步更新区间（含跨 chunk 拆分）时取消帧调度并等待结束标记再统一写入`；`DEC 2026 超时 flush() 自动写入并清零 syncMatchIndex，后续 chunk 不会被残留前缀误判`；`超出 maxPendingBytes 时立即 flush（含 DEC 2026 区间内）` |
| **O3** | `test/bridge.test.ts` | `socket.onclose 先执行 batcher.flush() 再推进 ended 状态，且不覆写既有终态`；`error / closed 控制帧先 flush 缓冲输出，再写 \r\n 归一化彩色消息并推进终态` |
| **O4** | `test/bridge.test.ts` | `error / closed 控制帧先 flush 缓冲输出，再写 \r\n 归一化彩色消息并推进终态`（经 `parseEventFrame` 过滤非法文本帧） |
| **O5** | `packages/terminal/src/bridge.ts` + 预览页 | 加载官方 `Unicode11Addon` 并置 `terminal.unicode.activeVersion = '11'`，在 `packages/terminal/preview` 实测中文与绘文字对齐 |
| **I1** | `test/bridge.test.ts` | `isCopyShortcut: Ctrl+C / Cmd+C 判为复制，其它组合键与字符不误判` |
| **I2** | `test/bridge.test.ts`、`test/terminal-view.test.tsx` | `decodeOsc52Payload: 正确解码 ASCII 与 UTF-8 中文/Emoji 载荷`；`底部连接状态条（connecting/live/ended/error）与复制结果短时提示` |
| **I3** | `test/bridge.test.ts` | `parseOsc7Cwd: 解析标准 file://host/path 并还原 percent-encoding，拒绝非法输入` |
| **I4** | `test/links.test.ts` | `识别 HTTP/HTTPS 链接并校验词边界`；`遇到中文标点与分隔符自动截断`；`裁剪尾随 ASCII 标点与未配对括号/引号，同时保留 IPv6 合法地址`；`Cmd/Ctrl+click 触发 HTTP window.open 与 onOpenPath，普通点击不触发`；`跨软换行（isWrapped）拼接逻辑行并在 hover/leave 时通知提示，且不注入任何 DOM 节点`；`前置空行后接 isWrapped 续行时不在空行上误报链接` |
| **I5** | `test/links.test.ts` | `提取绝对路径与相对路径并解析 :line 与 :line:col`；`支持 ./ 与 ../ 开头的路径并忽略数字分数/日期与被 URL 占用的区间`；`Cmd/Ctrl+click 触发 HTTP window.open 与 onOpenPath，普通点击不触发` |
| **I6** | `test/links.test.ts`、`test/terminal-view.test.tsx`、`test/bridge.test.ts` | `跨软换行（isWrapped）拼接逻辑行并在 hover/leave 时通知提示，且不注入任何 DOM 节点`；`前置空行后接 isWrapped 续行时不在空行上误报链接`；`支持 showRenderer 角标、header/children 槽位、onContextMenu 与容器内声明式链接悬停提示`；`packages/terminal/src 源码不依赖任何 _ 私有字段且不注入 host.parentElement` |
| **V1** | `test/terminal-view.test.tsx` + `src/style.css` | `挂载后呈现 data-theme="dark\|light"，且 active/light/fontSize/回调切换均不重建 WebSocket`（`TerminalView.tsx` 顶层自包含导入 `style.css`，`:where(.ursi-terminal)` 与 `.ursi-terminal-host` 无 padding 约束） |
| **V2** | `test/terminal-view.test.tsx` + `src/theme.ts` | `挂载后呈现 data-theme="dark\|light"，且 active/light/fontSize/回调切换均不重建 WebSocket`（验证静态 `LIGHT_THEME` / `DARK_THEME` 切换背景与主题属性） |
| **V3** | `test/terminal-view.test.tsx` | `Ctrl/Cmd+F 搜索交互：active=false 时不打开，active=true 支持大小写/正则/Enter/Shift+Enter/Esc 归还焦点`；`开启正则搜索后输入未闭合正则（如 [）不抛出未捕获 SyntaxError 导致视图崩溃` |
| **V4** | `test/terminal-view.test.tsx` | `底部连接状态条（connecting/live/ended/error）与复制结果短时提示`；`支持 showRenderer 角标、header/children 槽位、onContextMenu 与容器内声明式链接悬停提示` |
