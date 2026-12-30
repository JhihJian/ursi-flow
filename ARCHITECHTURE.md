# ursi-flow 架构与设计索引

> [!NOTE]
> 自 `v0.5.0` 起，`apps/` 收敛为 4 个核心应用：`fs-web`、`pane-web`、`shell-web`、`todo-web`。`router-web`、`kb-web`、`draw-web`、`assistant-web`、`crossing-web` 与历史 `tmux-web`、`pi-web`、`agy-web` 均已迁入 `deprecated/`，不再默认加载、构建或部署。`packages/sqlite-query` 当前无活跃代码引用（仅历史归档文档提及），保留在工作区清单待后续清理。

Flow Core 与 Flow Runtime 是只做推进的库，不带守护进程、Socket 或模型配置。MCP 服务管理模块（`mcp-web`）提供外部资源和工具，沙箱平台独立提供容器环境和服务端点。

## 模块职责

| 模块 | 职责与数据归属 |
| --- | --- |
| [工作区外壳](packages/workspace-shell/SPEC.md) | 固定骨架与全局选中：标题栏、可堆叠的侧边栏、工作区、右侧控制面板、状态栏。模块只声明侧边栏、工作区与上下文，外壳负责布局、折叠、选中分派与操作渲染，不含领域逻辑。独立入口在 `shell-web`，todo、fs、ssh、沙箱与 pi 系列模块以 npm workspace 包或仓库内源码接入，组合关系见 `shell-web/src/registry.tsx`。新模块按 [接入规范](packages/workspace-shell/MODULE-CONTRACT.md) 实现。 |
| [位置契约](packages/location/SPEC.md) | 纯函数包 `@ursi/location`，定义工作目录的身份：`file:///abs/path` 与 `ssh://<设备>/abs/path`。解析、构造、派生相邻位置、求持久化键，前后端共用。它是约定不是服务：没有进程与数据库，设备清单归 fs-web 的设备表。设计见 [URI 契约](docs/design/location/URI-CONTRACT.md)。 |
| [资源引擎](packages/resource-engine/SPEC.md) | 独立 Rust 资源访问库 `@ursi/resource-engine`（`core` + `ursi-agent` + `napi`）：模块访问系统级能力的唯一入口。本机走系统调用，远程经单条 SSH `--stdio` 二进制帧多路复用通道驱动对端 `ursi-agent`，所有方法以位置 URI 为入口，统一提供文件、进程、终端与目录监听，只对接操作系统，不含应用语义。文件操作受「根内」约束，进程只要求 cwd 是已存在的目录，`~` 在位置所在的机器上展开。 |
| [Git 应用层](packages/git/SPEC.md) | 纯 TS 包 `@ursi/git`：在某个位置的工作目录上提供版本管理的状态、分支、差异、暂存、提交、推送、拉取。只依赖组合根注入的「命令执行」函数，不依赖资源引擎，本机与远程自动一致。 |
| [SQLite 只读查询](packages/sqlite-query/SPEC.md) | 纯 TS 包 `@ursi/sqlite-query`：对某个位置下的数据库文件做只读查询，同样只依赖注入的「命令执行」函数。 |
| [剪贴板复制](packages/clipboard/SPEC.md) | 纯函数包 `@ursi/clipboard` 的 `copyText`：安全上下文走异步剪贴板，局域网 HTTP 非安全上下文退回隐藏文本域 `execCommand('copy')`，成功 resolve、失败 reject 交调用方提示。fs-web、todo-web、flow-web、pi-web 共用；mcp-web 是 workspace 外的独立发布包，暂留自带实现。 |
| [目录选择组件](packages/directory-picker/SPEC.md) | 共享 UI 包 `DirCompleter`：双栏选目录器，左栏设备列表带检索，右栏路径输入即时联想。输入与结果都是位置 URI，进入目录后以服务端规范化过的位置为基底；切分与过滤来自 `@ursi/location/listing`。数据由调用方注入 `listDir`、可选的 `createDir` 与 `devices`，包不发请求；注入 `createDir` 时可顺手新建文件夹，不注入则没有入口。没有登记设备时退化为单栏。fs-web、todo-web、flow-web、pi-web 都用它，数据源一律是 fs-web 的 `browse`。 |
| [侧栏共用组件](packages/sidebar/SPEC.md) | 共享 UI 包：列表行 `SidebarRow`（主标签 + 说明，一种布局，只开 click / contextmenu / ref 三个口子，业务状态由调用方拼进 className）、分组 `SidebarGroup`（父行 + 子级树，管折叠、缩进、参考线，open 受控）与右键菜单 `ContextMenu`（收编七份拷贝，四份违反样式契约的 `position: fixed`；portal 进调用方指定的不滚动容器，坐标相对容器）。不做树组件。todo、ssh、fs、pi、flow 的侧边栏与 todo 工作区已接入，仓库里不再有本地 `ContextMenu` 实现。 |
| [终端通道契约](packages/terminal-channel/SPEC.md) | 纯函数包 `@ursi/terminal-channel`：浏览器终端层与 PTY 宿主之间的帧格式（二进制帧是原始输出，文本帧是 `input` / `resize` / `meta` / `error` / `closed` 控制消息）、尺寸夹取与输入分片。没有 WebSocket、没有 xterm、没有 Node 与 DOM，前端与 Node 服务端引同一份，Rust 侧按同一份 schema 手写解析。 |
| [Node HTTP 小工具](packages/http-server/SPEC.md) | Node 包 `@ursi/http-server`：JSON 响应与错误形状、带上限的请求体读取、带单页回退与越界守卫的静态产物托管。`sendJson` 原本五份拷贝、静态处理器四份，承载的却是跨模块的接口形状。pi-web、agy-web、router-web、dae-web、flow-web 的服务端共用。 |
| [会话契约](packages/session-contract/SPEC.md) | 纯函数包 `@ursi/session-contract`：活跃会话的阶段与 Token 用量类型（原本五份副本）、集合流帧合并规则（原本四份拷贝）、Token 与阶段文案的写法。pi-web、agy-web、agent-web 共用。 |
| [PTY 中继](packages/pty-relay/SPEC.md) | Node 包 `@ursi/pty-relay`：RFC 6455 握手与帧编解码、升级请求校验、控制帧路由与 PTY 生命周期，把一条 PTY 接到一条 WebSocket 上。启动命令、会话身份与退出清理由调用方经 `launch` 与 `hooks` 决定。pi-web 与 agy-web 的服务端共用，不再各写一份。 |
| [浏览器终端层](packages/terminal/SPEC.md) | 共享 UI 包 `@ursi/terminal`（6 文件精简内核，只使用公开 API）：提供声明式 `<TerminalView />` 与底层 `openTerminalBridge`，内置自包含样式（`data-theme` 亮暗主题与 `visibility` 多标签保活）、WebGL 自动降级 DOM、自适应列行、同帧与 DEC 2026 写入合并、选中即复制与 `Ctrl/Cmd+C`、OSC 52 与 OSC 7、轻量 URL/路径识别以及内嵌 `Ctrl/Cmd+F` 搜索栏。只管终端不管哪个 CLI：WS 地址与启动参数由业务宿主经 `connect` 传入。`tmux-web`、`pi-web`、`agy-web` 均已直接接入 `<TerminalView />`。 |
| [fs-web 文件管理器](apps/fs-web/SPEC.md) | 工作区的文件资源管理器：持有设备注册表与目录清单，并通过 `@ursi/resource-engine` 抽象接口统一提供本机与 SSH 远程目录浏览、文件编辑、Git 状态管理与命令执行。 |
| [SUMM-Todo 看板](apps/todo-web/SPEC.md) | 独立的待办 Web 看板，读写 SUMM-Todo 本机 SQLite 库，展示项目、任务和周期统计。 |
| [worklog-web 工作日报](apps/worklog-web/SPEC.md) | 目录化的工作记录与日报看板：每个主题一个目录，以 `OUTLINE.md`（元信息 + 完结总结置顶 + 意图目标 + 时间线 + 相关文件索引）递归索引其他 Markdown 文档，附极简 CLI 与校验器。 |
| [tmux 终端](apps/tmux-web/SPEC.md) | 独立的浏览器远端终端，服务端启动系统 OpenSSH 子进程（`ssh -tt`）建立会话，WebSocket 桥接终端与远端 PTY，浏览器侧终端层来自 [浏览器终端层](packages/terminal/SPEC.md)，帧格式来自 [终端通道契约](packages/terminal-channel/SPEC.md)。不持有连接表，经 fs-web 的 HTTP 路由消费设备清单与 ssh 参数，可按 [工作区接入设计](docs/design/tmux-web/WORKSPACE-INTEGRATION.md) 作为一栏接入 shell-web。 |
| [review-web](apps/review-web/SPEC.md) | 按日回看 pi 会话记录的独立 Rust 应用，兼作工作区外壳的一个只读模块。只读：会话文件是事实，索引只在进程内存里。先在首尾窗口里取每个文件的首末消息时间筛出当天有活动的会话，再只对命中文件做一次 mmap 精读，toolResult 行不解码，提取耗时不随文件大小增长。输出 cwd、首末时间、prompt 原文、回复正文、skills 清单与读取列表、平均上下文长度、延迟与总 token。 |
| [dae 路由观察台](apps/dae-web/SPEC.md) | 本机 dae 的观察与配置界面。零依赖 Node 服务托管 React 页面，把 `/api` 转发到 dae native API 并注入 Bearer token（dae 只监听 loopback、拒绝外部 Origin、启用 api.secret），展示运行态、连接、流历史、规则、DNS 与日志，回放连接的路由判决，并按配置源编排校验与写入。 |
| [Flow 工作台](apps/flow-web/SPEC.md) | 浏览器里的 Flow 工作台。Node 服务用 `apps/ursi-flow` 推进流程、把运行写入自己的状态目录，并托管 React 页面；页面可独立打开，也作为 `flow` 模块接入工作区外壳。 |
| [Pi Web](apps/pi-web/SPEC.md) | 浏览器里的 pi 工作台：配置、对话、会话浏览共用一个进程与一套领域模型。TUI 的 PTY 一律经 `@ursi/resource-engine.openPty` 打开，浏览器侧终端层用 [浏览器终端层](packages/terminal/SPEC.md)，本机 `file://` 与远程 `ssh://` 目录同一条路径，工作目录跟随 fs-web 选中位置。一份 pi home 决定整套能力（模型、凭据、skills、agents、MCP、工具策略），会话只有一个身份 `sessionId`，磁盘历史、内存加载、流式对话、一次性任务与子进程心跳都是同一个实体会话的不同投影。零依赖 Node 服务同时提供文件级配置读写、常驻对话运行时（SSE 与扩展 UI 桥接）、任意根目录的会话扫描与轨迹，并以 `pi` 模块接入工作区外壳，一个侧栏（home、会话列表）配两种页面（会话、配置），建立、发起、继续会话只有会话页一个入口，路由键只用 sessionId。 |
| [Agy Web](apps/agy-web/SPEC.md) | Antigravity CLI (`agy`) 的浏览器端专职工作台（`@ursi/agy-web`）：直接复用原生 `agy` CLI TUI 处理多轮对话、斜杠命令与工具权限审批，通过 `tmux` 持久化绑定 `conversationId`；PTY 一律经 `@ursi/resource-engine` 打开，浏览器侧终端层用 [浏览器终端层](packages/terminal/SPEC.md)，本机与远程 `ssh://` 目录同一条路径。服务端以 `presence/*.lock` 的持有进程为活跃会话唯一事实（本机 `/proc` 或 `lsof`，远程经 `ursi-agent` 同构扫描），心跳插件只补阶段与 Token 遥测；向 `agent-web` 提供与 `pi-web` 同构的活跃会话集合流，并通过 `POST /api/session-tasks` 与 `commands.prompt()` 提供无头（`agy --print`）一次性 Agent 任务接口，以及把 `agy` 当鉴权通道执行 `agy -p /usage` 的账号额度查询（`GET /api/usage`）。 |
| [Agent 观察台](apps/agent-web/SPEC.md) | 活跃 Agent 会话的全局卡片列表（`@ursi/agent-web`）：无独立后端进程，定义跨 Agent（`pi`、`agy` 等）的活跃会话卡片契约，在主工作区平铺展示 Agent 类型、标题与用户意图缩写、项目位置 URI、开始时间、完成轮次、Token 用量以及细粒度实时状态（`output(thinking/talking/tool_calling)` 附带 `In: X tok \| Out: Y t/s`，`wait(wait_tool/wait_user/wait_llm)`），通过组合根接入 `pi-web`、`agy-web`、`fs-web` 与 `tmux-web`。 |
| [kb-web 卡片盒知识库](apps/kb-web/SPEC.md) | Agent 优先的纯文本 Markdown 卡片盒知识库（Git 托管，无数据库、无向量库，卡片平铺为 `{编号}-{标题}.md`）。底层 `kb-core` 定义长期不变的不可变原子知识卡、两段式隐含关系编码（`D[A-Z]*[a-z]?`：`congener` 实例与 `adjacent` 一位相邻）及严格 $O(1)$ 相邻/图公理内核；`kb-engine` 以 5 接口微内核 SDK 守护版本基线与不可变事务，开放可替换 `SearchProvider` 与命名空间隔离的 `KbPlugin` 插件协议；`kb-cli` 与 `kb-server` 做极薄协议适配，`kb-web` 提供全景脉络阅读工作台与只读 `commands` 契约。 |
| [trigger-web 外部工单接入台](apps/trigger-web/SPEC.md) | 外部平台适配器与工作单接入台（`@ursi/trigger-web`）：承接 `Source & Trigger` 职责，对接 GitHub Issues/PR，校准位置契约 URI（`file://` / `ssh://`）后一键经 `todo.commands.enqueueTask` 加入 `todo-web` 跟踪或送入 `router-web`。 |
| [draw-web 白板](apps/draw-web/SPEC.md) | 工作台里的白板（`@ursi/draw-web`）：画布由开源 Excalidraw 编辑器承载，集合按需组织画布。零依赖 Node 服务把集合与画布存进 `$URSI_HOME/draw-web/draw.db`，画布场景整块存成 JSON 文本，服务端不解析它的内部结构，升级白板格式不动服务端。字体与素材留在 npm 包里，前端把 `EXCALIDRAW_ASSET_PATH` 指向服务端的 `/fonts/` 前缀，编辑器与宿主都不访问外部站点。以 `draw` 模块接入工作区外壳，选中类型 `draw.board`，保存走单通道防抖并在切画布前冲掉未落盘的改动。 |
| [router-web 任务路由与把关台](apps/router-web/SPEC.md) | AI 任务路由、知识丰富与 Plannotator 批注把关台（`@ursi/router-web` + `@ursi/router-web-server`）：融合 `dsh-superagent` 的 `Eval & Mandate` 与 `plannotator` 的行内框选批注返工表面。通过 `kb-web` 极简单一检索抽象 `search()` 召回真知并丰富为结构化 Mandate，经 `agent-web` 统一派发给 `agy` / `pi` 执行，执行报告与 Diff 在同一张 Ticket 上经人工框选 Redline/Comment 返工或 `Approve` 闭环回写 `todo-web`。 |
| [ursi-flow](apps/ursi-flow/SPEC.md) | 交付包：装配一次运行并提供 `ursi-flow` 命令行，把 `FLOW.md` 推到最终结果。包内含 `core`、`executor`、`runtime` 三个模块。 |
| [Flow Core](apps/ursi-flow/core/SPEC.md) | 无状态推进 SDK，从 `FLOW.md` 或当前 JSON 快照和回执生成待办。解析、变量和路由规则供引擎复用。 |
| [Flow Executor](apps/ursi-flow/executor/SPEC.md) | 引擎与外部世界之间唯一的契约：`prompt(agentName, instruct)` 与 `command(invocation)`。适配层按契约接入具体执行方式，首个适配器是 `FakeExecutor`。 |
| [Flow Runtime](apps/ursi-flow/runtime/SPEC.md) | 只有三部分的库：引擎把 FLOW.md 推到最终结果，过程日志实体定义观测记录，文件存储保存这些记录。只依赖 Core 与执行器契约，不持有进程、Socket 与模型配置。 |
| [MCP 服务管理](apps/mcp-web/SPEC.md) | 管理已登记的 Streamable HTTP MCP 服务，提供资源浏览和授权工具调用。独立管理台托管后端库与 Web 页面，两者也可嵌入其他宿主。 |
| [沙箱平台](apps/ursi-sandbox/SPEC.md) | Builder 构建镜像和服务包，注册表校验组合，容器内 Runtime 装配服务。Gateway 管理实例、工作卷和端点，Observer 可选配。 |
| [浏览器端助理](apps/assistant-web/SPEC.md) | 嵌入工作台的纯前端日常助理模块（`core` + `tools` + 模块壳）：不依赖服务端配置，随激活模块加载技能与授权能力，通过无障碍语义树直接感知与预填页面表单。实现见 [assistant-web 实现方案](docs/design/assistant-web/IMPLEMENTATION.md)。 |

