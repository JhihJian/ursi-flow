---
parent: ../../SPEC.md
references:
  - HTTP.md
  - ../agent-web/SPEC.md
  - ../pi-web/SPEC.md
  - ../tmux-web/SPEC.md
  - ../../packages/workspace-shell/MODULE-CONTRACT.md
  - ../../packages/location/SPEC.md
---

# Agy Web（Antigravity CLI 工作台）

## 功能意图

Antigravity CLI (`agy`) 的浏览器端专职工作台：以 `conversationId`（Antigravity 会话 ID）为唯一身份，直接复用 `agy` 原生 CLI TUI 处理多轮交互、斜杠命令、子 Agent 与工具权限确认，同时在服务端旁路直读 `~/.gemini/antigravity-cli` 的进程锁（`presence/*.lock`）、会话摘要库（`conversation_summaries.db`）与轨迹日志（`brain/<id>/.system_generated/logs/transcript.jsonl`），向工作台侧栏与 `agent-web` 观察台提供细粒度实时会话卡片流，并通过无头模式（`agy --print`）提供一次性 Agent 任务 `prompt()` 接口。

遵循「基座是契约不是服务」原则：

- 会话事实留在 `~/.gemini/antigravity-cli`（`AGY_HOME`），`agy-web` 不另建数据库复制会话，也不要求安装额外心跳插件。
- 目录浏览与新建复用组合根注入的 `fs-web` 能力（`DirCompleter`），产物查看（`brain/<id>`）与代码文件链接通过组合根注入的 `fs-web` `openLocation` 打开。
- 运行中会话卡片接口（`GET /api/sessions` 与 `GET /api/sessions/events` SSE 集合流）与 `pi-web` 保持同构，供 `agent-web` 直接消费并支持双击卡片一键跳转打开对应的 `agy` TUI 会话。

交付形态：

- `server/`：零依赖 Node 24 进程（默认 `0.0.0.0:8096`，`AGY_WEB_PORT`），提供活跃会话投影、SSE 集合流、基于 `POST /api/session-tasks` 的无头 `prompt()` 一次性任务运行器、基于本机 PTY + `tmux` 或 `@ursi/resource-engine` 远程 PTY 流的 `WS /api/sessions/:id/terminal` TUI 桥接，以及基于 `agy -p /usage` 的账号额度查询。默认通过 `@ursi/resource-engine` 向 fs-web（默认 `http://127.0.0.1:8199/api/fs-web`，可用 `FS_WEB_HOST` / `FS_WEB_PORT` 覆盖）发现已登记设备上的远程活跃会话（经 `@ursi/sqlite-query` 的只读查询、心跳 `watch`、`presence` 锁与 `transcript.jsonl`）并支持在 `ssh://` 目录发起远程 TUI 与无头任务。
- `web/`：工作区模块 `agy`（`@ursi/agy-web/module`），左侧栏按项目（`workspace_uris`）分组仅展示当前活跃会话（支持在项目目录或会话右键菜单直接在对应目录新建 TUI 会话，从 tmux 退出 `agy` 进程或点击关闭时自动停止对应 tmux 窗口并从侧边栏移除会话），主工作区不设顶部标签栏，直接提供会话顶栏（项目目录、模型/模式/力度选择、账号额度胶囊、Token 与速率遥测胶囊、快捷 TUI 指令与 Artifacts 入口）及 xterm.js 承载的原生 `agy` TUI。

## 界面功能验收指标

下面五条是本模块的闭环验收，任何一条不成立都算功能不可用。排查与回归都按这五条走。

