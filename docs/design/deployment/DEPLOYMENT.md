# 单机部署方案

> [!NOTE]
> **v0.5.0 现状说明**：当前 `deploy/services.json` 已收敛为 5 个托管服务：`fs-web`（8199）、`flow-web`（8094）、`pane-web`（8101）、`review-web`（8097）、`todo-web`（8090）（后新增 `worklog-web`）。`kb-web`、`router-web`、`draw-web`、`tmux-web`、`pi-web`、`agy-web` 已迁入 `deprecated/` 并从默认部署清单与 `kb`/`kb-mcp`/`draw` 工具软链安装逻辑中移除；`extensions/dae-web` 已从本仓移除。本文下方历史章节中的十一个服务/旧前缀示例以 `deploy/services.json` 与 `apps/shell-web/vite.config.ts` 为准。
>
> **Node 24 基线现状**：根 `package.json` 声明 `engines.node >=24 <25`。本机 `~/.local/bin/node` 已指向 `/opt/homebrew/opt/node@24/bin/node`（`v24.22.3`），但部分非交互 shell 的 `PATH` 仍以 `/opt/homebrew/opt/node@22/bin:/opt/homebrew/bin:...` 开头，会优先命中 `v22.23.5`。建议在开发环境将 `~/.local/bin` 或 `/opt/homebrew/opt/node@24/bin` 置于 `PATH` 之前，部署脚本也会显式把 `/opt/homebrew/opt/node@24/bin` 放在最前。

## 目标与边界

把仓库里需要长期在线的 Web 应用部署到一台 Linux 或 macOS 主机上：Linux 用 systemd 用户服务，macOS 用 launchd 用户代理，都在登录后常驻并自恢复。浏览器只认一个工作台入口，另留 dae 观察台一个独立入口。

在仓库根目录直接执行 `deploy/deploy.sh` 即可完成构建、配置渲染、服务安装与启动。所有运行期写入集中在 `URSI_HOME`（默认 `~/.ursi`），入口地址与端口由 `~/.ursi/deploy/deploy.env` 覆盖，服务单元与 Caddy 配置在安装时按当前环境渲染。

不做容器化、多机编排、镜像发布与产物打包，也不做多个版本目录与原子切换：回滚是把仓库检出到上一版再发一次。沙箱平台（需要 Docker 与 Gateway）、mcp-web（自带打包发布路线）不在范围内。

## 前提

| 项 | 要求 |
| --- | --- |
| 系统 | Linux 或 macOS，脚本按 `uname -s` 选择服务管理器 |
| 服务管理 | Linux：systemd 用户实例可用（`systemctl --user` 能执行）、`loginctl` 可查；macOS：`launchctl` 的 `user/$(id -u)` 域可用 |
| Node | 24（各包 `engines` 限定 `>=24 <25`），构建与运行共用同一个二进制 |
| Caddy | 2.x，需要 `handle`、`handle_path`、`uri replace`、`encode` 指令 |
| 构建环境 | Rust 稳定版工具链、可访问 npm 与 GitHub `git` 依赖；macOS 另需 Xcode Command Line Tools（`rusqlite` 的 bundled 特性要 `cc`） || 运行环境 | OpenSSH 客户端、curl（冒烟用）、可写的用户 home、可选 dae（只影响 dae-web） |
| 后台常驻 | Linux 建议开启 linger，否则用户注销后单元会停止；macOS 需该用户登录后代理才会加载 |

## 参数

`deploy/deploy.env.example` 是模板，复制为 `~/.ursi/deploy/deploy.env` 后按需修改。本机覆盖放树外而不是树内：发布树是 git 检出，树内文件不跟着版本走。脚本按 `参数 > 环境变量 > 默认值` 的顺序取值。

