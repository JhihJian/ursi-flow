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

pi coding agent 的浏览器端：配置、对话、会话浏览三件事操作同一套领域模型。

一份 pi home 决定整套能力（模型、凭据、skills、agents、MCP、工具策略），因此 home 是全应用唯一的上下文轴：配置写它的注册表字段，对话用它装配运行时，会话浏览的默认根是 `<home>/sessions`。

会话只有一个身份 `sessionId`（会话头 `SessionHeader.id`）。磁盘上的历史文件、内存里加载的会话、正在收发的对话、一次性任务、子会话，都是同一个 `PiSession` 实体的不同状态投影；运行态（本进程与其它进程的心跳）挂在实体的 `runtimes` 上，不再有独立的运行态接口。

交付形态：

- `server/`：一个零依赖 Node 24 进程，托管 `/api/*` 与独立页面；pi SDK 按需加载。
- `web/`：一个工作区模块 `pi`，一个侧栏（home 管理区、目录与会话列表、底部按钮排）与两种页面（会话、配置）。设计见 `docs/design/pi-web/SINGLE-SIDEBAR.md`。
- 数据与状态：`$URSI_HOME/pi-web`（home 清单、特别关注、模型目录缓存）；会话文件仍写在各自 pi home 的 `sessions/`。没有扫描索引：全库扫一遍 45ms，比读索引还快。

边界：不做多用户与鉴权（部署在可信局域网，入口防护由前置层承担）；不做终端、文件浏览、附件与图片输入；不改写别人的会话内容（写操作只有三处：删除会话文件、记录特别关注、在自己的状态目录记下界面发起过的会话）。

## 关键功能与验收

### pi home 实体

#### 验收

- `GET /api/homes` 的每条记录都带 `sessionsRoot`、`profileRevision` 与 `capabilities`（skill / agent / mcp / 插件数量、默认模型、是否有可用凭据），前端不自己拼路径或统计。
- home 清单原子落盘到 `$PI_WEB_STATE/homes.json`；条目 id 是 realpath 的 sha256 前 16 位，跨重启稳定。
- 创建支持初始化、复制、登记三种模式，只创建最后一级目录，目标已存在且非空返回 409。路径输入框旁的「浏览」按钮打开 `Dialog` 弹框，内嵌宽版面选目录器 `DirCompleter`（`variant=dialog`，双栏带检索，数据源是组合根注入的 fs-web `browse`），选中本机位置回填路径；选中远程位置在弹框内就地报「pi home 只能在本机」。独立入口没有组合根时不渲染「浏览」按钮，只保留手输。服务端没有浏览路由。
- 目录入参是[位置契约](../../packages/location/SPEC.md)的 URI：接受 `file:///abs/path` 与本机简写（裸绝对路径、`~`），响应返回 realpath 后的 URI。pi 只在本机运行，`ssh://` 入参一律拒绝，选目录器不接设备切换。
- `GET /api/homes/:id/runtime-profile` 返回服务端解析好的模型候选（`enabledModels` 范围、provider 与显示名、支持的思考档位与映射）、subagent 清单、默认 cwd 与会话根；前端不重算匹配规则。
- 配置写入返回新的 `profileRevision`；该 home 下已加载的会话据此标记 `stale`。

### 会话实体

#### 验收