1. **启动本机 agy**：在 agy 工作台选定本机目录点「新建 TUI 会话」，页面出现可交互的原生 `agy` TUI，会话立即出现在侧栏与 `agent-web`。`cwd` 不存在、`agy` 不在 PATH、用户中途关页，都只影响这一个会话，服务进程不退出。
2. **启动远程设备的 agy**：在 fs-web 选中 `ssh://<设备>/abs/path` 目录后新建 TUI 会话，`agy` 在该设备上启动并绑定该目录。远程 `agy` 装在 `~/.local/bin`、`/opt/homebrew/bin` 等登录 shell 才有的路径下时也能启动。
3. **从 fs-web 目录直接启动**：在 fs-web 点选任意目录（本机或远程），agy 顶栏 CWD 立刻显示该目录，点「新建 TUI 会话」就在该目录启动，不需要再选一次。选中文件时取其所在目录。
4. **切设备快速查到活跃会话**：任意已登记设备上有 `agy` 进程持有 `presence/<id>.lock`，该会话在锁出现后 3 秒内进入 `GET /api/sessions` 与 SSE 流；进程退出后 15 秒内移除。探测不依赖心跳插件是否安装。
5. **会话列表与状态正确**：侧栏只列有活跃进程、本服务打开中 TUI 或本服务运行中任务的会话，按项目目录与设备分组，分组与会话行均标识所属设备（本机或远程设备名），每行显示阶段（思考 / 输出 / 工具调用 / 等待工具 / 等待用户）与轮数和 Token；阶段与 Token 来自心跳时实时更新，没有心跳时显示 `等待用户` 并以 SQLite 的 `step_count` 折算轮数。外部终端启动的会话默认在侧栏隐藏（可通过侧栏开关切换显示），显示时标「外部」；web 启动的会话可一键关闭。远程会话的目录始终是 `ssh://` URI，不退化为裸路径。

## 关键功能与验收

### 活跃会话探测与遥测投影

#### 验收

- 服务端直读 `AGY_HOME`（默认 `~/.gemini/antigravity-cli`）：
  1. **进程锁探测（`presence/<conversationId>.lock`）**：这是「会话活跃」的唯一事实来源。本机用 `lsof +D <AGY_HOME>/presence` 一次列出所有持有锁文件的进程（Linux 与 macOS 同一条命令，耗时 200ms 内），远程设备经 `ursi-agent` 执行同一条命令。由此得到 `conversationId -> pid`，再按平台补全 `TMUX_PANE` 与进程工作目录兜底（Linux 读 `/proc/<pid>/environ` 与 `/proc/<pid>/cwd`，macOS 用 `lsof -p <pid>` 读 cwd）。锁文件存在但没有进程持有它视为陈旧，不算活跃。每 2 秒扫一次，结果整体替换。
  2. **生命周期心跳插件合流（`plugin/agy-session-heartbeat` -> `state/running-sessions/<conversationId>.json`）**：只提供实时 `phase` 与 `tokens` 遥测，不决定会话是否活跃。提供与 `pi-session-heartbeat.ts` 同构的 v2 Antigravity 插件（通过 `hooks.json` 的 `SessionStart`、`PreInvocation`、`PreToolUse`、`PostToolUse`、`PostInvocation`、`Stop` 钩子原子写出），并提供 `GET /api/plugin` 与 `POST /api/plugin/install` 一键部署到 `~/.gemini/config/plugins/agy-session-heartbeat`。心跳文件里出现但锁探测里没有的会话不进活跃列表。
  3. **元数据合并（`conversation_summaries.db`）**：只读查询 `conversation_summaries` 表，提取 `title`、`preview`、`workspace_uris`（位置契约 URI 数组，如 `["file:///data/dev/ursi-flow"]`）、`status`、`parent_conversation_id`、`step_count`、`last_modified_time`、`last_user_input_time`。
  4. **实时轨迹遥测（`brain/<id>/.system_generated/logs/transcript.jsonl`）**：读取活跃会话的 `transcript.jsonl`，提取首条用户提问 `firstMessage`、最新一轮用户指令 `latestMessage`（自动剥离 `<USER_REQUEST>` 等系统包装标签）、已完成回合数 `completedTurns`、模型名 `model`、累计 Token（`input`、`output`、`cacheRead`、`total`）与当前上下文水位 `contextTokens`，并推导细粒度阶段 `phase`：
     - `output`（`thinking` | `talking` | `tool_calling`）：附带 `inputTokens`、`outputTps` 与 `streamingOutputTokens`。
     - `wait`（`wait_tool` | `wait_user` | `wait_llm`）：工具执行期间展示 `toolName` 与参数摘要 `toolDetail`（如 `toolSummary`、`Path` 或 `CommandLine`）；调用 `ask_question` 时标记 `wait_user`（`interactionKind: 'select'`）。
- `GET /api/sessions` 与 `GET /api/sessions/events`（SSE）返回与 `pi-web` 同构的会话投影列表；默认只返回当前活跃会话（有进程持有 `presence` 锁、本服务正在运行的无头任务或本服务打开中的 TUI 会话）。实体的 `cwd` 对远程会话是 `ssh://<设备>/abs/path`，`locationUri` 同值，前端所有以 `cwd` 为参数的调用都原样传回服务端。当 `agy` 进程退出（锁释放 / PTY 正常结束）或用户主动关闭会话时，服务端自动清理本地登记与残留心跳文件，并终止关联的受管 `tmux` 会话或窗格，通过 SSE `removed` 事件实时通知侧栏与终端面板移除。