| 键 | 默认值 | 作用 |
| --- | --- | --- |
| `URSI_HOME` | `$HOME/.ursi` | 运行数据、渲染配置的唯一根目录 |
| `ENTRY_ADDR` | `:8095` | Caddy 入口监听地址，端口冲突时改这里 |
| `BACKEND_HOST` | `127.0.0.1` | 十个后端的监听地址 |
| `TODO_PORT` | `8090` | todo-web |
| `SSH_PORT` | `8091` | tmux-web（变量名保留旧名） |
| `FLOW_PORT` | `8094` | flow-web |
| `PI_WEB_PORT` | `8093` | pi-web（配置、对话、会话浏览） |
| `AGY_WEB_PORT` | `8096` | agy-web（Antigravity CLI 会话、无头任务与 TUI 终端桥） |
| `FS_PORT` | `8199` | fs-web |
| `REVIEW_PORT` | `8097` | review-web |
| `KB_PORT` | `8098` | kb-web（卡片盒知识库） |
| `ROUTER_PORT` | `8099` | router-web（任务路由与把关台） |
| `DRAW_PORT` | `8100` | draw-web（白板：集合与画布） |
| `RUNS_RETENTION_DAYS` | `30` | flow-web 运行日志保留天数 |
| `JOURNAL_RETENTION_DAYS` | `14` | systemd 用户日志保留天数（macOS 忽略） |
| `JOURNAL_MAX_SIZE` | `512M` | systemd 用户日志上限（macOS 忽略） |
| `NODE` | PATH 里的 `node` | 单元里写入该绝对路径。`deploy.sh` 校验它是 24，构建与运行必须是同一个二进制 |
| `CADDY` | PATH 里的 `caddy` | 入口单元与配置校验使用 |
| `SERVICE_PATH` | Homebrew、`~/.local/bin` 与系统目录 | 仅 macOS：写进 launchd 代理的 `PATH` |
| `FS_WEB_DEVICES_DB` | 单元渲染为 `$URSI_HOME/fs-web/devices.db` | 不是 `deploy.env` 键：fs-web 的设备库路径（设备注册表） |
| `TMUX_WEB_STATIC_DIR` | 单元渲染为 `apps/tmux-web/web/dist` | 不是 `deploy.env` 键：tmux-web 的静态产物目录 |

渲染产物：Caddy 配置在 `$URSI_HOME/deploy/Caddyfile`，systemd 单元在 `$XDG_CONFIG_HOME/systemd/user/`，launchd 代理在 `~/Library/LaunchAgents/`（各自只从那里加载）。版本记录在 `$URSI_HOME/deploy/releases.log`。仓库目录或 Node 路径变了，重跑脚本即可重新渲染。

## 关键决定

### 统一入口用 Caddy

工作区各模块都以同源前缀 `/api/...` 访问后端，前缀表本来就写在 `apps/shell-web/vite.config.ts` 的开发代理里。生产侧需要的静态托管、SPA 回退、WebSocket 升级与 SSE 直通，Caddy 一页配置即可覆盖；再写一个 Node 网关等于把代理、升级、回退重复实现一遍。

代价是路由表存在两份：开发期在 `vite.config.ts`，生产在 `deploy/services.json`（由 `deploy/render.mjs` 渲染为 `Caddyfile`）。新增模块前缀时两处都要改，这一条写进模块接入检查项。

### 后端收敛到回环，另留 dae 观察台一个入口

- 十个后端只服务入口，绑 `BACKEND_HOST`。Node 服务用各自的 `*_HOST` 变量，三个 Rust 服务用 `HOST`（默认 `0.0.0.0`，独立启动行为不变），部署时统一传回环地址。
- dae-web 单独监听：它的配置写操作只认 `req.socket.remoteAddress` 是真实回环对端（`apps/dae-web/server/src/server.ts:38`），经反代后所有来源都变成回环地址，这道限制会失效。它本来也不在工作区里，独立成门没有损失。

### 运行期写入只有一个根目录

除服务单元文件（systemd 单元或 launchd 代理）、`~/.local/bin/kb`、`~/.local/bin/kb-mcp`、`~/.agents/skills/kb` 与服务日志这几个系统位置外，所有数据、状态、缓存与渲染配置都落在 `URSI_HOME`。构建产物留在发布树内，不进入 `URSI_HOME`：它们可重建，身份是发布树的某个 git commit，不属于运行数据。