- 会话 id 取会话头 `id`；服务端创建时用 uuidv7 铸造并经 `SessionManager.create(cwd, dir, { id })` 写入文件头，内存态与磁盘态同键。
- `GET /api/sessions` 支持 `home`（home 路径或 id）与 `root`（任意绝对目录）两种作用域，返回同一份实体：实体归属跟随最近一次扫到它的作用域（运行中的除外），换一种访问方式列表不变空；带 `since` 时未变化回 `notModified`，变化回完整列表（epoch 不匹配时要求整份重取）。
- 扫描调 `review-catalog` 原生模块（Rust，源码在 `apps/review-web/catalog`，由 `scripts/build-napi.sh` 编译到 `server/native/`），只收首行是 `{"type":"session"}` 的 pi 格式：同目录下别的工具落的文件（本机是 Claude Code 的任务队列转储，502 个）不是会话，不收。跳过名为 `subagents` 的子目录：pi 把子代理对话记在 `<会话id>/subagents/` 下，文件头只有父会话 id，它们不是独立会话。只读文件头 256KB 与尾 64KB，窗口外的字节不碰；`firstMessage` 是首条 user 行前 200 字，`modified` 是尾窗口内最后一条 user 或 assistant 行的时间，不数消息数。扫描读会话头的 `parentSession`（父会话文件绝对路径）写进实体的 `parentFile`；三条写入口径一致：扫描认领缺失时补写、运行中实体缺失时补写（已填不覆盖，先到者优先）、本进程铸造新会话从 `SessionManager` 头部取，心跳占位实体带 `parentSessionFile`。扫描完成时清理失联的心跳占位：只删「discovered、无磁盘事实、无运行态、文件在本扫描根下且不在本次扫描结果里」的实体，真实会话不闪。
- 侧栏分叉链由前端从 `parentFile` 构建：父 id 取父文件名内嵌的 uuid（pi 会话文件名含会话 id），不做路径比对；父不在切片（被日期、搜索、「显示更多」或项目分组筛掉）时子升级为根，不出现悬空引用。链在组内先切片后建森林，默认折叠；链内含会话页正指向的会话或任一行有运行态时强制展开，压过用户手动折叠；运行中的 subagent 子会话以占位行挂父会话下，心跳结束后占位行随下一轮扫描的占位清理消失。
- 外部目录按 LRU 维护（默认 4 个）并带空闲 TTL（默认 30 分钟），过期即移出扫描目标，其下 `discovered` 实体被移除，文件不动。
- 状态机只有一个迁移入口 `registry.transition(sessionId, to, opts)`：按合法迁移表校验，非法迁移 409，同状态重复迁移是幂等 no-op。可达路径：`discovered → loading → ready ⇄ running`，`loading → failed`（装配失败），`failed → loading`（重装）/ `failed → running`（回合重试，运行时可复用），`ready`/`running`/`failed → evicted`，`evicted → loading`（重装）；`evicted` 另由下次扫描回落 `discovered`，`deleted` 由删除摘实体、不是迁移。续聊与起任务在装配前先显式 transition 到 `loading`，所以 `loading` 与 `running` 的删改分别返回 409 `session_loading` / `session_busy` 两个分支都真实可达。
- 扫描有自己的节拍：组合根启动时先扫一遍再监听（首帧不会是空列表），之后 15 秒定时重扫所有已登记 home 与还留着的外部根（单飞）；`GET /api/sessions` 只读注册表，读请求不触发扫描。一轮扫描的写入只登记不通知，扫完合并成一帧推给订阅者。扫完一个根目录顺带摘掉两类实体：失联的心跳占位、文件被外部删掉的。稳定状态下注册表不推帧：心跳续写 `updatedAt` 不算语义变化。
- 轨迹页（文件形态）索引先行、尾端优先分页：`GET /trajectory/index` 拿行号与 turn 边界（Rust 索引器，30MB 文件 2ms），前端从尾向前按 512KB 预算切片请求 `GET /trajectory/range`，每片增量 parse 进 viewer。打开轨迹页贴底看最新，首屏只要尾片（30MB 文件 30KB），数据路径 36ms。viewer 的 `ReadingView` 两级懒渲染（turn 级 + card 级），目录条目点击跳到 turn 结尾（落在下一 turn 开头前，短暂重瞄抗懒渲染漂移）。旧的整份 `GET /trajectory` 保留给流模式回切与导出。设计见 `docs/design/review-web/TRAJECTORY-STREAM.md`。
- 集合流与列表接口用瘦投影 `projectRow`，只带侧栏读的字段（1164 条 1.38MB 降到 654 条 540KB）；单实体接口仍用 `project` 展开整个实体，对话页要读 `error`、`queue`、`origin`。
- 实体带 `originated`：`'web'` 表示从 pi-web 界面发起，`null` 表示未知。事实归 `sessions/origins.ts` 的清单（`$URSI_HOME/pi-web/sessions/origins.json`，最多 5000 条，临时文件加 rename 落盘，读不动就当空清单）：`createChat` 只有在这次真开新会话文件时记一笔（新建与占用分叉都算），续聊已有文件不记，一次性任务不记；删除会话成功时一起清掉。不写进会话文件：多一行会跟着进 transcript 与轨迹页，还要改 Rust 扫描器才能读出来，而「谁发起的」是 pi-web 自己的行为记录。清单丢了退回未知，不会把 CLI 会话误标成界面发起。
- 集合流 `GET /api/sessions/events`：连接即推 `snapshot`（订阅时刻的完整集合，带 `epoch` 与 `revision`），之后推 `upserted` / `removed` / `meta`，15 秒一帧 `heartbeat` 保活；按 `home=` 或 `root=` 只收该作用域。重连不做增量补发，每次连接必推快照。
- 续接归 runtime 域：`POST /api/sessions/:id/runtime` 给已有会话装配本地运行时，`POST /api/sessions` 只新建，`POST /api/session-tasks` 起一次性任务。续接幂等：本进程已有它的运行时（含从它分叉出来的那份）直接返回；并发单飞，不出现并行追加同一份 JSONL。能否续接由 `capabilities.canContinue` 给出，不能返回 409 `session_not_continuable`；未落盘 409 `session_not_persisted`，文件已删 404 `session_not_found`。
- 续接的 cwd 以会话头为准，调用方可带 `cwd` 覆盖。原 cwd 不存在返回 409 `cwd_missing` 并带 `details.cwd`，前端让用户重选后重试。
- 被别的进程占用时（`capabilities.occupied`：同机另一个 pi 进程的心跳挂在这条会话上）不续写同一个文件：SDK 没有文件锁，两个进程各自追加会互相覆盖。续接接口用 `SessionManager.forkFrom(源文件, cwd, 源目录)` 复制历史成新会话再装配，返回 `forked: true`，新会话头带 `parentSession`、落在源文件所在目录、cwd 同原会话，原文件一个字节不动。占用只认「同机且 pid 不是本进程」的心跳：跨机心跳不算（那边写的是它自己机器上的副本），本进程自己的心跳也不算（pi-web 装配的会话同样加载了心跳扩展，实体上同时挂着 local 与 process 两条事实是常态，释放运行时后的心跳残留窗口内续接不误分叉）。`abort` 先取消运行中的一次性任务再走对话中止，两者都没有时返回 409 `session_not_local`。

