---
parent: ../..
references:
  - ../../../apps/review-web/SPEC.md
  - ../../../apps/pi-web/SPEC.md
  - ../../../apps/pi-web/HTTP.md
---

# 轨迹查看：尾端优先的流式分页

已实施。实测与实施中的偏差见文末。

## 现状

pi-web 的轨迹页点开一条会话，数据走三段：

1. 前端 `GET /api/sessions/:id/trajectory`，服务端 `createReadStream` + readline 逐行 `JSON.parse` 再 `JSON.stringify`，整份文本传完才给。30MB 文件 291ms。
2. 浏览器拿到整份文本后 `parsePiJsonl(text)`：split 行、每行 `JSON.parse`、`activeBranch(rows)` 从最后一行沿 `parentId` 回溯到根定当前分支、`buildRows(branch)` 把 user/assistant/toolCall/toolResult 配成 turns。
3. `TrajectoryViewer` 渲染。默认视图是 `ReadingView`，**全量渲染无虚拟化**；`TrajectoryTable` 超 100 条才开虚拟化。

三段串行，首屏要等 1+2 全做完再等 3 全渲染完。本机语料 p50 0.3MB 感觉不到，最大 30MB 文件从点击到能看约 1 秒。

服务端那一层 `canonicalize.ts` 的 `transform` 对 pi v3 原始行只做重新序列化不改结构，唯一作用是改写 session 头丢几个字段。`parsePiJsonl` 能直接吃原始行。

## 目标

点开任意大小的会话，首屏时间与文件大小无关。纳入 `cargo gate`。

## 设计

### 一、Rust 只产索引，不产行

`review-web` 新增 `trajectory` 模块，输入一个会话文件的 mmap，输出：

- `branch`：当前分支上的行号集合（`activeBranch` 的 Rust 版，复用 `core/src/branch.rs` 的 `mainline`）
- `turns`：每个 turn 在分支内的起止行号、首行字节偏移、时间戳、角色
- `len`：扫描时的文件长度快照

30MB 文件约 3ms。**不解析 toolCall/toolResult 配对，不建 JS 对象，不碰 viewer 的 row schema。**

为什么不把配 turns 也放进 Rust：Rust 建 JS 对象、Node `JSON.stringify`、浏览器 `JSON.parse` 三次序列化，再加两三倍峰值内存，Rust 省下的 160ms 会赔回去。行字节由 Node 原样 pipe 文件，浏览器增量 parse，零重序列化。

### 二、尾端优先，按字节预算切片

轨迹页打开时**贴底看最新消息**（`useThreadScroll` 的既有行为）。从头流式对首屏无用。

服务端拿索引后，从**最后一个 turn 向前**按字节预算切片（预算 512KB），每片对齐 turn 边界。单行超过预算的 turn 独立成片。响应是 `Transfer-Encoding: chunked` 的文本流，每片一个 chunk，片前带一行 JSON 头 `{firstTurn, turnCount, bytes, revision}` 与 `\n` 分隔，之后是这片包含的原始行字节。

前端收到第一片就能 parse 出尾部的 turns 渲染，后续片到一块追加一块。全部到完后 `revision` 定格。

按字节预算而不是按 turn 数：toolResult 占 79% 字节，单行 4.5MB，按 turn 数分页一页大小完全不可控。

### 三、前端增量 parse

`parsePiJsonl` 现在要整段文本。给它加一个增量入口：

- `createIncrementalParser(header, branchInfo)` 建一个解析器，持有 `activeBranch` 需要的 `id → parentId` 映射（从 Rust 索引来，不在前端扫）
- `push(sliceText)` 收一片原始行，只 parse 这一片的行，按分支过滤，喂给 `buildRows` 的增量版本，返回新增的 turns
- `done()` 收尾，产出最终 `stats` 与 `diagnostics`

`buildRows` 的增量版要处理跨片的 toolCall/toolResult 配对：toolResult 的 `toolCallId` 指向上一片已建好的 tool cell 时直接回填，不再新建。这是现有的 `tools.set(call.id, tool)` 跨 turn 语义的自然延伸。

### 四、渲染增量

`ReadingView` 全量渲染是第二道墙。索引到 2000 个 turn 时一次塞进去照样卡。

`TrajectoryViewer` 已经接受 `turns` 数组，给多少渲染多少。前端只把**已到达的片**里的 turns 传进去，不再等全量。`ReadingView` 加窗口化：只渲染视口上下各 N 屏的 turn，用 `IntersectionObserver` 占位。改在 viewer 包里，发 `v0.1.1`。

### 五、流模式同样受益

本进程开着运行时时的「流模式」（`/api/sessions/:id/events` 的 `transcript` 首帧 + `transcript_append` 追加），现在也是整段文本每 500ms 全量重 parse。有了增量 parser，`transcript_append` 帧直接 `push(appendText)`，不再重 parse。这条路径不在本次范围，但增量 parser 要留这个口。

## 谁做什么