| 路径 | 内容 | 增长特点 |
| --- | --- | --- |
| `$URSI_HOME/todo/todo.db` | 待办库 | 随任务与记录增长，通常 MB 级 |
| `$URSI_HOME/flow/` | Flow 包（用户编写） | 用户维护，不由服务写入 |
| `$URSI_HOME/flow-web/` | 设置与运行日志 | 每次运行一个目录，需要按天清理 |
| `$URSI_HOME/fs-web/workspaces.json` | 文件模块目录清单 | 很小 |
| `$URSI_HOME/fs-web/devices.db` | 设备注册表（连接表） | 条目数决定，很小 |
| `$URSI_HOME/kb/` | 结构化 Markdown 知识库 Git 仓库（用户与 Agent 维护）。根目录 `AGENTS.md` 由代码生成，随每次确认入盒一起提交 | 纯文本，很小，卸载时保留 |
| `$URSI_HOME/kb-web/` | 知识库绑定目录配置（`config.json`）与提交幂等回执记录（`idempotency/`） | 体积很小 |
| `$URSI_HOME/router-web/` | 路由工单、批注与执行器预设规则 | 随工单增长，MB 级 |
| `$URSI_HOME/draw-web/draw.db` | 白板集合与画布（场景 JSON 整块存 sqlite） | 随画布数量与图片增长，MB 级 |
| `$URSI_HOME/pi-web/` | pi home 清单、扫描索引、侧栏偏好、模型目录缓存 | 索引与缓存可重建，清单与偏好不可 |
| `$URSI_HOME/deploy/` | 渲染出的入口配置、本机覆盖 `deploy.env`、发布锁目录 `.lock`（含持有者 pid，退出自动清）与版本记录 `releases.log` | 固定四个文件 |
| `$URSI_HOME/logs/` | 仅 macOS：十一个 launchd 代理的 stdout/stderr | 固定十一个文件，需要人工清理 |

各模块的状态位置由环境变量指定，单元里统一指向 `URSI_HOME`，因此换目录只需要改一个值：`URSI_DATA_DIR`、`FLOW_WEB_HOME`、`FLOW_WEB_STATE`、`FS_WEB_STATE`、`PI_WEB_STATE`。

`~/.pi/agent` 是唯一在 `URSI_HOME` 之外的运行写入：它是 Pi 的 home，与 pi CLI 共用，pi-web 按 Pi 自己的规则把会话写进其中的 `sessions/`。把它搬进 `URSI_HOME` 会让 CLI 与浏览器看到两份配置，因此保持原位，归属与清理都交给 Pi 使用者。

### macOS 用 launchd 用户代理

macOS 没有 systemd，脚本按 `uname -s` 换实现，服务清单、占位符、构建步骤与冒烟项都不变，差异只有三处：

- 单元由 `deploy/render.mjs` 根据 `deploy/services.json` 渲染为 `com.ursi.*.plist`，装到 `~/Library/LaunchAgents`，用 `launchctl bootstrap user/$(id -u)` 引导、`launchctl bootout user/$(id -u)/<label>` 停止；标签前缀 `com.ursi.`。
- 代理必须带 `LimitLoadToSessionType=Background`。没有图形登录会话时 `gui/` 域不存在，只有 Background 类型的代理能装进 `user/` 域并常驻，否则 `bootstrap` 直接失败。
- launchd 代理不继承登录 shell 的环境，环境变量要显式写在 plist 里（含 `PATH`）；stdout/stderr 落到 `$URSI_HOME/logs/*.log`，因为 macOS 没有 journald。

没有 root 时不装 LaunchDaemon：十一个服务都以登录用户身份运行，读该用户的 `~/.ssh`、`~/.pi/agent` 与 `~/.gemini/antigravity-cli`，装成 root 服务反而要重新处理归属。代价是整机重启后要等该用户登录一次才会加载代理，脚本预检对没有图形会话的主机给出这条警告。

`~/.gemini/antigravity-cli` 是第二个在 `URSI_HOME` 之外的运行目录：它是 agy CLI 的 home，agy-web 只读其中的 `presence/`、`conversation_summaries.db` 与 `brain/`，写入一律归 agy CLI 与它的心跳插件。与 `~/.pi/agent` 同理保持原位。

### 产物留在发布树内，版本是发布树的 HEAD

不建发布目录、不打包产物：脚本在发布树里原地构建，服务单元指向树内路径。成功发布后在 `$URSI_HOME/deploy/releases.log` 记录当前 HEAD。部署失败时直接中断并保留现场以便排障，不再自动回滚工作区。

发布期间先停服务再构建，避免旧进程读到半成品静态产物。单机自用场景下，接受每次发布一到两分钟的中断，停服时长等于构建时长。

