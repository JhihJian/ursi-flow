---
parent: ../..
references:
  - ../../../apps/pi-web/SPEC.md
  - ../../../apps/pi-web/HTTP.md
  - OVERVIEW.md
  - SINGLE-SIDEBAR.md
---

# Pi 会话的三种用法：轨迹、对话、续接

用户对 pi 会话有三件事：看已结束会话的轨迹、在正在运行的会话里继续干活、把一条已结束的会话重新跑起来接着干。前一件是只读的，后两件归 runtime 模块。

结论：

- **页面从「一个会话页两种模式」改为「两种独立页面」。** 轨迹页只读，对话页可交互，各有自己的路由键。现状是同一个页面里靠「有没有装配运行时」在两种数据源之间切换，只读用户会看到一个能发消息的输入框，想聊天的用户要点开历史会话再打字。
- **对话页以运行时为中心，不以会话文件为中心。** 页面的主体是「本进程装配的运行时」，历史会话进入对话页的唯一动作是续接：`runtime` 模块装配运行时，页面从此只跟事件流打交道。运行时被回收或服务重启时，对话页自己重装，不退页。
- **事件流补上集合层。** 现状是侧栏 15 秒轮询清单、对话页每条会话各开一条 SSE，运行中会话的进展要等下一次轮询才出现在侧栏。改为一条 SSE 持续推送会话集合的进展，挂在模块上，单会话的流只承载正文。
- **runtime 域成为续接、对话、进展同步的唯一负责人。** 装配入口（新建、续接、一次性任务）从 `sessions` 域挪到 `runtime` 域，`sessions` 域只剩磁盘事实与一个只读的轨迹文本来源。
- **点侧栏会话行恒定进轨迹页。** 绿点只表示「活着」，不决定点击行为。对话页的入口只有两个：轨迹页的「续接」与「新对话」。同一条会话的点击结果随服务端状态变化，用户无法预测。
- **终端里正在跑的会话也能接着聊，靠 fork。** 别的 pi 进程正开着同一个文件时不能续写它，两个进程往同一个 JSONL 追加会互相覆盖。这时「续接」变成「分叉续接」：用 SDK 的 `SessionManager.forkFrom` 把历史复制成一个新会话，新会话完全归本进程，原会话不动。

## 1 三种用法与页面

| 用法 | 页面 | 路由 | 数据来源 | 可做的动作 |
| --- | --- | --- | --- | --- |
| 看轨迹 | 轨迹页 | `trajectory` + `sessionId` | `GET /api/sessions/:id/trajectory`（文件） | 续接、删除 |
| 接着聊 | 对话页 | `chat` + `sessionId` | `GET /api/sessions/:id/events`（SSE） | 发消息、停止、排队、确认、切模型、释放 |
| 重新跑起来 | 对话页 | 同上 | 同上 | 同上，入口是轨迹页或侧栏的「续接」 |

`PiPage` 从 `{ kind: 'session'; id } | { kind: 'config' }` 改为三种页面：

```ts
type PiPage =
  | { kind: 'trajectory'; id: string }
  | { kind: 'chat'; id: string | null }   // id 为空是空对话页，发首条消息才建会话
  | { kind: 'config' }
```

空对话页只是对话页还没指向任何会话的状态，与现状一致：发首条消息才建会话，页面原地填上 id。

### 1.1 轨迹页

只读。读文件，不装配运行时，不连事件流，没有输入框。

例外：本进程开着这条会话的对话运行时（实体 `runtimes` 含 `origin: 'local'` 且 `kind: 'chat'`）时，轨迹页订阅会话事件流拿增量（首帧全量，之后 `transcript_append` 追加帧合并 500ms 一批再解析），不再定时整份重拉 trajectory；一次性任务的运行时没有事件流，仍读文件。运行时被释放后模式自动回切文件读取。

- 一条会话此刻在本进程有运行时，轨迹页照样可看。它不感知来源：事件流的首帧与 trajectory 接口是同一份行文本（与 pi 会话文件同形状），解析与渲染同一条路径。
- 轨迹页只读，重读与删除是它自己的动作。
- 「续接」进入对话页。有运行时时续接接口幂等返回，不重装，所以文案恒为「续接」，不按运行时有无分叉。
- 别的进程正开着这条会话（`runtimes` 里有 `process` 事实且没有 `local`）：按钮文案是「分叉续接」，提示「原会话正在别处运行，将复制它的历史开一条新会话」。
- 文件被外部删除：显示原因，「续接」禁用。文件超过 64MB：显示原因，仍可续接，因为对话页走的是流。

### 1.2 对话页