| 层 | 改动 | 归属 |
| --- | --- | --- |
| `review-web/core/src/trajectory/` | 新增。`index(mmap) → {branch, turns, len}` | review-web |
| `review-web/catalog-napi/` | 加 `indexTrajectory(path) -> Index` | review-web |
| `cargo gate` | 加 `trajectory_index_30mb`、`trajectory_index_fork`、`trajectory_slice_tail` | review-web |
| pi-web `server/src/sessions/trajectory.ts` | 新增。调 `indexTrajectory`，从尾切片，`Body::from_stream` 风格的 chunked 文本流 | pi-web |
| pi-web `server/src/sessions/routes.ts` | `/trajectory` 加 `?tail=1` 走新路径，默认路径不变 | pi-web |
| pi-web `server/src/sessions/canonicalize.ts` | 删。新路径原样 pipe | pi-web |
| viewer `src/lib/parser.js` | 加 `createIncrementalParser` | viewer 包 |
| viewer `src/components/ReadingView.jsx` | 窗口化 | viewer 包 |
| pi-web `web/src/views/thread/` | `fetchSessionText` 改读流，增量喂 viewer | pi-web |

## 门禁

| 用例 | 测什么 | 覆盖文件 | 合成规模 |
| --- | --- | --- | --- |
| `trajectory_index_30mb` | 30MB，toolResult 占 80%，索引耗时与 VmHWM | `trajectory/index.rs` `branch.rs` `lines.rs` | 30MB 311 行 |
| `trajectory_index_fork` | 含 fork，验证分支外的行不进索引 | `trajectory/index.rs` `branch.rs` | 1MB 含 3 处 fork |
| `trajectory_slice_tail` | 尾端切片 512KB 预算，验证对齐 turn 边界 | `trajectory/slice.rs` | 30MB 取尾 512KB |

Rust 侧之外补两条，不然门禁只测已经最快的那层：

- pi-web `server/test/trajectory.test.ts`：用 30MB fixture 测 `/trajectory?tail=1` 首片到达时间，断言 < 50ms
- 浏览器 e2e：30MB fixture 下首个 turn 可见耗时、长任务数

## 实测（2026-11-28，本机真实语料，30MB 会话）

| 段 | 耗时 | 说明 |
| --- | --- | --- |
| 点侧栏 → 索引开始加载 | 325ms | React 路由切换 + 懒加载 `TrajectoryPage` chunk（含 438KB 的 viewer 包）。**旧实现一样有，不在本次范围** |
| 索引往返 | 4ms | 服务端 mmap + 索引 2ms，HTTP 2ms，33KB |
| 首片字节 | 1ms | 30KB（尾片按 512KB 预算对齐 turn，最后一个 turn 的尾部几行） |
| 首片 parse + React commit | 30ms | |
| **点击 → 第一张卡进 DOM** | **357ms** | 其中数据路径 **36ms** |
| 30MB 全部 38 片到达 | 1.3s | 后台，不阻塞 |
| 旧实现：整份传输 + 浏览器整份 parse | 291 + 71 = 362ms | 还要再全量渲染 186 张卡 |

数据路径 362ms → 36ms，**10 倍**。首屏瓶颈变成页面切换的 325ms，那是 viewer 包体积问题。

viewer 的 `ReadingView` 改成两级懒渲染：turn 级（最后一个 eager）和 card 级（每个 turn 最后 6 张 eager）。大会话最后一个 turn 有 81 张卡，只渲染 6 张。

## 实施中的偏差

- **索引接口与字节接口分开，不用带头的 chunked 流。** 索引只传一次，字节请求无状态可并发，服务端不需要知道翻到哪了。
- **前端也有一份 `tailSlice`。** 服务端 Rust 有 `tail_slice`，前端 TS 又写了一遍。原因：翻页由前端驱动，每翻一页调一次 NAPI 的 0.2ms 不值得。两边同口径，Rust 版给 review-web 自己用并有门禁，TS 版有单测对拍。
- **turn 内也切。** 设计里只说「单行超预算独立成片」，实际 30MB 文件最后一个 turn 是 15MB，必须按行在 turn 内切。`offset_in_turn` 记录片从 turn 的第几行开始。
- **增量 parser 的 turn 编号由索引给，不由 parse 顺序定。** 尾片先到时 `buildRows` 的 `current` 指针没意义，改成 `push(row, turnNo, lineNo)`。`index` 字段由行号推出（`lineNo*1000+sub`），保证单调。
- **孤儿 toolResult 回填。** 尾片的 toolResult 找不到 toolCall 时先建 cell，toolCall 到了 `adoptOrphan` 补字段、挪 group、删空 group。`finish()` 时按行号排 group 并重编 Step 号。
- **`useTrajectory` 的重载判定按 `root/sessionId/enabled` 的 key，不按 `load` 引用。** `TrajectoryPage` 的 size effect 原来在 `row` 从 null 变有值时误判成「文件增长」，会让加载中被打断重拉。

## 不做

- **不做乐观渲染**（先按无 fork 渲染、发现 fork 再撤回）。撤回已渲染内容要回滚滚动、搜索、已展开的 toolResult，窗口期正是 30MB 传输那几秒。服务端扫一遍就有确定答案。
- **不做 SSE**。文件是静态的，chunked HTTP 够。pi-web 已有一条 SSE（集合流），不再加。
- **不按文件大小分双轨**。两条路径必然漂移。0.3MB 文件一片就到，单路径对小文件零成本。
- **不动 `canonicalize.ts` 的默认路径**。老格式兼容是另一件事。

## 风险

- 增量 `buildRows` 与全量 `buildRows` 是两份实现，要对拍：同一文件两条路径产出的 turns 必须深相等。viewer 包的测试加这条。
- viewer 从 GitHub 装的 `v0.1.0`，改完要发版再 bump pi-web 的依赖。
- 流被中途断开时前端停在「部分已加载」，要有「继续加载」而不是「失败」。
