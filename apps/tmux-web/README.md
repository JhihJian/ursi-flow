# tmux-web

浏览器 tmux 终端：设备清单来自 fs-web，点设备即在远端 PTY 里 attach tmux 会话，会话持久化由远端 tmux 承担。本模块不持有设备数据，连接的新建、编辑、删除、导入与自检都在 fs-web 的「设备」对话框里。既可独立运行（vite 5193），也作为 ursi-flow 工作区的一栏模块（`@ursi/tmux-web/module`）接入，两端共用同一套组件。

## 组成

- `server/`：Rust 服务（axum + portable-pty）。托管静态页面、转发设备清单、tmux 会话与 window 操作、设备资源采样、WebSocket 终端桥；默认向 `http://127.0.0.1:8199/api/fs-web`（可通过 `FS_WEB_HOST`、`FS_WEB_PORT` 覆盖）查设备与 ssh 参数（ssh 参数进程内缓存 60 秒、按设备单飞，设备清单不缓存），进程内没有数据库。WS 握手即在本地 PTY 中启动系统 `ssh -tt` 子进程并 attach 远端 tmux，服务端不维护会话状态，认证、跳板、`~/.ssh/config` 全部交给 OpenSSH 自身。资源采样每次请求跑一轮独立批量 ssh，读远端 `/proc`、`ps` 并用通道一问一答量延迟。接口契约见 [server/HTTP.md](server/HTTP.md)。
- `web/`：React + TypeScript + Vite 前端。xterm.js 终端面板，出版物风格界面（与 todo-web 一致）。侧栏 `components/DeviceTree.tsx` 只消费 fs-web 的设备清单并按选中设备展开与刷新 tmux 会话，右键菜单为 `Open`、`New session`、`Remove session`、`Refresh devices`。状态栏在终端已连接时缩略显示 CPU / 内存 / 延迟，终端区右侧的资源面板（`components/ResourcePanel.tsx`）按设备展示内存构成条、CPU 使用率与 1/5/15 分钟负载、内存、磁盘、延迟与网卡速率、内存前 5 进程，各项带走势线。终端渲染层在 `web/src/terminal/`：主题与最小对比度、实测 cell 尺寸的 fit 调度、WebGL 策略、Unicode 宽度与链接解析。
- `web/src/tmux-context.tsx`：模块的 controller（API 通道 + zustand store）工厂。store 以设备名为键，终端标签 key 为 `${device}/${session ?? 'main'}`，`commands` 只导出 `openTerminal({ device, cwd })`（设备清单用 fs-web 的 `commands.listDevices`，本模块不代理）。API 前缀与 localStorage 键都由创建参数注入，不设模块级单例；独立入口传 `/api`，工作区嵌入由宿主传 `/api/tmux-web`（vite 代理重写回 8091 的 `/api`，HTTP 与 WS 同规则）。

## 渲染层来源

终端渲染细节移植自 [orca](https://github.com/stablyai/orca) 的 `src/renderer`（MIT，Copyright (c) 2026 Lovecast Inc.），针对浏览器环境做了裁剪：

- `terminal/fit.ts`：`StableCellFitAddon` 与 `terminalGridSizeForBox` 来自 `pane-manager/terminal-fit`，另加两帧稳定的 fit 调度。
- `terminal/renderer.ts`：WebGL 可用性判定、上下文丢失降级与 DPR 修复来自 `pane-manager/terminal-rendering`。
- `terminal/unicode.ts`：Unicode 11 + ZWJ 宽度 provider，来自 `shared/terminal/appearance/terminal-unicode-provider.ts`。
- `terminal/theme.ts`、`terminal/color.ts`：最小对比度取值与滚动条按前景对比度染色的算法来自 orca 的 `terminal-themes` 与 `appearance/terminal-appearance.ts`；ANSI 调色板改为本模块自有的灰阶 + 低饱和专色方案，与页面排版同源。
- `terminal/search.tsx`：搜索面板交互与装饰高亮，来自 `components/terminal-pane/search`。
- `terminal/links.ts`、`terminal/http-url.ts`、`terminal/prose-url.ts`：跨行 URL 识别与悬停提示，来自 `components/terminal-pane/links` 与 `shared/terminal/links`（去掉了 orca 的硬换行启发式）。

## 运行

```sh
# 服务端（默认 0.0.0.0:8091，设备数据来自 fs-web）
cargo run -p tmux-web-server

# 前端开发（vite 5193，/api 代理到 8091，WS 同样代理）
cd web && npm run dev

# 生产：构建前端后由服务端托管，或直接
cargo build --release --manifest-path apps/tmux-web/Cargo.toml
```

环境变量：

- `PORT`：服务端口，默认 8091。
- `HOST`：监听地址，默认 `0.0.0.0`。
- `FS_WEB_HOST` / `FS_WEB_PORT`：fs-web 地址与端口，默认 `127.0.0.1` / `8199`。fs-web 不可达时不阻塞启动，涉及设备的接口返回 503 `fs_unavailable`。
- `TMUX_WEB_STATIC_DIR`：静态目录覆盖，默认 `web/dist`。

工作区嵌入无需单独启动前端：宿主 shell-web 的 vite 把 `/api/tmux-web/*`（含 WS）代理到 8091 并重写为 `/api/*`，目标可用 `TMUX_WEB_API` 环境变量覆盖。

功能边界与验收见 [SPEC.md](SPEC.md)。