### 轨迹

#### 验收

- `GET /api/sessions/:id/trajectory` 返回该会话唯一的轨迹：首行补齐 `type: "session"`、老写法映射成 `message` 行、坏行丢弃并计数；这是会话页只读模式与续聊模式共用的同一份权威。有运行时的会话返回 JSON 包裹（`{ text, revision, source: 'runtime' }`），客户端按 `content-type` 识别。
- 事件流里的轨迹帧分两型：连接首帧与压缩等非追加变化是全量 `transcript`，每轮对话的追加是 `transcript_append`（只带新增行），客户端拿全量帧无条件重置本地文本。客户端已从轨迹页加载完完整历史 turns 时，连接 `GET /api/sessions/:id/events?omitTranscript=1` 跳过首帧全量 `transcript` 回放，直接复用内存里的历史 turns 并只解析后续 `transcript_append` 增量。轨迹页对本进程运行中的会话不拉 trajectory，改订阅会话事件流拿同样的两型帧（追加帧先合并，500ms 一批再解析）；一次性任务的运行时不提供事件流，这类会话仍走 trajectory。正在执行的工具在会话页展示参数摘要与已运行时长（秒级跳动）：服务端把工具名、参数摘要（首个类路径/命令参数，截 120 字）与开始时刻（epoch）随 `tool_execution_*` 事件、`state` 帧的 `tools` 快照和集合流的活动字段三路投递，前端只渲染不计时；刷新页面、断线重连后由 state 帧还原计时不丢。
- 文件存在本地运行时且已落盘内容时以运行时为准，其它情况以文件为准；接口形态一致。
- 体积超过上限返回 413 与中文说明；支持 gzip 协商。
- 事件流 `GET /api/sessions/:id/events` 只对存在本地运行时的会话开放；对话进展（正在执行的工具、重试中、压缩中）也进实体 `runtimes[].activity`，随集合流推给侧栏。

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
- 会话列表：按项目分组（一层目录，`projectKey` 就是会话头里的 `cwd` 原文），组头显示相对所有项目公共前缀的路径，点组头行翻转展开并把该目录设为当前目录（点 chevron 只翻转）；按日筛选、搜索、特别关注、删除、查看轨迹。默认只看今天：几天没打开时首屏只剩最近的活动，完整历史用搜索或「全部」找回；最近 7 天的条形可多选，「全部」清空筛选；活着的会话（实体上有任一运行态，含空闲）豁免日期筛选。换 home（即换根）重置为「只看今天」。项目组默认折叠，只有会话页指向的会话所在的组展开，有搜索词时命中的组全部展开，每组先显示 8 条。活着的会话在行首用绿点标出，旁边显示它最近用的模型；界面发起的会话在行尾带一枚小窗图标（`views/origin-badge.tsx` 的 `WebOriginBadge`，`title` 与 `aria-label` 都是「从 pi-web 界面发起」），CLI 起的会话不加反向标记：它在列表里是多数派，逐个打标只会让列表变花。徽标用 `SidebarRow` 的 `trailing` 槽，不挤行首的绿点与标题起点。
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