只构建被服务的产物。`shell-web` 的模块导出指向各包的 `src/module.tsx`（见各 `web/package.json` 的 `exports`），构建时直接从源码编译，因此不需要预先构建各模块自己的 `web/dist`；那些页面只在单独打开对应后端端口时才有用，不进入发布流程。例外是 `@ursi-sandbox-web/module.css`：它的 exports 指向 `dist/module.css`（Tailwind 产物），发布脚本先跑一次 `npm run build:css` 再构 `shell-web`。pi-web、agy-web、kb-web、router-web、draw-web 的页面是独立 vite 应用，由各自服务端托管 `web/dist`，发布脚本逐个构建。draw-web 的编辑器按需分块，只在打开画布时下载，字体走 `/api/draw-web/fonts/` 从 npm 包里直读，不进构建产物。

## 运行拓扑

| 进程 | 监听 | 启动命令（相对 `RELEASE_LINK`） | 数据 |
| --- | --- | --- | --- |
| Caddy 入口 | `ENTRY_ADDR` | `caddy run --config $URSI_HOME/deploy/Caddyfile` | 无 |
| todo-web-server | `BACKEND_HOST:TODO_PORT` | `target/release/todo-web-server` | `$URSI_HOME/todo/todo.db` |
| tmux-web-server | `BACKEND_HOST:SSH_PORT` | `target/release/tmux-web-server` | `~/.ssh` |
| flow-web | `BACKEND_HOST:FLOW_PORT` | `node src/main.ts` | `$URSI_HOME/flow`（只读）、`$URSI_HOME/flow-web` |
| pi-web | `BACKEND_HOST:PI_WEB_PORT` | `node src/server.ts` | `$URSI_HOME/pi-web`、`~/.pi/agent` |
| agy-web | `BACKEND_HOST:AGY_WEB_PORT` | `node src/server.ts` | `~/.gemini/antigravity-cli`（只读，由 agy CLI 写入） |
| fs-web | `BACKEND_HOST:FS_PORT` | `node apps/fs-web/server/src/server.ts` | `$URSI_HOME/fs-web`（目录清单与设备库） |
| review-web-server | `BACKEND_HOST:REVIEW_PORT` | `target/release/review-web-server` | 无（只读 `~/.pi/agent/sessions`） |
| kb-web | `BACKEND_HOST:KB_PORT` | `apps/kb-web/target/release/kb-web-server`（Rust，含 HTTP MCP `/api/mcp`） | `$URSI_HOME/kb`（Git 知识库）、`$URSI_HOME/kb-web` |
| `kb` 命令行 | 无 | `~/.local/bin/kb`，由 `deploy.sh` 软链指向发布树里的 `apps/kb-web/target/release/kb`（Rust） | 同 kb-web，不经 HTTP |
| `kb-mcp` | 无 | `~/.local/bin/kb-mcp`，由 `deploy.sh` 软链指向发布树里的 `apps/kb-web/target/release/kb-mcp`（Rust stdio MCP） | 同 kb-web，不经 HTTP |
| `kb` skill | 无 | `~/.agents/skills/kb`，由 `deploy.sh` 软链指向发布树里的 `apps/kb-web/cli/skill/kb`，教 Agent 用 `kb` 添加知识 | 无 |
| router-web | `BACKEND_HOST:ROUTER_PORT` | `node src/server.ts` | `$URSI_HOME/router-web`（路由工单与预设规则） |
| draw-web | `BACKEND_HOST:DRAW_PORT` | `node src/server.ts` | `$URSI_HOME/draw-web/draw.db`（集合与画布） |
| dae-web | 独立端口，默认 `8092` | `node server/src/server.ts` | 无（dae 默认在 `127.0.0.1:9527`） |

后端之间只有一条互相调用的边：tmux-web / agy-web / pi-web 向 fs-web 查询设备清单与连接参数，默认连 `http://127.0.0.1:8199/api/fs-web`（单元内按 `FS_WEB_HOST=BACKEND_HOST`、`FS_WEB_PORT=FS_PORT` 渲染）。fs-web 没起来时各服务照常启动，涉及设备的操作报 503 `fs_unavailable`。systemd 单元只加 `After=` 不加 `Requires=`。

## 入口路由

