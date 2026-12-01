---
parent: ../../SPEC.md
references:
  - README.md
  - server/HTTP.md
  - ../../docs/design/review-web/DAY-EXTRACT.md
  - ../../docs/design/review-web/PAGE-LAYOUT.md
  - ../../docs/design/review-web/AGY-ADAPTER.md
---

# review-web

## 功能意图

按日回看 pi agent 会话记录。用户选一天，看到那天有哪些会话、每个会话的 cwd 与首末消息时间、问了什么、答了什么、用了哪些 skills、平均上下文多长、延迟多少、花了多少 token。只读：会话文件是事实，本应用不写它，索引只在进程内存里，不落盘。

独立项目，Rust 实现，严格性能优先。核心判断是会话文件里约 79% 的字节是 toolResult，对这几项需求一样都用不上，所以只解码需要的行，提取耗时不随文件大小增长。设计与实测见 [DAY-EXTRACT.md](../../docs/design/review-web/DAY-EXTRACT.md)。

## 关键功能与验收

### 按日检索

#### 验收

- `GET /api/days?tz=` 返回有会话活动的日期与当天会话数。每个文件只 mmap 后读头 256KB 与尾 64KB，不读正文，与文件大小无关。全库 653 个 pi 文件在本机 43 毫秒。
- `GET /api/sessions?day=&tz=` 返回该日有活动的会话摘要。命中条件是 `created < day_end && modified >= day_start`，半开区间。`created` 是会话头 `timestamp`，`modified` 是尾窗口内最后一条带时间戳的消息行（user、assistant、system、toolResult 都算，漏掉 toolResult 会把末尾正在跑工具的会话判成那天没活动）。跨日的会话在每一天都出现。摘要带 `firstPrompt`：首条 prompt 的空白压成单个空格后按字符截到 200 个字符，让列表一眼能认出是哪个会话。这是「列表不返回正文」的唯一例外。摘要另带 `contentChars`：该会话 `prompts` 与 `replies` 的字符总数，等于详情接口的正文规模，按字符而不是字节计。
- 不按文件名日期分桶。文件名时间是 UTC 创建时刻，全库 650 个 pi 文件里 587 个跨本地日。文件名日期只用于剪枝：晚于查询日的文件一定不命中。
- 时区由请求的 IANA 名给定，服务端不猜。默认 `Asia/Shanghai`。夏令时切换日也正确。
- 只认首行是 `{"type":"session"` 的 pi 格式文件。同目录下的 Claude Code 风格文件不在范围。跳过 `subagents/` 子目录。
- 首行带 `parentSession` 的 fork 会话原样输出并带上该字段，不去重。

### 轨迹索引

#### 验收

- `index(bytes)` 对 pi 会话文件的 mmap 产出 `lines[]`（每行的字节范围、种类、是否在当前分支、所属 turn、时间戳）与 `turns[]`（每个 turn 的起止行与字节、user 行 id）。只认首行 `{"type":"session"}` 的 pi 格式。
- turn 边界与 viewer 的 `buildRows` 一致：`message.role === "user"` 开新 turn，其它行挂到当前 turn。不在分支上的行不开 turn。
- `tail_slice(index, before, budget)` 从尾向前切，返回 `[start, end)` 与它覆盖的 turn 范围。优先在 turn 边界停；单个 turn 超预算时在 turn 内按行切，`offset_in_turn` 记从 turn 的第几行开始；单行超预算也整行带上，不劈行。到头时 `start` 归 0 把 session 头带上。
- 30MB 真实文件（3 个 turn）索引 2ms，切片首片 30KB。合成 30MB（100 个 turn）索引 2ms + mmap 缺页 27ms。
- 只产索引不产行：行字节由 pi-web 的 Node 原样 pipe 文件，浏览器增量 parse。Rust 建对象再经 NAPI、stringify、parse 三次序列化会把省下的时间赔回去。

### 提取

#### 验收