页面主体是运行时。进入一条已有会话的对话页分两步：先 `POST /api/sessions/:id/runtime` 装配，再连 `GET /api/sessions/:id/events`。装配期间页面显示装配中。

- **页面只跟事件流打交道。** 首帧是订阅时刻的完整快照（transcript、state、所有待处理的扩展确认），之后是增量。这条是接口契约，装配期间产生的事件不丢，因为订阅时整份重放。
- 输入框属于对话页，轨迹页没有。
- 空对话页发首条消息：`POST /api/sessions` 建会话并装配，页面原地填 id，与现状一致。
- **运行时没了就重装。** 空闲 30 分钟回收、服务重启，都会让会话流断开。页面收到 `session_not_local` 时不退页、不报错，自己调续接接口重装再重连，输入框这段时间显示「装配中」。用户打的字不丢。
- 装配失败（原因码见第 5 节）才退回轨迹页，并把原因显示在那里。
- 「释放运行时」留在对话页：释放后页面回到这条会话的轨迹页，文件不动。侧栏右键的「释放运行时」保留。
- 直接打开一条会话的对话页（刷新、手输地址）：与点「续接」同一条路径，幂等。
- 分叉出来的会话就是一条普通会话，有自己的 `sessionId`，页面落位到它。页头显示「分叉自 <原会话标题>」，点标题回原会话的轨迹页。

## 2 事件流补集合层

现状有两处同步：侧栏 15 秒轮询 `GET /api/sessions?since=`，对话页对当前会话开一条 `events` SSE。运行中会话的进展（状态、模型、标题、最新消息时间）要等下一次轮询才进侧栏，而页面本身又是另一条连接。

改为两层，各自职责单一：

| 流 | 地址 | 内容 | 订阅时机 |
| --- | --- | --- | --- |
| 集合流 | `GET /api/sessions/events?home=` | 会话集合的进展：`snapshot`、`upserted`、`removed`、`meta` | 模块挂载即连，一条 |
| 会话流 | `GET /api/sessions/:id/events` | 这条会话的正文：`transcript`、`state`、`delta`、交互请求 | 对话页指向它时连 |

集合流每帧形状：

```ts
{ type: 'upserted', revision: number, sessions: SessionEntity[] }
{ type: 'removed', revision: number, ids: string[] }
{ type: 'meta', revision: number, heartbeatDetected: boolean }
{ type: 'snapshot', revision: number, reason: 'connected' | 'reset', heartbeatDetected: boolean, truncated: boolean, sessions: SessionEntity[] }
```

- **连接成功必推 `snapshot`。** 注册表只存当前值，没有历史，断线期间的帧补不回来，所以重连不做增量补发。客户端收到 `snapshot` 整份替换，之后按 `upserted`、`removed` 合并。同一 tick 既有删除又有更新时先发 `removed`。
- **发送顺序是固定的**：先把订阅者登记进表，再取当前 revision 与实体列表发 `snapshot`，最后把登记期间积压的帧刷出。顺序反了会漏掉 snapshot 与第一帧之间的变化。
- 多个标签页各开一条连接，服务端不共享状态，每条独立推。
- **registry 可订阅，但通知带的是脏集合，不是 id 列表。** `bump()` 有 9 个调用点，其中 `syncProcessRuntimes` 涉及任意多条实体，`noteHeartbeatSync` 不属于任何实体。所以 registry 内部维护一个脏 id 集合，`bump(id?)` 时登记，同步写者返回后统一通知一次，监听器收到 `{ upserted, removed, meta, revision }`。flush 时按实体是否还在表里分流到 upserted 或 removed，删除与更新用同一个集合，调用方不用传种类。
- **订阅者集合归 `sessions` 域的路由闭包**，与 `GET /api/sessions` 同一个文件。变化来源有三处（扫描器、运行时、心跳合流），但它们都已经收敛到 registry 的写入口，runtime 域照旧只往 registry 写，不知道有流。组合根不新增接线，`sessions` 不 import `runtime` 这条约束不变。
- 订阅支持 `home=` 与 `root=`，与 `GET /api/sessions` 同一套作用域。推 `upserted` 时按订阅作用域过滤，`removed` 不过滤，客户端按 id 删。
- 15 秒轮询降级为兜底：流断开时才轮询，连上就停。`GET /api/sessions` 保留，改为只读 registry，不再触发扫描。
- 心跳合流每 12 秒读一次文件再 `syncProcessRuntimes`，`updatedAt` 变化不算语义变化。这条规则不变，所以集合流不会被心跳刷屏。

