---
parent: ../../SPEC.md
references:
  - HTTP.md
  - ../../docs/design/pi-web/OVERVIEW.md
  - ../../packages/workspace-shell/MODULE-CONTRACT.md
  - ../../docs/design/location/URI-CONTRACT.md
---

# Pi Web

## 功能意图

pi coding agent 的浏览器端工作台：参考 `agy-web` 架构，专注以原生 `pi` CLI TUI（通过本机 `tmux` + PTY WebSocket 桥接）承载多轮对话，以及 pi home 配置管理；历史会话回看、按日筛选、分叉链树与多维轨迹分析由 `review-web` 承担。

一份 pi home 决定整套能力（模型、凭据、skills、agents、MCP、工具策略），因此 home 是全应用唯一的上下文轴：配置写它的注册表字段，TUI 对话通过 `PI_CODING_AGENT_DIR` 与 `--session-dir` 绑定它，会话列表仅依据跨进程心跳与本进程本地运行态展示当前活跃会话（不扫描历史 `sessions/` 目录）。

会话只有一个身份 `sessionId`（会话头 `SessionHeader.id`）。受管 Web TUI 会话、其它终端进程正在运行的心跳会话、一次性任务，都是同一个 `PiSession` 实体的不同状态投影；运行态（本进程与其它进程的心跳）挂在实体的 `runtimes` 上，向 `agent-web` 提供与 `agy-web` 同构的活跃会话卡片集合流。

交付形态：

- `server/`：一个零依赖 Node 24 进程，托管 `/api/*`、WebSocket TUI 终端桥（`WS /api/sessions/:id/terminal`，PTY 一律经 `@ursi/resource-engine.openPty` 打开，本机 `file://` 与远程 `ssh://` 同一条路径）与独立页面。
- `web/`：一个工作区模块 `pi`，一个侧栏（home 管理区、基于心跳的活跃会话列表、底部按钮排）与两种页面（TUI 对话工作区 `PiTuiWorkspace`、配置页 `ConfigPage`）。
- 数据与状态：`$URSI_HOME/pi-web`（home 清单、模型目录缓存、界面发起记录）。

边界：不做多用户与鉴权（部署在可信局域网，入口防护由前置层承担）；不做终端、文件浏览、附件与图片输入；不扫描历史 `sessions/` 目录，也不提供独立的历史轨迹多维回看页（均在 `review-web`）。

## 关键功能与验收

### pi home 实体

#### 验收

- `GET /api/homes` 的每条记录都带 `sessionsRoot`、`profileRevision` 与 `capabilities`（skill / agent / mcp / 插件数量、默认模型、是否有可用凭据），前端不自己拼路径或统计。
- home 清单原子落盘到 `$PI_WEB_STATE/homes.json`；条目 id 是 realpath 的 sha256 前 16 位，跨重启稳定。
- 创建支持初始化、复制、登记三种模式，只创建最后一级目录，目标已存在且非空返回 409。路径手输；pi home 只能是本机目录，远程 `ssh://` 位置不是 home 的合法入参。服务端没有浏览路由。
- 目录入参是[位置契约](../../packages/location/SPEC.md)的 URI：pi home 配置管理仍只接受 `file:///abs/path` 与本机简写；工作目录（`cwd`）支持本机 `file://` 与远程 `ssh://<设备>/abs/path`。服务端默认通过 `@ursi/resource-engine` 向 fs-web（默认 `http://127.0.0.1:8199/api/fs-web`，可用 `FS_WEB_HOST` / `FS_WEB_PORT` 覆盖）复用 SSH 通道提供远程 PTY TUI 终端、无头一次性任务以及远程设备心跳 `watch` 发现。
- `GET /api/homes/:id/runtime-profile` 返回服务端解析好的模型候选（`enabledModels` 范围、provider 与显示名、支持的思考档位与映射）、subagent 清单、默认 cwd 与会话根；前端不重算匹配规则。
- 配置写入返回新的 `profileRevision`；该 home 下已加载的会话据此标记 `stale`。

### 会话实体

#### 验收