- 首末消息时间取主线上所有 `type: "message"` 条目的条目级 `timestamp` 的最小值与最大值，不区分 role，与 pi 自己的 `buildSessionInfo` 对齐。
- `prompts` 是 user 行的 text 块，一条消息一项，原文不截断。`replies` 是 assistant 行的 text 块，thinking 与 toolCall 不计入。
- `GET /api/sessions/{id}?only=user` 丢掉回复正文，只留提问，`replyCount` 仍给出提取到的回复条数，调用方据此知道被丢掉多少。`only=all` 或不传返回全部，其它值返回 400。最长的真实会话全文 331KB，`only=user` 后 30KB。
- `skillsListed` 是重放 system 行的 `sections.skills` 并经 compaction 快照覆盖后的最终清单。`skillsRead` 是 assistant 行里 `read` 工具调用且 `path` 以 `SKILL.md` 结尾的去重列表。`bash` 里的 `cat SKILL.md` 不计入。
- `llm.avgContextTokens` 是每次请求 `input + cacheRead + cacheWrite` 的算术平均，只在 `usage.totalTokens > 0` 的请求上算。`llm.avgDurationMs` 是 `durationMs` 在全部请求上的平均。`llm.totalTokens` 是 assistant 行 `usage.totalTokens` 之和。结果带 `requests`、`sampled`、`unsampled` 三个计数。
- 分支选择与 pi 的 `_buildIndex` 一致：叶子是最后一个非 label 的带 id 条目，沿 `parentId` 回溯到根，带 visited 防环，没有 id 的行按原顺序保留。不在主线上的行丢弃。
- 坏行跳过，不抛错。文件末尾的半行（pi 正在写）丢弃。

### 页面

#### 验收

- 三栏：日期 240px、会话表、正文。没选中会话时正文栏不占位，列表用满宽度。布局用 CSS grid，不引入拖拽或折叠依赖。
- 日期是主导航键，有且只有一天选中。左栏是平铺日期列表，每行 `MM-DD`、当天会话数、一条按会话数占峰值比例的密度条。没有「全部」「今天」与多选。
- 会话表按 cwd 分组，组与组内都按末次活动降序，组内按 `parentSession` 构建分叉链树（父不在当天则提升为根，支持展开/收起子会话），表头在滚动时吸顶。列为时间、会话、问答、请求、上下文、token、成本；`fork` 会话在会话列带标记。内容区变窄时按容器查询先收成本、再收上下文与 token、最后收请求数。
- 表头一行是当日汇总：请求数、平均上下文、平均延迟、总 token、总成本，平均值按 `requests` 或 `sampled` 加权。只有 `usage.totalTokens > 0` 的请求计入 token 与成本累计；会话或当天一个这样的请求都没有时，这两项显示 `-`，因为「价格为未知」与「花了 0 元」不是一回事。
- 会话表与详情都显示 `contentChars`（正文规模），详情另显示 `replyCount`。两者是判断「值不值得点开」的体量信号，排在上下文与 token 之前。
- 正文栏支持「问答摘要」与「完整轨迹」双视图切换：摘要视图显示首末时间、请求、平均上下文、平均延迟、正文规模、token、成本、pi 版本、id、cwd、fork 来源、无 usage 次数、skills 清单与实际读取及逐轮 prompt/回复；完整轨迹视图懒加载 `TrajectoryViewer`（含 Reading / Ledger / Trace / Diagnostic 多维分析），走 `GET /api/sessions/{id}/trajectory/index` 与 `/trajectory/range` 尾端优先增量切片加载。
- `day` 与 `session` 写进 URL search params，刷新后保持。已读会话的详情留在内存缓存里，切回不重复请求。三栏各自报错，不共用一个全局错误。
- 接入工作区外壳：导出 `@ursi/review-web/module` 与 `@ursi/review-web/module.css`。`createReviewModule({ apiBaseUrl })` 由组合根注入接口前缀（外壳里是 `/api/review`，转发到同一个服务）。日期留在模块内部状态，选中的会话发到外壳的全局选中（`review.session`），换日期时先清选中。侧栏用 `SidebarFrame`，工作区是列表与正文两栏，样式全部挂在 `.review-module` 下，html/body 复位只在独立入口的 `standalone.css` 里。
- 视觉沿用 SUMM-Todo 看板：纯灰度、直角、无阴影无渐变，衬线做标题与表头，等宽做数据，白底，无暗色模式。设计取舍见 [PAGE-LAYOUT.md](../../docs/design/review-web/PAGE-LAYOUT.md)。