## 模块关系

- **查看待办。** SUMM-Todo 看板由自己的 Rust 服务托管 React 页面并提供同源 API，读写 `~/.ursi/todo/todo.db`。项目路径是[位置契约](packages/location/SPEC.md)的 URI，可以指向远程设备。看板自己不访问文件系统：选目录器的数据来自 fs-web 的 `browse`，设备清单来自 fs-web 的 `listDevices`，「在此打开终端」来自 tmux-web，都由组合根注入，它的服务端没有浏览路由也没有 ssh 调用。
- **路由一个任务。** 外部平台工单经 `trigger-web` 接入并一键加入 `todo-web` 跟踪；`todo-web` 任务（或 `trigger-web` 工单）转交给 `router-web` 后，通过 `kb-web` 只读检索契约（严格只读已确认基线，经 BM25 与结构脉络召回原子卡片）丰富为上下文清晰的 **Mandate**，经 `agent-web` 统一 `commands.dispatch` 派发给指定 Agent（`agy` / `pi`）执行；产出报告与 Diff 回到 `router-web` 经 Plannotator 式的框选 Redline / Comment 批注返工或 `Approve` 验收后闭环回写 `todo-web`，设计见[任务路由与把关闭环](docs/design/todo-web/ROUTER.md)。
- **连上主机。** tmux 终端由自己的 Rust 服务托管页面并提供同源 API 与 WS 桥，服务端不留连接表，设备清单与 ssh 参数经 fs-web 的 HTTP 路由取得（fs-web 不可达时涉及设备的操作报 503）。它也以 `@ursi/tmux-web/module` 接入 [工作区外壳](packages/workspace-shell/SPEC.md) 成为独立一栏。
- **回看一天的会话。** review-web 由自己的 Rust 服务托管页面并提供同源只读 API，读本机 pi 会话目录，不持有任何存储。按日筛选用区间重叠而不是文件名日期，因为文件名时间是 UTC 创建时刻而会话可以跨日。它既能独立打开，也以 `@ursi/review-web/module` 接入[工作区外壳](packages/workspace-shell/SPEC.md)：页面自托管，接口由组合根注入 `/api/review` 转发到同一个服务，会话选中发到外壳的全局选中。见[页面设计](docs/design/review-web/PAGE-LAYOUT.md)。
- **扫会话目录。** pi-web 侧栏的会话清单与 review-web 的按日筛选扫的是同一个目录，由 `apps/review-web/catalog` 这一个 Rust crate 提供：review-web 的服务直接调，pi-web 经 Node 原生模块调。pi-web 不依赖 review-web 这个服务，只多一个 `.node` 文件。清单只产磁盘事实，「正在进行中」靠 pi 运行时与心跳，留在 pi-web。设计见 [会话清单扫描](docs/design/review-web/SESSION-CATALOG.md)。
- **管文件。** [fs-web 文件管理器](apps/fs-web/SPEC.md) 由零依赖 Node 服务托管页面并提供同源 API，持有设备注册表，目录清单存本机状态文件。本机目录直接读写；远程目录只认位置 URI 里的设备名，查自己的设备表取连接参数后以 `ssh` 在远端执行，自己不保存任何凭据。它以 `@ursi/fs-web/module` 接入工作区外壳，组合根把 tmux-web 的「在此打开终端」注入给它，并把它的 `listDevices` 注入给 todo-web。
- **看清出站路由。** dae 路由观察台由零依赖 Node 服务托管页面，按 dae native API 读取本机代理状态，不持有自己的数据；连接与流记录留在 dae 进程内存，重启即丢。配置采用 dae 的 managed layout，写入由 dae 自己完成，本服务只注入 token、编排校验与等待热加载。
- **推进一次 Flow。** [Flow Runtime](apps/ursi-flow/runtime/SPEC.md) 的引擎读 FLOW.md，把每一步渲染好的提示词交给执行器，校验回执后交给 Flow Core 选边，并把过程写成日志实体与可恢复快照。
- **在浏览器里跑 Flow。** [Flow 工作台](apps/flow-web/SPEC.md) 的服务端读用户 flow home 里的 `FLOW.md`，用 `apps/ursi-flow` 的引擎开跑并保存运行。flow home 是位置 URI，只接受本机，因为引擎在工作台所在机器上执行，执行器契约没有设备维度；页面负责选包、填变量、回答人工确认与看过程日志。运行事实归工作台状态目录，Flow 包本身只读。它同时是工作区外壳里的 `flow` 模块，通过组合根注入的文件模块命令打开 Flow 目录。
- **执行一个 Flow 包。** [ursi-flow](apps/ursi-flow/SPEC.md) 把 Core、执行器与 Runtime 装配成一次运行：`runFlow` 负责装配与确认问答，命令行负责加载包、传变量与打印结果。执行器只实现 `prompt` 与 `command` 两个方法，换成真实 Agent 时其他模块不动。
- **在浏览器里用 Pi。** Pi Web 一个进程同时管三件事：配置（与 CLI 读同一份 pi home，靠文件级乐观锁与备份互不覆盖）、对话（装配常驻运行时，SSE 推流，扩展 UI 请求转成会话内确认）、会话浏览（任意根目录的 `.jsonl` 都能看，写操作只有删除文件与记录特别关注）。三者共用一份会话实体表：对话写进来的会话立刻出现在浏览列表里，历史会话可以在同一实体上续聊，运行态（含其它进程的心跳）挂在实体的 `runtimes` 上。启动/终止只涉及一个单元，页面与接口同源，工作台通过 `/api/pi` 前缀接入。
- **使用沙箱。** 外部调用方通过 Gateway 打开已登记的 SSH、浏览器或 ACP 等端点，业务会话由对应服务持有。现行 Flow 的命令和 Pi 节点直接在本机工作目录运行，无需 Gateway。