### 专职化 TUI 终端封装

PTY 与 WebSocket 的骨架来自 `@ursi/pty-relay`，本模块只负责拼 `agy` 的启动命令与维护活跃会话登记。

#### 验收

- 所有终端会话以 `conversationId` 寻址（新建会话时支持传 `new` 或由 `POST /api/sessions` 预建会话分配标识）：
  - 远端/本机有 `tmux` 时，每个会话映射到确定性的 tmux 会话名 `agy-<id前8位>`：
    - 若该会话已在某个 tmux pane 中运行（`tmuxPane` 非空），WebSocket 直接 attach 到该进程所在的 tmux 会话，实现桌面终端与 Web 端无缝共享同一 `agy` TUI。
    - 若该会话未在运行，执行 `tmux new-session -A -s agy-<shortId> -c <cwd> -- agy --conversation <id>`（新建会话时带 `--model`、`--mode`、`--effort` 或 `-i <initialPrompt>`），直接以 `agy` 作为窗口主进程，退出 TUI 即自动结束 tmux 会话。
  - 本机无 `tmux` 时自动回退为直接在本机 PTY 中启动 `agy`。
  - PTY 一律经 `@ursi/resource-engine` 的 `openPty` 打开，本机 `file://` 与远程 `ssh://` 同一条路径，不再另起 `python3` 脚本。启动命令在本机与远端都包在登录 shell（`sh -lc`）里，使 `~/.local/bin`、`/opt/homebrew/bin` 等用户安装目录进 PATH。
  - 启动失败（目录不存在、`agy` 不在 PATH、PTY 创建失败）以 WebSocket `error` 帧回给页面并移除该会话登记，服务进程本身不退出。
  - 会话活跃性有两条来源，取并集：有进程持有 `presence` 锁（外部终端或 web 启动后已发过消息的 TUI），或本服务打开的 PTY 仍在。`agy` 到欢迎页时还不建会话、不拿锁，所以 web 打开的 TUI 在发出第一条消息之前靠 PTY 撑着，不能因为「还没见到锁」就撤出列表。关标签页只断开 PTY，`tmux` 里的 `agy` 继续运行，锁接管它的生死；PTY 结束时进程从未被锁探测到过才撤登记。关掉它只有一个入口：侧栏 `×` 或 `DELETE /api/sessions/:id` 杀受管 `tmux` 会话。
  - 若该会话正被外部终端进程或后台无头任务占用（`originated !== 'web'` 或 `occupied: true`），服务端与前端将其作为受保护的外部会话处理：外部会话默认在侧栏隐藏，用户开启显示开关后可见，侧栏标注「外部」徽标且不渲染强制关闭按钮 `×`，点击时主工作区展示只读观察视图（实时阶段 `phase`、模型、轮数、Token、宿主 PID、最新指令，以及查看 Brain 产物或在此目录新建 Web TUI 会话的快捷入口），防止网页端抢占会话锁或误杀外部终端正在运行的任务；当用户在原外部终端退出 `agy` 后，会话自动从侧栏移除。
- 主工作区顶栏提供 Agent 语义快捷操作：切换/定位项目目录（`DirCompleter`）、查看实时 Token、上下文水位（支持点击发送 `/context` 与 `/compact` 压缩上下文）与阶段胶囊、一键向 TUI 发送 `Esc`（中断当前输出），以及一键在右侧 `fs-web` 文件栏打开该会话的 `brain/<id>` 产物目录。
- 终端面板来自共享的浏览器终端层（`@ursi/terminal`，亮/暗双主题灰阶印刷色板、选中即复制与 OSC 52、Ctrl/Cmd+F 搜索、稳定列行与 DPR 修复），本模块只负责拼 WS 地址与 `agy` 启动参数；声明 `keepMounted: true` 保证折叠或切换模块时不丢失终端状态。

### 无头一次性任务与 `prompt()` 接口

#### 验收