| 入口路径 | 目标 | 前缀处理 |
| --- | --- | --- |
| `/` 及其余静态路径 | `apps/shell-web/dist` | SPA 回退 `index.html` |
| `/api/fs-web/*` | fs-web | 保留（fs-web 服务自身认这个前缀） |
| `/api/tmux-web/*` | tmux-web | 把 `/api/tmux-web` 换成 `/api`，含 WebSocket |
| `/api/flow-web/*` | flow-web | 换成 `/api` |
| `/api/pi/*` | pi-web | 去掉 `/api/pi` 前缀（服务端路由是 `/api/*`），关响应缓冲以直通 SSE |
| `/api/agy/*` | agy-web | 去掉 `/api/agy` 前缀（服务端路由是 `/api/*`），关响应缓冲以直通 SSE 与 TUI WebSocket |
| `/api/review/*` | review-web | 换成 `/api` |
| `/api/kb-web/*` | kb-web | 换成 `/api` |
| `/api/router-web/*` | router-web | 换成 `/api` |
| `/api/draw-web/*` | draw-web | 换成 `/api` |
| `/api/*` | todo-web | 保留（todo-web 自身就是 `/api`） |

带 `uri replace` 的几家不能一律用 `handle_path`：那几个服务端路由是 `/api/...`，工作台传入的前缀只是宿主约定，`vite.config.ts` 里的开发代理同样改写回 `/api`。

Host 头按原值透传。fs-web 用 `Origin` 与 `Host` 比对做跨站防护，Caddy 默认行为满足这个条件。

`Caddyfile` 由 `deploy/render.mjs` 根据 `deploy/services.json` 动态生成，核心结构：

```
{
	admin off
}

@ENTRY_ADDR@ {
	handle /api/fs-web/* {
		reverse_proxy @BACKEND_HOST@:@FS_PORT@
	}
	handle /api/flow-web/* {
		uri replace /api/flow-web /api
		reverse_proxy @BACKEND_HOST@:@FLOW_PORT@
	}
	handle_path /api/pane/* {
		reverse_proxy @BACKEND_HOST@:@PANE_WEB_PORT@ {
			flush_interval -1
		}
	}
	handle /api/review/* {
		uri replace /api/review /api
		reverse_proxy @BACKEND_HOST@:@REVIEW_PORT@
	}
	handle /api/kb-web/* {
		uri replace /api/kb-web /api
		reverse_proxy @BACKEND_HOST@:@KB_PORT@
	}
	handle /api/router-web/* {
		uri replace /api/router-web /api
		reverse_proxy @BACKEND_HOST@:@ROUTER_PORT@
	}
	handle /api/draw-web/* {
		uri replace /api/draw-web /api
		reverse_proxy @BACKEND_HOST@:@DRAW_PORT@
	}
	handle /api/* {
		reverse_proxy @BACKEND_HOST@:@TODO_PORT@
	}

	# 静态产物走单独的 handle，压缩只作用于这里，不干涉 SSE。
	handle {
		root * @ROOT@/apps/shell-web/dist
		encode zstd gzip
		try_files {path} /index.html
		file_server
	}
}
```

渲染后脚本执行一次 `caddy validate`，配置不合法就停在启动之前。`admin off` 的理由是本方案不需要运行时改配置，同时避开同机其它 Caddy 实例默认占用的管理端口。

## 构建与发布

`pi-agent-trajectory-viewer` 是 `git+https://…#v0.1.0` 依赖，由根目录 `npm ci` 拉取并执行自身 `prepare`，不需要单独构建。`@demand/core` 与 `@demand/react` 来自仓库根的 `vendor/dev-demand` 子模块（公开仓库 `JhihJian/dev-demand`，不需要凭据），是根 workspace 成员，拉代码时要 `git submodule update --init`，否则 `npm ci` 静默成功但 build 失败。

发布步骤全部由 `deploy/deploy.sh` 在当前仓库目录执行，任一步失败即停：

1. 预检：Node 大版本、Caddy 与 cargo 可执行、服务管理器可用（systemd 用户实例或 launchd 用户域）；linger 未开启、macOS 无图形会话或构建盘剩余不足 2GB 时给出警告。预检不过就退出，此时服务还在跑。
2. 检出（仅在传入 `--rev <rev>` 时）：`git checkout --detach <rev>` 并 `git submodule update --init`；缺省直接部署当前目录（若存在 `.gitmodules` 且子模块未初始化则补拉一次）。
3. 停止全部服务（`systemctl --user stop` 或 `launchctl bootout`）。从这里开始中断，停服时长等于构建时长。
4. 根目录 `npm ci`（首次或锁文件变化时）、`apps/ursi-sandbox/web` 的 `build:css`、`npm run build:shell-web`，以及 pi-web、agy-web、kb-web、router-web、draw-web 五个独立 vite 应用的 `build`。
5. `cd apps/ursi-flow && npm ci && npm run build`（flow-web 从包入口取引擎与执行器）。
6. `packages/resource-engine` 的 `build:native`（fs-web 依赖的 `.node` 原生模块与 `ursi-agent`，产物不入库）。
7. `cargo build --release`（`apps/todo-web`、`apps/tmux-web`、`apps/review-web`）。
8. 建立 `URSI_HOME` 子目录，渲染 Caddy 配置与十一个服务单元，`caddy validate` 通过后装载并启动（systemd：`daemon-reload` 与 `enable --now`；launchd：`bootstrap`）。
9. 冒烟。
10. 记录：把版本追加到 `$URSI_HOME/deploy/releases.log`，只保留最近 20 条。