- 会话 id 取会话头 `id`；服务端创建时用 uuidv7 铸造并经 `SessionManager.create(cwd, dir, { id })` 写入文件头，内存态与磁盘态同键。
- 服务端不再扫描历史 `sessions/` 目录：会话实体仅由本进程对话/任务运行时与跨进程心跳合流（`<home>/state/running-sessions/*.json`，12 秒同步一次）驱动。其它进程的心跳消失且没有本地运行时时，实体从注册表摘除；本进程释放运行时且没有其它心跳时，实体同样从注册表摘除。
- `GET /api/sessions` 支持 `home`（home 路径或 id）与 `root`（兼容 `<home>/sessions` 查询）两种作用域，只读注册表。
- 侧栏活跃会话按项目（`cwd`）平铺分组，默认展开立即可见；不再提供按日筛选条形（`DayFilter`）与分叉链树（均已迁至 `review-web`）。
- 状态机只有一个迁移入口 `registry.transition(sessionId, to, opts)`：按合法迁移表校验，非法迁移 409，同状态重复迁移是幂等 no-op。可达路径：`discovered → loading → ready ⇄ running`，`loading → failed`（装配失败），`failed → loading`（重装）/ `failed → running`（回合重试，运行时可复用），`ready`/`running`/`failed → evicted`，`evicted → loading`（重装）。
- `GET /api/sessions/:id/trajectory` 保留单路径只读正文（canonicalize 后文本，或本地运行时的权威文本），专供 `ChatPage` 在惰性分叉（`occupied`）预览阶段拉取前文；`/trajectory/index` 与 `/trajectory/range` 索引分页路由已迁至 `review-web`。
- 集合流与列表接口用瘦投影 `projectRow`，除侧栏读的基础字段外，还携带 `latestMessage`（最近一轮用户意图摘要）与 `telemetry`（`startedAt`、`completedTurns`、`tokens` 累计及上下文水位、细粒度 `phase` 状态 `output(thinking/talking/tool_calling)` / `wait(wait_tool/wait_user/wait_llm)` 与实时 I/O TPS 指标），供 `agent-web` 活跃会话卡片直接消费；单实体接口仍用 `project` 展开整个实体，对话页要读 `error`、`queue`、`origin`。
- 模块工厂 `createPiModule` 导出 `commands.openSession({ sessionId, cwd? })`，供组合根注入给 `agent-web` 等模块一键跳转打开对应会话。
- 实体带 `originated`：`'web'` 表示从 pi-web 界面发起，`null` 表示未知。事实归 `sessions/origins.ts` 的清单（`$URSI_HOME/pi-web/sessions/origins.json`，最多 5000 条）。
- 集合流 `GET /api/sessions/events`：连接即推 `snapshot`（订阅时刻的完整集合，带 `epoch` 与 `revision`），之后推 `upserted` / `removed` / `meta`，15 秒一帧 `heartbeat` 保活；按 `home=` 或 `root=` 只收该作用域。重连不做增量补发，每次连接必推快照。
- 续接归 runtime 域：`POST /api/sessions/:id/runtime` 给已有会话装配本地运行时，`POST /api/sessions` 只新建，`POST /api/session-tasks` 起一次性任务。续接幂等：本进程已有它的运行时（含从它分叉出来的那份）直接返回；并发单飞，不出现并行追加同一份 JSONL。被别的进程占用时（`capabilities.occupied`）走 `SessionManager.forkFrom(源文件, cwd, 源目录)` 复制历史成新会话再装配，返回 `forked: true`，原文件不动。

### 侧栏与页面

#### 验收