- `server/src/server.ts`：入口与组合根（配置 → 路由 → 静态 → 信号）：把「本地运行时的权威行文本」接到会话域，启动定时重扫、心跳合流定时器与外部根回收。
- `server/src/config.ts`、`state.ts`：唯一读环境变量与状态目录布局的地方。
- `server/src/http/`：路由表（段匹配 + 每条路由声明 home 策略）、响应原语、静态托管。
- `server/src/shared/`：pi home 校验、SDK 按需加载、原子写与乐观锁、JSONC、frontmatter。
- `server/src/config/`：home 注册表、settings / skills / agents / mcp / models / plugins 的文件级读写与路由。
- `server/src/sessions/`：纯磁盘事实：扫描（`catalog.ts` 是原生模块的唯一 JS 入口）、轨迹、删除、偏好、界面发起来源清单（`origins.ts`，读方向产出实体上的 `originated`，写方向由 `registry.ts` 的 `markWebOriginated` 收敛成一个入口）、外部根、会话实体注册表（`registry.ts`，带变更订阅）、集合流与路由。不 import runtime。
- `server/src/runtime/`：活会话运行时域：装配（新建 / 续接含分叉 / 一次性任务）、turn、SSE 事件流、abort / 模型切换 / 交互应答 / evict、跨进程心跳读取与合流、运行时事实投影。
- `server/src/facts/`：纯提取域：`types.ts` 是 `SessionFacts` 契约，`replay.ts` 把会话 JSONL 重放成事实（零 IO 零依赖，不 import `config`）。
- 域之间的依赖方向：`sessions` 与 `runtime` 不互相 import，只共用 `sessions/registry.ts` 的实体表；`facts` 谁都不 import；两端由 `server.ts` 接线。
- `server/src/config/builtin-plugins.ts`：内置扩展清单与安装（文件复制，临时文件 + rename 保证原子）；探测规则复用心跳的 `detectPlugin`。
- `web/src/pi-store.ts`：pi home 清单与增删改的唯一真源。
- `web/src/pi-context.tsx`：当前 home 及其派生的 `sessionsRoot`；`pi-nav.tsx`：当前页面（轨迹、对话、配置三种）与当前目录。
- `web/src/module.tsx`：组合根，Provider 嵌套与 home 变化的跟随；`pi-sidebar.tsx`、`pi-workspace.tsx`、`pi-status.tsx`：侧栏、按页面渲染、状态栏。
- `web/src/composer.tsx`、`config-page.tsx`：唯一的输入框与配置页。
- `web/src/views/thread/`：轨迹页与对话页按工作预期区分。`TrajectoryPage` 面向事后多维分析（只读文件/流、完整 `TrajectoryViewer` 含 `Reading / Ledger / Trace / Diagnostic` 切换栏、「继续会话」入口在轨迹加载完成前禁用、加载完成后把 turns 写入内存缓存）；`ChatPage` 面向实时推进对话与上下文快速回顾（优先复用轨迹页缓存的 turns 并跳过 `/events` 首帧全量回放，使用专用 `ChatReadingView` 保留左侧 `Outline` 大纲树、将连续调用的 tool call 汇聚到默认折叠的区域并支持按需展开单次调用详情，流式思考、输出、工具、重试与压缩进展内联在 `.reading-thread` 末尾共用单一滚动容器）；`useThreadScroll` 是两边共用的滚动跟随，不各抄一份。
- `web/src/views/{config,sessions,chat}/`：三个子模块的控制器、API 与组件（只做渲染镜像，不互相 import，跨模块走组合根）。`sessions/` 的集合流客户端在 `collection.ts` 与 `hooks/useSessions.ts`：流优先、轮询兜底；`lib/activity.ts` 是侧栏与状态栏共用的进展文案。
- `web/src/module.css`：引入三份子模块样式与组合根布局 `pi-module.css`，供工作台引入；`standalone.css` 只服务独立入口。