**磁盘上别的进程写会话文件**（pi CLI 正在跑一条会话，文件在增长）：注册表要等到下一次扫描才知道。这是集合流唯一的盲区。处理方式是扫描器自己有节拍：

- **每 15 秒重扫一次**，与现状前端轮询周期一致，启动时立即跑一次。对已登记的 home 与外部根各扫一遍，同一时刻只跑一个扫描。
- 代价可控。扫描有 mtime 加 size 的指纹缓存，没变的文件不读，一次全量约等于两千次系统调用。变了的文件只重读 4KB 头，明细在后台补。
- **明细补齐要主动写进注册表。** 现状后台补完只写缓存，等下一次请求触发扫描才进 registry。没有轮询请求后，补齐完成时要直接 `upsertDisk`，前端的 `pendingDetails` 退避重拉随之删除。
- 本进程正在跑的会话，文件在增长，扫描只刷它的 size 与 mtime，不碰标题、消息数与运行态字段，不 `bump`。

## 3 runtime 域接管装配

现状 `POST /api/sessions` 挂在 `sessions` 域，由组合根把 `createChat` 与 `startSessionTask` 注入进去。它有三个分支：新建对话、续聊、一次性任务。后两个要装配运行时，本来就该归 `runtime`。

| 现状 | 改为 | 归属 |
| --- | --- | --- |
| `POST /api/sessions` 新建对话 | 同地址，只接受 `home` + `cwd` + `model` + `thinkingLevel` | `runtime` 域 |
| `POST /api/sessions` 带 `sessionId` 续聊 | `POST /api/sessions/:id/runtime` | `runtime` 域 |
| `POST /api/sessions` 带 `kind: 'task'` | `POST /api/session-tasks` | `runtime` 域 |
| `POST /api/sessions/:id/turn`、`/evict`、`/events` | 不变 | `runtime` 域 |
| `GET /api/sessions`、`/api/sessions/:id`、`/trajectory`、`DELETE` | 不变 | `sessions` 域 |

- `sessions` 域不再有写入口，也没有运行时装配。注入点 `setSessionRuntime({ createChat, startSessionTask, chatTranscript })` 收窄为 `setTranscriptSource({ localTranscriptOf })`，只读，轨迹接口用它取本地运行时的权威文本。`SPEC.md` 模块结构一节同步改。
- 守卫只留一份。续接校验（`canContinue`、`filePath` 非空、`transition('loading')`）整段搬到新路由，`createChat` 内部那份重复守卫删掉。现有的 `assertFreeToAttach` 在别的进程开着时抛 409，改成在这个节点走分叉。

### 3.1 续接接口

`POST /api/sessions/:id/runtime`，body 可带 `model`、`thinkingLevel`、`cwd`，返回 `project(entity)`。服务端按会话此刻的占用情况决定是续写还是分叉，调用方不用选：

| 会话此刻 | 动作 | 返回的实体 |
| --- | --- | --- |
| 没有别的进程开着 | `SessionManager.open` 续写同一文件 | 原会话 |
| 别的进程开着（含本机终端） | `SessionManager.forkFrom(原文件, cwd, 原目录)` 复制历史成新会话，再装配新会话 | 新会话，头里带 `parentSession` |

- **幂等**：这条会话在本进程已有运行时，直接查表返回，不进 `createChat`，不白装配一次再释放。
- **并发是单飞，不是 409。** 两个请求同时续接，后到的拿到同一个运行时。现状就是这样，用户双击发送不会报错。
- **`cwd` 覆盖**：会话头记录的目录已被删或挪走时，装配会因为 `cwd_not_found` 失败。续接接口先检查原 cwd，不存在返回 409 `cwd_missing` 并带上原路径，前端让用户选一个目录后带 `cwd` 重试。SDK 的 `SessionManager.open` 第三个参数就是干这个的，不改 SDK。
- **没有别的进程时续写同一个文件。** 新条目追加到原 JSONL，与 pi TUI 的恢复行为一致。续接后跑歪了，原文件已经多了新条目。
- **别的进程开着时分叉，不续写。** pi 的 SDK 没有文件锁，两个进程各自持有一份内存里的条目列表往同一个文件尾追加，文件里会出现两段互不认识的上下文，谁先做压缩谁把对方写的那段覆盖掉。`forkFrom` 把源文件除头以外的条目原样写进新文件，新头的 `parentSession` 指向源文件，原文件一个字节不动。新文件落在源文件同目录，`forkFrom` 的第三个参数就是干这个的。代价是复制一份历史，文件体积翻倍。
- 分叉出来的新会话 `cwd` 与原会话相同。原 cwd 已不存在时同上面的 `cwd_missing` 处理。