- 侧栏只有一个：默认省去外框标题行并隐藏 pi home 管理区，自上而下直接展示「活跃会话列表（按项目分组，无折叠箭头、以缩进表达归属，搜索框）+ 底部按钮排（新对话、当前 home 切换开关、配置）」。点底部 home 名称展开/收起 pi home 管理区（列表点行切换，右键重命名/移除，「+」展开新增面板）；折叠成 32px 窄条时只显示 home 名。
- 工作区两种页面：对话页（`ChatPage`）、配置页（`ConfigPage`）。页面不持久化，刷新回到空对话页。
- 点侧栏活跃会话行直接进入 `ChatPage`：普通会话立即装配运行时并接通 `/events` 事件流；被其它进程占用的会话做惰性分叉，先只读预览前文，发送首条消息时才分叉装配。外部进程刚启动且尚未将 `.jsonl` 落盘时，心跳合流将其 `filePath` 视为 `null`（直到文件实际出现），`ChatPage` 不提前请求 `/trajectory` 与 `/facts` 并给出未落盘提示。
- 空对话页的 `cwd` 默认回落到 `runtime-profile` 的 `defaultCwd`。工作台接入时跟随 fs-web 当前选中目录（选中文件取所在目录），本机 `file://` 与远程 `ssh://<设备>/abs/path` 都接受：远程目录原样作为 `cwd` 传给服务端，TUI 与无头任务在该设备上启动，顶栏显示该 URI。独立入口没有文件栏时只保留 `defaultCwd`。
- `ChatPage` 顶栏保留「本次运行」事实胶囊（`FactsPanel`），主区使用 `ChatReadingView`（保留左侧 `Outline` 大纲树与连续 tool call 汇聚折叠），去掉独立的「轨迹」切换按钮与 `TrajectoryViewer`（已迁至 `review-web`）。
- 会话行右键菜单给复制会话 ID、复制文件路径、释放运行时（仅本进程装配过的会话可用，释放当前会话后回到空对话页）、删除会话，不再重复给「继续会话」或「打开」。
- 状态栏给出 home 与当前页面的摘要。

### 运行事实

运行事实（`SessionFacts`）是会话的第二个只读子资源：这次会话实际上用了什么模型、看到哪些 skills、连了哪些 MCP server、有哪些工具。它只能由会话文件或 pi 运行时给出，不能从 home 的配置目录反推——配置是「现在想让它怎样」，事实是「当时实际上怎样」。

#### 验收

- `GET /api/sessions/:id/facts` 返回 `{ source, model, skills, mcp, tools, promptSectionKeys, recorded, reason? }`；`model` 含 `initial`/`current`/`thinkingLevel`/`changes[]`，`skills` 含 `listed`/`read`，`mcp` 含 `servers`/`note`，`tools` 含 `names`。
- 会话有本地运行时则由运行时直接投影（`source: 'runtime'`）：模型、思考等级与活跃工具按运行时当前值字段级覆盖重放结果（刚切过模型时文件里还是旧值），MCP 不覆盖。
- 没有本地运行时读会话文件重放（`source: 'file'`）；两种来源同一份返回形状，客户端只按 `source` 显示口径。
- 可空字段为 `null` 表示「会话文件里没记」，不是「会话里没有」。无头老文件没有系统提示词与工具声明，`recorded: false` 并带 `reason: 'not_recorded'`。
- MCP server 清单是尽力推断（提示词分区只列间接暴露的 server，其余从工具名前缀推断），`mcp.note` 说明口径，与 `servers` 同时为 `null` 或同时有值。
- 实体不存在 404 `session_absent`；既没有本地运行时也没有会话文件 409 `session_not_local`。
- `facts/` 零依赖：`replay.ts` 只做 JSON 与字符串处理，不读配置目录、不做 IO、不 import `config`，输入就是会话文件内容。
- 会话页在线程顶栏内嵌事实面板（`web/src/views/chat/facts-panel.tsx`），只读这份事实，随事件流的节流帧重拉（默认收成顶栏胶囊，点击以浮层展开详情，不额外占行高）；拿不到（409 / 404 / 网络失败）就整块隐藏，不在前端拼。

### 侧栏与页面

#### 验收