从第 3 步起任一步失败，脚本自动回滚：检出 `releases.log` 里上一条不同的版本，重走构建、渲染、启动，然后以非零退出。没有上一版记录时服务保持停止，修好后重跑。两个 `deploy.sh` 同时运行会被 `$URSI_HOME/deploy/.lock` 拒绝。

冒烟项：入口 `/` 返回 200；`/api/health`、`/api/tmux-web/health`、`/api/flow-web/flows`、`/api/pi/api/health`、`/api/agy/api/health`、`/api/review/health`、`/api/kb-web/health`、`/api/router-web/health`、`/api/draw-web/health`、`/api/fs-web/workspaces` 返回 200；十个后端只监听 `BACKEND_HOST`（Linux 用 `ss -ltnH` 查，macOS 用 `lsof -nP -iTCP`）。

手动回滚：`deploy/deploy.sh --rev <上一版>`，上一版从 `releases.log` 取。回滚是完整发布，耗时与正常发布相同，数据目录不动。发布前有数据迁移时要确认它向后兼容，否则回滚会撞上已迁移的数据。

### 中断窗口里会丢什么

切换就是重启十一个单元。进行中的请求、SSE 流与 WebSocket 都会断，客户端重连即可：tmux 会话在独立的 tmux server 里，不随单元重启丢失。会丢且不可恢复的是 pi-web 与 flow-web 子进程里的在飞工作：pi 对话正在生成的回复、flow 正在推进的运行。单元默认 `KillMode=control-group`，停服时连子进程一起结束。pi 会话文件已落盘的部分不丢，重开发消息即可；flow 运行日志写到 `~/.ursi/flow-web/runs`，未完成的运行停在最后一 个事件。发布前先看一眼这两个模块没有在跑的任务。

## 服务管理

十一个服务，Linux 是 systemd 用户单元 `ursi-entry`、`ursi-todo-web`、`ursi-tmux-web`、`ursi-flow-web`、`ursi-pi-web`、`ursi-agy-web`、`ursi-fs-web`、`ursi-review-web`、`ursi-kb-web`、`ursi-router-web`、`ursi-draw-web`，macOS 是对应的 launchd 代理 `com.ursi.*`。dae-web 用自己的单元，不在脚本管理范围内。公共约定：

- 模板里用 `@ROOT@`、`@NODE@`、`@CADDY@`、`@URSI_HOME@`、`@SERVICE_PATH@`、端口与监听地址占位符，安装时渲染成软链路径，仓库或数据根移动后重跑脚本即可。
- 常驻策略等价：systemd 是 `Restart=always`、`RestartSec=2`，launchd 是 `KeepAlive` 加 `ThrottleInterval 2`。`WorkingDirectory` 指到各自的服务根（`apps/*/server` 或 Cargo 清单所在目录）；`WorkingDirectory` 不对，`node src/main.ts` 与静态目录解析都会失效。
- 单元里不写密钥。将来出现需要密钥的服务，把值放 `$URSI_HOME/secrets/*.env`（0600），systemd 用 `EnvironmentFile` 引入，launchd 在 plist 里逐项写 `EnvironmentVariables`。

常用操作对照：

| 动作 | Linux | macOS |
| --- | --- | --- |
| 查看状态 | `systemctl --user status ursi-flow-web` | `launchctl print user/$(id -u)/com.ursi.flow-web` |
| 重启一个服务 | `systemctl --user restart ursi-flow-web` | `launchctl kickstart -k user/$(id -u)/com.ursi.flow-web` |
| 看日志 | `journalctl --user -u ursi-flow-web` | `tail -f $URSI_HOME/logs/flow-web.log` |
| 停止 | `systemctl --user stop ursi-flow-web` | `launchctl bootout user/$(id -u)/com.ursi.flow-web` |