不能续接的原因码：

| 码 | 条件 | 对话页的反应 |
| --- | --- | --- |
| `session_not_continuable` | 派生实体，或原 cwd 不存在且没传 `cwd` | 退回轨迹页，显示原因 |
| `session_not_persisted` | 实体没有文件 | 退回轨迹页，显示原因 |
| `session_not_found` | 文件已被外部删除 | 退回轨迹页，「续接」禁用 |

`failed` 实体两种情况都允许续接：装配阶段失败的没有运行时，重装；回合阶段失败的运行时还在，幂等返回。SDK 没装返回 503，实体落到 `failed`，这个状态不是永久的，重试允许。

## 4 前端结构

```
PiProvider      home
  PiNav         page: trajectory | chat | config
    SessionsLayer   会话清单（集合流 + 兜底轮询），本进程装配了哪些会话从实体的 runtimes 派生
      PiSidebar
      PiWorkspace
        TrajectoryPage   只读，无输入框
        ChatPage         当前这条会话的流式状态 + 输入框 + 会话流
        ConfigPage
```

| 动作 | 结果 |
| --- | --- |
| 点侧栏会话行 | 打开轨迹页。看历史是最高频的事，不该为看一眼就装配运行时 |
| 轨迹页点「续接」、侧栏行点「续接」 | 打开对话页，装配运行时，再连会话流 |
| 点「新对话」 | 空对话页 |
| 对话页释放运行时 | 回到这条会话的轨迹页 |
| 侧栏行有本进程运行时 | 行首绿点，只表示活着，不改变点击行为 |

`ChatProvider` 的职责收窄为「当前对话页这一条会话」：流式状态（partial、thinking、runningTools、uiRequests）、新建与续接动作、模型草稿。`chats` 表、10 秒 `refreshChats` 轮询删除。

- 侧栏的「已装配」标记与右键「释放运行时」改从 `SessionsLayer` 取。标记由 `listing.sessions` 里 `runtimes` 含 `origin: 'local'` 派生，释放走 `SessionsProvider` 新增的 `onEvict` 选项，由组合根注入 `api.closeChat`，与现有的 `onDeleted` 同形。
- 状态栏的当前会话摘要从实体取，不再依赖 `ChatProvider.active`。
- `session-thread.tsx` 现在同时承载只读加载与流式渲染，拆成 `TrajectoryPage` 与 `ChatPage`。只读加载（`fetchSessionText` + `parsePiJsonl`）只在 `TrajectoryPage`，流式解析只在 `ChatPage`。两边都要的滚动跟随抽成 `useThreadScroll`，不各抄一份。
- 侧栏对非当前会话本来就没有「正在吐字」的文本，只有绿点与模型名。这次不增加这项，见第 8 节。

## 5 状态机与接口

状态机不变。续接走 `discovered/evicted/failed → loading → ready`，与现状一致。续接入口从 `POST /api/sessions` 换成 `POST /api/sessions/:id/runtime`，`transition` 的调用点跟着挪。

**会话流首帧是接口契约**：订阅时刻的完整快照，含 transcript、state、所有待处理的扩展确认。装配期间产生的事件靠它兜住，`HTTP.md` 写明并配测试。

**进展字段进实体**。`RuntimeFact` 加 `activity`，由运行时从 SDK 事件写入，供侧栏与状态栏显示进展：

| 字段 | 来源事件 | 含义 |
| --- | --- | --- |
| `tool` | `tool_execution_start` 设，`tool_execution_end` 清 | 正在执行的工具名 |
| `retry` | `auto_retry_start` 设，`auto_retry_end` 清 | 重试中，第几次 |
| `compacting` | `compaction_start` 设，`compaction_end` 清 | 压缩中 |

partial 文本、思考文本、逐条工具参数只属于会话流，不进实体。token 用量与上下文占用不在任何 SDK 事件里，要主动调 `getSessionStats()` 与 `getContextUsage()`，这次不做。

顺带修两处现有缺陷：`handleEvent` 收到 `session_info_changed` 与 `thinking_level_changed` 时没调 `syncEntity`，改名与切思考级别要等下一个 `agent_start` 才进注册表。各补一行，独立提交。

## 6 落地顺序

每步一个提交。1 到 6 是服务端，7 是文档，8 到 10 是前端。