## 设计索引

设计统一放在 [`docs/design/`](docs/design/)，按所属模块分组。新增设计在本页登记。模块功能与验收见各 `SPEC.md`，协议和部署说明随所属模块维护。

| 主题 | 设计文档 |
| --- | --- |
| 位置契约 | [URI 形态、基座边界与分步落地](docs/design/location/URI-CONTRACT.md) |
| 终端 | [通道帧格式](packages/terminal-channel/SPEC.md) · [浏览器终端层](packages/terminal/SPEC.md) · [实现方案与测试映射](docs/design/terminal/IMPLEMENTATION.md) · [PTY 中继](packages/pty-relay/SPEC.md) |
| 移动端适配 | [双形态外壳、PTY Resize 仲裁与终端输入栏设计](docs/design/workspace-shell/MOBILE-ADAPTATION.md) |
| 活跃会话 | [阶段、用量与集合流契约](packages/session-contract/SPEC.md) |
| 实体卡片契约与交汇台 | [公共实体与动作契约](packages/entity/SPEC.md) · [crossing-web 规格](apps/crossing-web/SPEC.md) |
| SUMM-Todo 看板 | [布局、拖拽与数据流](docs/design/todo-web/DASHBOARD.md) · [全局任务关系图](docs/design/todo-web/GLOBAL-GRAPH.md) · [工作区外壳与模块组合](docs/design/todo-web/WORKSPACE-SHELL.md) · [任务路由：经 Router Agent 丰富后派发执行](docs/design/todo-web/ROUTER.md) |
| worklog-web 工作日报 | [设计方案与实现映射](docs/design/worklog-web/DESIGN.md) |
| fs-web 文件管理器 | [分阶段范围与关键决策](apps/fs-web/README.md) · [HTTP 契约](apps/fs-web/server/HTTP.md) |
| draw-web 白板 | [HTTP 契约](apps/draw-web/server/HTTP.md) · [模块说明](apps/draw-web/README.md) · [LaTeX 数学公式设计](docs/design/draw-web/FORMULA.md) |
| Pi Web | [接口与状态机契约](apps/pi-web/HTTP.md) · [配置视图布局骨架](docs/design/pi-web/CONFIG-LAYOUT.md) · [单一侧栏](docs/design/pi-web/SINGLE-SIDEBAR.md) · [轨迹、对话与续接](docs/design/pi-web/SESSION-VIEWS.md) · [会话 parent 关系](docs/design/pi-web/SESSION-TREE.md) |
| 资源引擎 | [模块结构](docs/design/resource-engine/STRUCTURE.md) · [实现过程：条款到测试用例](docs/design/resource-engine/IMPLEMENTATION.md) |
| Agy Web | [功能与验收规格](apps/agy-web/SPEC.md) · [HTTP 与 WebSocket 接口契约](apps/agy-web/HTTP.md) |
| kb-web 卡片盒知识库 | [卡片盒设计：Agent 主笔，机器把关，人审计](docs/design/kb-web/CARD-BOX.md) · [总规格](apps/kb-web/SPEC.md)（[core](apps/kb-web/core/SPEC.md) · [engine](apps/kb-web/engine/SPEC.md) · [cli](apps/kb-web/cli/SPEC.md) · [mcp](apps/kb-web/mcp/SPEC.md) · [hook](apps/kb-web/hook/SPEC.md) · [server](apps/kb-web/server/SPEC.md) · [web](apps/kb-web/web/SPEC.md)） · [实现方案与测试映射](docs/design/kb-web/IMPLEMENTATION.md) · [自动记忆回路（Hook + 异步提炼）](docs/design/kb-web/HOOK-MEMORY.md) · [结构森林设计](docs/design/kb-web/FOREST.md) |
| tmux 终端 | [接入工作区外壳](docs/design/tmux-web/WORKSPACE-INTEGRATION.md) |
| review-web | [HTTP 契约](apps/review-web/server/HTTP.md) · [Pi 与 Agy 会话格式对比](docs/design/review-web/SESSION-FORMATS.md) · [多 Agent 通用会话模型与 Agy 适配设计](docs/design/review-web/AGY-ADAPTER.md) · [按日提取：三级读取、按需解码与实测](docs/design/review-web/DAY-EXTRACT.md) · [会话清单扫描：一份 Rust 实现给 review-web 与 pi-web 共用](docs/design/review-web/SESSION-CATALOG.md) · [轨迹查看：尾端优先的流式分页](docs/design/review-web/TRAJECTORY-STREAM.md) · [页面：三栏、单选日期、首条 prompt 与外壳接入](docs/design/review-web/PAGE-LAYOUT.md) |
| dae 路由观察台 | [同源代理、页面结构与刷新策略](docs/design/dae-web/OVERVIEW.md) |
| Pi Web 架构 | [领域模型、状态机与实体契约](docs/design/pi-web/OVERVIEW.md) |
| Flow Core | [Flow Core SDK 设计](docs/design/flow-runtime/FLOW-CORE.md) |
| ursi-flow 交付包 | [引擎、日志实体与日志存储](docs/design/flow-runtime/RUNTIME.md) |
| Flow 工作台 | [接口、页面与数据归属](apps/flow-web/README.md) |
| 助理页面改造 | [助理可操作页面规范](docs/design/assistant-web/PAGE-CONVENTIONS.md) |
| Flow 能力 | [Agent 会话](docs/design/flow-runtime/ability/agent-harness.md) · [运行时工具](docs/design/flow-runtime/ability/runtime-tools.md) · [命令执行](docs/design/flow-runtime/ability/command-execution.md) · [并行执行](docs/design/flow-runtime/ability/parallel-execution.md) · [用户确认门禁](docs/design/flow-runtime/ability/user-confirmation.md)（[实现改动](docs/design/flow-runtime/ability/user-confirmation-impl.md)） |
| MCP 服务管理 | [识别规则与标签](docs/design/mcp-web/RECOGNITION-RULES.md) |
| 沙箱平台 | [构建、实例与端点](docs/design/ursi-sandbox/SANDBOX-PLATFORM.md) · [网络观测页面](docs/design/ursi-sandbox/NETWORK-OBSERVATION.md) · [控制台接入工作区](docs/design/ursi-sandbox/WORKSPACE-INTEGRATION.md) |
| 单机部署 | [入口、路由与发布流程](docs/design/deployment/DEPLOYMENT.md) |

相关入口：[根规格](SPEC.md) · [Flow 导读](apps/ursi-flow/docs/flow-overview.md) · [Flow 文件规范](apps/ursi-flow/docs/flow-spec.md)。