Rust 服务单元示例：

```
[Unit]
Description=ursi-flow todo-web
After=network.target

[Service]
Type=simple
WorkingDirectory=@ROOT@/apps/todo-web
Environment=PORT=@TODO_PORT@
Environment=HOST=@BACKEND_HOST@
Environment=URSI_DATA_DIR=@URSI_HOME@
Environment=TODO_WEB_STATIC_DIR=@ROOT@/apps/todo-web/web/dist
ExecStart=@ROOT@/apps/todo-web/target/release/todo-web-server
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
```

## 存储占用与清理

| 类别 | 位置 | 规模 | 处理 |
| --- | --- | --- | --- |
| 构建产物 | 发布树内 `node_modules`、`apps/*/target`、各 `web/dist` | 视依赖而定，Rust 的 `target` 通常是 GB 级（本机实测约 24G） | 只在发布树里有一份，特性树只留 debug 产物；`cargo clean` 或卸载脚本 `--purge-build`，清后重跑 `deploy.sh` |
| 运行数据 | `$URSI_HOME` | 通常 MB 级，`flow-web/runs` 随运行次数增长 | `deploy/prune.sh` 按天清理运行日志 |
| 缓存 | `$URSI_HOME/pi-web/sessions/index.json`、`$URSI_HOME/pi-web/model-catalog` | MB 级 | 删除后自动重建 |
| 服务日志 | Linux：systemd 用户 journal；macOS：`$URSI_HOME/logs/*.log` | Linux 侧唯一不受 `URSI_HOME` 控制的增长源 | Linux 由 `deploy/prune.sh` 做 `--vacuum-time` 与 `--vacuum-size`，macOS 侧只报告大小，需要时人工清理 |
| Pi 数据 | `~/.pi/agent` | 由 Pi 自身增长 | 不归本方案管理，备份与清理由使用者决定 |

`deploy/prune.sh` 默认只报告，加 `--apply` 才删除：列出 `URSI_HOME` 各子目录占用、列出超过 `RUNS_RETENTION_DAYS` 的运行目录、对用户 journal 执行保留天数与容量上限。需要定期执行时交给系统的定时任务，本方案不装额外 timer。

磁盘控制的硬约束只有一条：Rust `target` 只允许在发布树里有一份 release 产物，特性树只做 debug 构建。本机 `cargo build --release` 三个服务合计约 8G，加上 `ursi-sandbox` 的 16G，每多一棵树跑一次 release 就多一份。`deploy.sh` 不替人扫盘，靠「工作树分工」一节的禁止项约束。

## 备份

`$URSI_HOME/todo/todo.db` 与 `$URSI_HOME/fs-web/devices.db` 两个 SQLite 库用 `sqlite3 ... ".backup"` 取一致性快照，`$URSI_HOME/flow-web`、`$URSI_HOME/fs-web`、`$URSI_HOME/pi-web`、`$URSI_HOME/kb-web`、`$URSI_HOME/router-web`、`$URSI_HOME/draw-web` 直接打包，`$URSI_HOME/kb` 是 Git 仓库、有自己的远端时不用重复备份。`$URSI_HOME/deploy/deploy.env` 是本机唯一的配置覆盖，一起打包。备份写到主机之外，避免和源数据抢同一块盘；本地临时中转可以放 `$URSI_HOME/backups`，用 `prune.sh` 或人工清理。`~/.pi/agent` 含 `auth.json`，按密钥材料单独处理。

## 卸载

`deploy/uninstall.sh` 分三档，默认最保守：

| 用法 | 行为 |
| --- | --- |
| `uninstall.sh` | 停止并移除十一个服务单元（按当前系统选 systemd 或 launchd），删除 `$URSI_HOME/deploy` 下的渲染配置；结束时提示软链与发布树的清理命令，不自动删 |
| `uninstall.sh --purge-build` | 另删 `node_modules`、Rust `target`、各 `web/dist` |
| `uninstall.sh --purge-data --yes` | 另删 `$URSI_HOME` 下的运行数据目录 |

`--purge-data` 删除 `todo`、`flow-web`、`fs-web`、`kb-web`、`router-web`、`draw-web`、`pi-web`，保留 `$URSI_HOME/flow`（用户编写的 Flow 包）、`$URSI_HOME/ssh`（旧连接库，留给人工核对后自行删除）与 `$URSI_HOME/backups`。`~/.pi/agent` 与 CLI 共用，任何参数下都不删除，脚本只移除 `~/.local/bin/kb` 与 `~/.agents/skills/kb` 软链。`current` 软链与发布树本身不在脚本处理范围内：`rm ~/.local/opt/ursi-flow/current`，`git worktree remove --force /data/dev/ursi-flow-worktrees/release`。