- 侧栏只有一个，从上到下：pi home 管理区（列表，点一行切换，右键重命名/移除，「+」展开新增面板）、目录行（只展示当前会话根，无切换入口）与按项目分组的会话列表、底部按钮排（新对话、配置）。折叠成 32px 窄条时只显示 home 名。
- home 只有一份真源（`pi-store`）：侧栏切换后，会话列表的根自动换成该 home 的 `sessions/`，当前目录清空，页面离开会话页。会话根没有独立入口：`root=` 查询参数与外部目录扫描能力仍由服务端保留，供接口层使用，但界面上根始终锁在 home 的 `sessions/`。
- 工作区两种页面：会话页、配置页（六个分区，首次进入才挂载，挂载后保留；退出回到进入前的页面）。页面不持久化，刷新回到空会话页。
- 会话页只有一个，路由键只用 `sessionId`：`id` 为空是空会话页（原「新对话页」），非空是某条会话。建立、发起、继续三种动作都在这一个页面的同一个输入框里完成：空会话页发首条消息才建会话（`createChat`），建完页面原地填上 id，不换页、不重挂输入框；点会话行进入已有会话，发消息先装配运行时（只传 `sessionId`）再发送，轨迹切到事件流里的权威 transcript。被占用的会话做惰性分叉：进入时不装配（装配即分叉落盘），页面只读展示文件轨迹（本进程运行时开着时订阅会话流），输入框可用；发首条消息才装配，服务端届时分叉，分叉出的新会话接管页面并接上它的会话流。占用判断由组合根把集合流投影传给 chat（`rowOf`），chat 模块不直接读 sessions 的控制器。
- 空会话页没有表单：目录来自侧栏点选的组头（`cwd = projectKey`）或会话行（`cwd = row.cwd`），都没选时发送禁用。模型与思考级别在输入框栏上选。
- 会话页入口只有一个：侧栏点会话行。右键菜单给复制标识、释放运行时（仅本进程装配过的会话可用）、删除，不再重复给「打开」。复制（ID 与文件路径）走共享的 `@ursi/clipboard`：局域网 HTTP 非安全上下文下异步剪贴板不存在，退回文本域兜底；成功提示「已复制」，失败提示原因，不静默。
- 会话页：点会话行进入，只读渲染轨迹（`GET /api/sessions/:id/trajectory`）；进入或回到一条会话时轨迹定位到最新消息（组件不重挂，跳底标记按 sessionId 重置），之后的流式输出只在用户停在底部附近时跟随；流式响应头部以 300ms 节拍动态展示估算输出 token 与实时 `t/s` 速率徽章（按 `streamMessageKey` 保持跨切页/重连起点，0.5 秒冷启动后显示），落盘后的助手卡片在 `usage` 旁展示平均输出 `t/s`；停止、排队、扩展 UI 回执与原对话视图一致；会话内换模型只影响本会话。界面发起的会话，标题行紧贴标题显示同一枚来源徽标（`ThreadHeader` 的 `badge` 槽）：徽标在标题格内、长标题先省略，因此不会被截掉。运行时的释放是资源管理，不是用户意图，入口在侧栏会话行右键「释放运行时」，空闲 30 分钟与服务进程退出也会自动释放。
- 会话列表：按项目分组（一层目录，`projectKey` 就是会话头里的 `cwd` 原文），组头显示相对所有项目公共前缀的路径，点组头行翻转展开并把该目录设为当前目录（点 chevron 只翻转）；按日筛选、搜索、删除、查看轨迹。默认只看今天：几天没打开时首屏只剩最近的活动，完整历史用搜索或「全部」找回；最近 7 天的条形可多选，「全部」清空筛选；活着的会话（实体上有任一运行态，含空闲）豁免日期筛选。换 home（即换根）重置为「只看今天」。项目组默认折叠，只有会话页指向的会话所在的组展开，有搜索词时命中的组全部展开，每组先显示 8 条。活着的会话在行首用绿点标出，旁边显示它最近用的模型；界面发起的会话在行尾带一枚小窗图标（`views/origin-badge.tsx` 的 `WebOriginBadge`，`title` 与 `aria-label` 都是「从 pi-web 界面发起」），CLI 起的会话不加反向标记：它在列表里是多数派，逐个打标只会让列表变花。徽标用 `SidebarRow` 的 `trailing` 槽，不挤行首的绿点与标题起点。
- 存活只有一个口径：实体上的 `runtimes`。本进程装配的与其它进程心跳合流后挂在实体上，随清单一起到达，侧栏不另拉接口；`state=live` 只表示「本进程装配过」，不是心跳在跳。心跳先于扫描到达时按心跳里的路径与目录建 `discovered` 占位实体，归属按会话文件落在哪个 home 的 `sessions/` 下判定，随后扫到同一文件由扫描认领；这样别的进程正在用的会话不会因为还没扫到而从清单里缺席。
- 配置页：模型配置（默认模型、思考级别、启用模型、自建 provider 与发现模型）、常规设置（工具/codemode 等非模型项）、skills、subagent、插件、MCP；不提供凭据编辑，凭据由 pi CLI 登录维护，模型测试/发现只读 auth.json。写配置文件带乐观锁与 `.bak-manager` 备份，回显的 apiKey 一律遮蔽。列表型分区统一「左列表 + 右详情 + 底部状态行」骨架（`components/layout.tsx`），分区内容始终在视口内滚动；高度链约定见 `module.css` 头注释。插件分区额外提供内置扩展的一键安装/卸载：复制进 home 的 extensions/，已安装则覆盖，会话列表的运行态功能随之开启。
- 模型配置分区：pi 的模型相关配置收在一个菜单里——默认模型与思考级别（settings 受管 key）、启用模型（enabledModels，含模型目录刷新）、自建 provider（models.json，发现/测试/编辑）。
- 自定义模型的发现模型：从上游 `/models` 拉取后展示可浏览列表（按 id/名称过滤、上游内去重），草稿已有同 id 模型的行打「已存在」标记，其余行逐个「添加」或「添加全部缺失」；草稿 JSON 字符串是唯一真源，保存仍走 models.json 合并写回。
- 选根面板用共享目录浏览器（`@ursi/directory-picker`）：面包屑逐级进入、路径回车直接打开、每目录显示会话数标注。
- 状态栏给出 home 与当前页面的摘要（会话运行态 / 会话数 / 配置）。