| 步 | 改什么 | 验证 |
| --- | --- | --- |
| 1 | registry：脏集合 + `onChange`，9 处 `bump` 登记，删重复的一处，`syncProcessRuntimes` 逐实体标脏 | 同一 tick 两次 `transition` 同一 id 只通知一次；`removeEntity` 后收到 `removed` |
| 2 | `handleEvent` 补两处 `syncEntity`；`RuntimeFact.activity` 接入 4 个事件 | mock `session.subscribe`，验证实体 `activity.tool` |
| 3 | 扫描明细补齐后直接 `upsertDisk` | 补齐后实体 `messageCount` 更新且 revision 递增 |
| 4 | 15 秒定时重扫（单飞）；`GET /api/sessions` 只读 registry | 无变化时两次 revision 相等；`touch` 一个文件 15 秒内递增 |
| 5 | `GET /api/sessions/events`：先登记再发 `snapshot`，按作用域过滤 | `curl -N` 看首帧；改文件、删会话各看一帧 |
| 6 | `POST /api/sessions/:id/runtime`（含分叉）、`POST /api/session-tasks`，`POST /api/sessions` 只新建，注入点收窄 | 已装配会话幂等返回；派生实体 409；别的进程开着时返回新会话且原文件 mtime 不变；`trajectory` 仍有 `source: 'runtime'` |
| 7 | 同步 `HTTP.md`、`SPEC.md`、`OVERVIEW.md` 第 3、4 节 | 人工审阅 |
| 8 | 前端集合流客户端：流优先、轮询兜底、整份替换；`onEvict` | 三帧合并用例 |
| 9 | `PiPage` 三种；侧栏与状态栏改从实体取；Workspace 按页面渲染 | `module.test.tsx` 改两条页面路由用例 |
| 10 | 拆 `TrajectoryPage` 与 `ChatPage`，`useThreadScroll`，`ChatProvider` 收窄 | `npm test`、`typecheck`、`build`、`build:shell-web` |

第 6 步改变了 `POST /api/sessions` 的形态，前端 `createChat({ sessionId })` 要同批改成调 `/runtime`。第 6 与第 9 步一起部署，或者第 6 步暂时保留 `sessionId` 参数，第 9 步切完后删。

## 7 取舍

- **拆成两种页面，而不是一个页面两种模式。** 看轨迹是 0 步，开始聊是「点行、点续接」2 步，比现状多 1 步，换来两种页面各自只有一个数据来源、一套动作。合成一个就得靠「有没有运行时」切换，这正是现状的问题。
- **点行恒定进轨迹页。** 装配要加载 SDK、读配置、起扩展、连 MCP，几秒且有上限（默认 8 个），空闲 30 分钟回收。为看一眼历史付这个代价不对。点击结果也不该随服务端状态变。
- **集合流用 SSE 而不是 WebSocket。** 单向推送，动作走普通 POST，与现有会话流一致，反代已配 `flush_interval -1`。
- **集合流推受影响的实体，不推整份列表。** 1129 条会话的整份 JSON 超过 1MB，每个状态迁移都推一遍不可接受。现状轮询无变更时只传几十字节，所以这次改的收益不是带宽，是运行中会话的进展实时到侧栏。`OVERVIEW.md` 把条目级增量留给 v2，有了流之后增量的合并语义只在前端一处出现，可以做了。
- **重连不做增量补发。** 注册表只存当前值，补发需要留历史。连接必推快照，一帧 1MB，只在建连那一刻发生一次。
- **扫描改定时，不改心跳。** 心跳每 12 秒合流一次已经够快，且 `updatedAt` 不触发 `bump`。扫描现在是请求触发，集合流上线后没有轮询请求了，必须自己有节拍。
- **进展只推「这条会话现在是什么样」，不推「这一刻在吐什么」。** 前者跨页面成立，进实体。后者只对正在看这条会话的人有意义，留在会话流。

## 8 本期不做

- **把消息投递给终端里那个进程。** 做法是心跳扩展开本机 socket，扩展调 `pi.sendUserMessage`。它能做到「进的是 TUI 自己的会话」，但 TUI 里的确认框与工具审批仍然只在终端上出现，用户得来回切换。fork 没有这个问题，新会话的确认框走 pi-web 已有的扩展 UI 桥接，所以选 fork。
- **从历史中间某条消息分叉**：SDK 的 `createBranchedSession(leafId)` 能做，等有需求再加。现在的分叉总是带上全部历史。
- **侧栏显示非当前会话的输出预览**：要给 `RuntimeFact` 加 `preview` 并节流，等集合流上线后看侧栏够不够用。
- **token 用量与上下文占用进实体**：来源是 `getSessionStats()` 与 `getContextUsage()`，不是事件。
- **会话流首帧的体积保护**：只读路径对超过 64MB 的会话返回 413，流路径的首帧没有上限。现状就有，大会话在对话页会卡，单列一个修复。