## 首次部署

1. 按「前提」装好 Node 24、Caddy、Rust 工具链与当前系统的服务管理器，Linux 上必要时开启 linger。macOS 用 `brew install node@24 caddy rust` 即可，不需要 root。
2. 需要改端口或数据根时复制 `deploy/deploy.env.example` 为 `~/.ursi/deploy/deploy.env` 并修改；默认端口被占用就先改这里。macOS 非交互 SSH 的 `PATH` 不含 Homebrew，且 `node@24` 是 keg-only，脚本会自己把 `/opt/homebrew/opt/node@24/bin` 放到最前；用别的 Node 安装时在 `deploy.env` 里显式写 `NODE`。
3. 准备待办库：todo-web 只读写已有库、不建表。新机器上先让 SUMM-Todo 建一次 `$URSI_HOME/todo/todo.db`（或把已有库的表结构拷一份空库过去），否则 todo-web 启动即退出。
4. 在仓库根目录执行 `./deploy/deploy.sh`，脚本完成构建、渲染、安装与启动。`node_modules` 与 Rust `target` 首次会在仓库内重建，需要预留约 10G（本机实测）。
5. 冒烟通过后把本次部署写入使用者自己的部署记录目录。

已有部署迁移到发布树时，先把主树里的 `deploy/deploy.env` 搬到 `~/.ursi/deploy/deploy.env`，再按上面第 2、5 步操作。旧单元指向主树，`deploy.sh` 渲染时会覆盖它们。主树里的 `apps/*/target/release` 可以删掉，之后主树不再构建 release。

已有部署迁移到 `URSI_HOME` 时，先停单元，再把旧状态文件移到对应子目录：`~/.local/state/fs-web/workspaces.json`、`~/.local/state/pi-manager-web/`、`~/.local/state/pi-web/`。pi-manager 与 pi-sessions 的旧状态由 `deploy.sh` 一次性搬进 `pi-web/`（`homes.json` 与 `sessions/prefs.json`），扫描索引直接丢弃重扫。`todo`、`ssh`、`flow`、`flow-web` 原本就在 `~/.ursi` 下，不需要移动。

## 范围外与未决
- 沙箱已在 `shell-web` 注册，前缀是 `/sbx`，本方案不给它目标：Gateway 未部署时打开沙箱 profile 会报错。Gateway 就绪后补一条反代即可。
- Pi Web 不做应用层鉴权：服务部署在可信局域网，读写接口对任何能连上入口的来源放行，跨出可信网络时由前置代理统一认证。
- 入口是明文 HTTP，浏览器到入口的流量不加密。跨出可信网络时必须走 HTTPS 或 VPN，不在本方案内。
- `~/.ursi/todo/todo.db` 可能同时被 SUMM-Todo 一侧的进程读写，并发写由 SQLite 自身加锁处理；本方案不引入第二个看板进程。
- 入口静态产物含 4MB 级编辑器分块，静态分支必须保留 `encode`。

## 从旧的 SSH 连接库迁移

设备表搬到 fs-web 之后，旧的连接库不再被任何服务读取，也不做自动迁移：设备命令的合法性规则已经变了（首词必须是 `ssh`，含引号或反斜杠一律拒绝），静默搬运可能把一条旧命令搬成一条不能用的。

升级前先留快照：停掉终端单元（`systemctl --user stop ursi-tmux-web` 或 `launchctl bootout user/$(id -u)/com.ursi.tmux-web`），再对 `$URSI_HOME/ssh` 下那个库文件用 `sqlite3 ... ".backup"` 取一份快照，然后把这个文件搬到主机之外。

升级后在 fs-web 的设备对话框里重建：优先用「从 ssh config 导入」按 Host 批量建表，名称与命令可以逐条改；不在 `~/.ssh/config` 里的设备手工新填一条。旧目录的 URI 只要设备名不变就继续可用。

卸载脚本的 `--purge-data` 不碰 `$URSI_HOME/ssh`，旧库留在原位。核对无误后把整个 `$URSI_HOME/ssh` 目录删掉，之后 `--purge-data` 不再需要特殊处理。