### 运行与任务

#### 验收

- 对话上限 `PI_WEB_MAX_CHATS`（默认 8），空闲 30 分钟自动释放并保留文件；进程退出统一释放（abort → dispose → settleCredentialWrites → 删本实例心跳）。
- 一次性任务用同一实体（`kind: 'task'`）：`execution` 记录超时、结果、输出长度与最后助手文本；并发上限 `PI_WEB_MAX_TASKS`（默认 4），超时 `PI_WEB_TASK_TIMEOUT_MS`（默认 600000）。
- 跨进程心跳的合流由 `server.ts` 启动的定时器驱动（12 秒一次，启动时立即跑一次），会话清单只读、不触发合流。心跳超过 60 秒没续写视为失联，同机条目再用 pid 判活。
- pi SDK 未安装时配置与浏览仍可用，对话与任务返回 503。

## 模块结构

- `server/src/server.ts`：入口与组合根（配置 → 路由 → 静态 → 信号）：把「本地运行时的权威行文本」接到会话域，启动心跳合流定时器。
- `server/src/config.ts`、`state.ts`：唯一读环境变量与状态目录布局的地方。
- `server/src/http/`：路由表（段匹配 + 每条路由声明 home 策略）、响应原语、静态托管。
- `server/src/shared/`：pi home 校验、SDK 按需加载、原子写与乐观锁、JSONC、frontmatter。
- `server/src/config/`：home 注册表、settings / skills / agents / mcp / models / plugins 的文件级读写与路由。
- `server/src/sessions/`：会话实体注册表（`registry.ts`，由本地运行时与跨进程心跳驱动，带变更订阅）、删除、界面发起来源清单（`origins.ts`）、单路径轨迹预览（`canonicalize.ts`）、集合流与路由。不 import runtime。
- `server/src/runtime/`：活会话运行时域：装配（新建 / 续接含分叉 / 一次性任务）、turn、SSE 事件流、abort / 模型切换 / 交互应答 / evict、跨进程心跳读取与合流、运行时事实投影。
- `server/src/facts/`：纯提取域：`types.ts` 是 `SessionFacts` 契约，`replay.ts` 把会话 JSONL 重放成事实（零 IO 零依赖，不 import `config`）。
- `web/src/pi-store.ts`、`pi-context.tsx`、`pi-nav.tsx`：pi home 清单与当前 home、当前页面（`chat` / `config`）与目录。
- `web/src/module.tsx`、`pi-sidebar.tsx`、`pi-workspace.tsx`、`pi-status.tsx`：组合根、侧栏、按页面渲染、状态栏。
- `web/src/composer.tsx`、`config-page.tsx`：输入框与配置页。
- `web/src/views/thread/`：`ChatPage` 与 `ChatReadingView`（左侧 `Outline` 大纲树 + 折叠汇聚的 tool call + 内联流式输出）及滚动跟随 `useThreadScroll`。
- `web/src/views/{config,sessions,chat}/`：三个子模块的控制器、API 与组件（只做渲染镜像，不互相 import，跨模块走组合根）。