- `POST /api/session-tasks` 接收 `{ instruct, cwd?, model?, effort?, mode?, agent?, jsonSchema?, timeoutMs?, wait? }`：
  - 校验 `instruct` 非空，`cwd` 支持本机位置（`file:///abs/path`、裸绝对路径或 `~`）与远程 `ssh://<设备>/abs/path`（缺少设备名或格式非法返回 400）。
  - 在目标 `cwd` 下通过 `agy --print "<instruct>" --output-format json`（或 `stream-json`）启动无头子进程，默认 `--mode auto --dangerously-skip-permissions`，支持传入 `--model`、`--effort`、`--agent` 与 `--json-schema`。
  - 任务运行期间自动注册进活跃会话表（`kind: 'task'`），实时同步到 `GET /api/sessions/events`，在 `agent-web` 观察台中以 `AGY · TASK` 卡片展示进度。
  - `wait: true` 时等待任务完成并返回 `{ session, task }`（含 `answer` 与解析后的 `structured` JSON）；`wait: false`（默认）时立即返回 201 `{ session, task }`，调用方可通过 `GET /api/session-tasks/:id` 查询或 `POST /api/sessions/:id/abort` 取消。
- 模块工厂 `createAgyModule` 导出 `commands`：
  - `openSession({ sessionId, cwd? })`：供 `agent-web` 双击卡片或点「在 Agy 打开会话」一键跳转到 `agy` 模块并连接对应 TUI。
  - `prompt(options)`：供工作区其他模块以函数调用方式发起一次无头 `agy` Agent 任务并拿到回复结果。

### 账号额度查询

#### 设计

额度事实只在 Google 的 `daily-cloudcode-pa`，而只有 `agy` 自己能用系统钥匙串里的 Google 凭据访问它，所以不另起 HTTP 客户端，把 `agy` CLI 当鉴权通道：以 print 模式执行 `agy -p /usage --output-format json`，解析它打印的 JSON 信封 `command.data.groups[].buckets[]`。读取落在服务端单文件 `server/src/agy-usage.ts`，不落盘，不复制到其它模块。

每次探测都会启动子进程并消耗极少量额度，所以 `GET /api/usage` 在服务端做 5 分钟缓存与并发合并，前端每 5 分钟读一次缓存，只有用户点击胶囊才强制重读。

#### 验收

- 读取前先执行 `agy --version`（5 秒超时）：版本低于 1.1.11 时拒绝读取并返回 `unavailable`，因为旧版在 print 模式下会把 `/usage` 当成普通提示发给模型并消耗额度。
- 执行 `/usage`（30 秒超时，注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`）后解析信封，只接受 `status` 为 `SUCCESS`、`command.name` 为 `usage` 的记录：
  - `disabled` 为 `true` 的桶丢弃，因为它表示不计量，画成未使用会在耗尽的池子旁边凭空造出余量。
  - `remaining_fraction` 换算为整数 `usedPercent`，`window` 为 `weekly` 归周窗口、`5h` 归会话窗口，其它窗口原样保留。
  - `reset_time` 为 1970 的桶把 `resetsAt` 归 `null`，表示从未使用、没有重置时间。
  - `weekly` 与 `session` 各取同类窗口里 `usedPercent` 最大的桶，不做平均，因为任一模型池耗尽就代表该窗口不可用。
- 三类消耗额度的风险各自有拦截：
  - stderr 出现 `Authentication required. Please visit the URL` 表示 agy 弹出了浏览器登录页，返回 `missing-credentials` 并把 `retryAtMs` 设为 `Number.MAX_SAFE_INTEGER`，自动查询直接返回缓存不再拉起 agy，手动刷新可越过。
  - stdout 里 `num_turns` 大于 0 或 `conversation_id` 非空，说明 `/usage` 被当成 prompt 执行了，把该 `agy` 加入进程级黑名单，本进程内不再自动读取。
  - 两种判定都在确认没有有效读数之后才做，正常的额度回复不会被误判。
- 失败按 `AGY_ERROR:` 结构化错误优先分类：`UNAUTHENTICATED`/401 归未登录（`unavailable`），`PERMISSION_DENIED`/403 归无订阅，`RESOURCE_EXHAUSTED`/429 归限流，5xx 归服务端错误，结构化匹配不上再回退到未登录短语匹配。展示给用户的 agy 错误文本剥离终端控制符、脱敏邮箱与长 token，截断到 160 字符。
- 顶栏额度胶囊在 `ok` 时显示 `W <周已用>% · 5h <会话已用>%`，按最紧窗口分三档灰度（低于 70% 常态、70% 起加深、90% 起反白），悬停展示各分组明细与重置时间，点击强制刷新；非 `ok` 时显示原因，读不到时保留上次结果。