### 性能

#### 验收

- toolResult 行不解码。`{"type":"message"` 开头且 `"message":{"role":"toolResult"` 的行只做一次 `memmem` 取 `timestamp`。
- assistant、user、system、compaction 行用 serde 的 typed 反序列化，文本字段用 `Cow<str>` 借用 mmap，有转义时才分配。
- 扫描与文件大小无关：全库 653 个文件各读头 256KB 与尾 64KB 共 43 毫秒，合成 1000 个文件 17 毫秒。
- 一天的完整提取（40 个文件 40MB）56 毫秒，page cache 热。
- `cargo test --release` 里的基准分两种梯度断言：toolResult 单行从 10KB 到 1MB 时解析成本涨不到 4 倍；行数涨 10 倍时提取耗时涨不到 15 倍。
- `REVIEW_CORPUS` 指向真实语料时，`cargo test --test corpus` 断言 typed 提取与全量 `serde_json::Value` 解析在全部文件上逐字段一致。652 个文件 0 个不一致。
- 性能门禁 `cargo gate`（release，2 秒）守 17 个用例的耗时与峰值内存，阈值是 2026-11-28 基线乘 1.5。用例按功能组织，每个用例声明它覆盖的源文件：`GATE_SINCE=<ref>` 自动按 `git diff` 的变更文件选用例并打印「改了 X → 跑 Y」，`GATE_ONLY` 手动前缀匹配，`cargo gate -- --list` 列出全部。每个用例在独立子进程里跑以隔离峰值内存。超大文件用合成生成的 1GB 与 64MB 单行，不依赖真实语料。
- 门禁只在 release 下断言，`cargo test` 默认跳过门禁与基准，0.25 秒跑完。
- 任何功能变更不能让门禁用例的耗时或峰值内存超过阈值。门禁守的是基线不是理想值，已知改进靶子记在 README。

### 服务

#### 验收

- axum 0.8 + tokio，与仓库里 todo-web、tmux-web 一致。监听 `0.0.0.0`，端口由 `PORT` 指定，默认 8097。
- 多 Agent 聚合：除 `REVIEW_SESSIONS`（默认 `~/.pi/agent/sessions`）外，通过 `REVIEW_AGY_HOME` / `AGY_HOME`（默认 `~/.gemini/antigravity-cli`，设为 `none` 禁用）只读聚合 `agy` 会话（`conversation_summaries.db` + `transcript.jsonl`），统一输出通用会话中间模型（`CanonicalExtract` / `LlmTelemetry`），见 [AGY-ADAPTER.md](../../docs/design/review-web/AGY-ADAPTER.md)。
- 索引是 `HashMap<路径, 条目>`，进程内存，不落盘。条目存 `review_catalog::scan_root` 的结果：指纹、首尾时间、首条消息、cwd、项目键。指纹是 `(size, mtime_ns, ctime_ns, tail_hash)`，四项全等才视为未变。每次查询前调 `scan_root` 刷新一次，2 秒内复用。
- 目录遍历、格式判断、首尾读只有 `catalog/` crate 这一份实现。pi-web 的侧栏列表经 `catalog-napi/` 编译出的 Node 原生模块调同一个 `scan_root`，两边口径一致。
- 提取在 `spawn_blocking` 里跑。
- 列表接口只返回摘要，正文按会话懒加载。接口形状与调用约定见 [HTTP.md](server/HTTP.md)。
- `core/` 零 IO 依赖，测试直接喂字节。`catalog/` 在 `core/` 之上，是唯一打开会话文件做首尾读的地方。
