---
parent: ../..
references:
  - ../../../apps/review-web/SPEC.md
  - ../../../apps/review-web/README.md
---

# review-web：按日提取 pi 会话记录

从一个 pi 会话目录里按时间范围（通常是某一天）取出五样东西：会话的 cwd 与首末消息时间、用户 prompt 原文、assistant 的回复正文、用到的 skills、以及平均上下文长度、延迟与总 token。独立项目，Rust 实现，严格性能优先，每个功能都要有随会话长度增长的耗时记录。

结论：

- **Rust，mmap 加 memchr，零持久化。** 服务只依赖 axum 与 serde，索引是进程内存里的一张 `HashMap<路径, 指纹>`，不建数据库、不写索引文件。会话文件是事实，索引只是它的影子，影子落盘就会有人往里加字段。
- **按日检索不解析文件。** 首末消息时间只读文件首行与尾部各 4KB 就能得到，不需要碰中间占 79% 字节的 toolResult。一天的会话集合是「首条消息早于当日结束、末条消息不早于当日开始」的区间重叠，半开区间，时区由请求带 IANA 名。
- **只解码需要的行。** 在 mmap 上用 memchr 找换行，只记偏移。行以 `{"type":"message"` 开头且 `"message":{"role":"toolResult"` 的行一个字节都不解码。assistant 行用 serde 的零拷贝部分反序列化，只为 usage、durationMs、text 块与 read 调用的 path 建结构。
- **不做增量解析。** 单日全量提取在 page cache 热态下 20 到 65 毫秒，冷态 100 到 200 毫秒。续读要持久化分支集合、skills 重放状态与累计值，还要处理末行写一半，换不来可感知的收益。指纹变化的文件整文件重算。
- **先串行，并行留给实测。** 提取函数是纯函数（输入 `&[u8]`，输出结构体），一天 40 到 70 个文件串行 20 到 65 毫秒。实测超过 200 毫秒再换 `rayon` 的 `par_iter`，接口不变。

## 1 需求与数据来源

| 优先级 | 需求 | 来源 | 本次成本 |
| --- | --- | --- | --- |
| 0 | cwd、首条消息时间、末条消息时间 | 首行 `cwd`；首尾 4KB 内 message 行的条目时间 | 首尾各读一次，O(1) |
| 1 | user 的 prompt 原文 | `message.role === 'user'` 行的 text 块 | O(user 行字节)，全库 1.8MB |
| 2 | assistant 的非 tool_call 消息 | `message.role === 'assistant'` 行里 `type === 'text'` 的块 | O(assistant 行字节) |
| 3 | skills 清单与读取详情 | 清单：system 行 `sections.skills`，compaction 快照覆盖。读取：assistant 行 toolCall 的 `read` 且 `path` 以 `SKILL.md` 结尾 | O(system + assistant 行字节) |
| 4 | 平均上下文长度、平均延迟、总 token | assistant 行 `usage.{input,cacheRead,cacheWrite,output}`、`durationMs` | O(assistant 行数) |

**口径。**

- 首末消息时间取主线上所有 `type: "message"` 条目的条目级 `timestamp` 的最小值与最大值，不区分 role，与 pi 自己的 `buildSessionInfo` 对齐。
- 上下文长度是每次请求的 `input + cacheRead + cacheWrite`，`input` 已排除缓存部分，三者之和就是送进模型的 prompt 总量。compaction 后会下降，子代理穿插时会跳变，这是真实值，取算术平均。
- 延迟是 `durationMs`，从请求发起到响应结束，不是首 token。aborted 与出错请求也计入。
- 总 token 是 assistant 行 `usage.totalTokens` 之和。compaction 与 toolResult 里的 usage 合计不足 1%，不计入。
- usage 为零的请求（某代理不回 usage，全库占 80%）不参与上下文平均，但参与延迟平均。结果带 `requests`、`sampled`、`unsampled` 三个计数。
- 「读取详情」只认 `read` 工具调用，`bash` 里的 `cat SKILL.md` 不计入，没有可靠的方法区分它和普通读取。

**边界。**

- 只认首行是 `{"type":"session"` 的 pi 格式文件。同目录下 530 个 Claude Code 风格文件不在范围。
- 跳过 `subagents/` 子目录，那是子代理的附属记录。
- 首行带 `parentSession` 的 fork 会话复制了父会话全部历史，原样输出并带上该字段，不去重。是否重复由调用方按用途判断。

## 2 三级读取

### 第一级：stat

进程启动时遍历会话根目录，每个文件 `stat` 一次，只记路径与指纹，不读内容。1151 个文件 694 个目录在本机是毫秒级。

指纹是四元组 `(size, mtime_ns, ctime_ns, tail_hash)`。`tail_hash` 是文件末 4KB 的哈希，一次 4KB 预读是微秒级，它同时解决两件事：末行被 pi 写了一半时哈希不稳定，自然触发重算；`_rewriteFile` 原地截断重写后 size 与时间戳偶然相同的病态情况。ctime 是 inode 变更时间，`chmod` 会改它，这是一个可接受的假阳性。

每次查询前对索引做一次 stat 刷新。两次刷新间隔小于 2 秒的请求直接复用。不用 inotify：会话目录是两级结构，要加几百个 watch，它是推送模型而查询是拉取模型，中间多出事件队列、溢出处理与丢事件后对账的逻辑，而 stat 遍历本来就是毫秒级。

### 第二级：首尾读

只对「文件名日期不晚于查询日结束」的文件做。文件名日期是 UTC 创建时刻，它晚于查询日就一定不命中，这能砍掉未来新增的文件。但不能用「文件名日期等于查询日」做正向筛选：全库 650 个文件里 587 个跨本地日，最长跨 14 天，按创建日筛会漏掉绝大多数当天有活动的会话。

首条消息时间：从文件头开始按行读，前 4KB 内一定有 session 头与前几行，取第一条 message 行的 `timestamp`。4KB 不够就读到 64KB。

末条消息时间：从文件末尾向前读 4KB，在其中找最后一个换行之前的最后一个 message 行，取它的 `timestamp`。末尾残片（最后一个换行之后的内容）是 pi 正在写的半行，忽略。

首尾读的成本与文件大小无关。648 个文件全部首尾读在本机是 10 毫秒级。

### 第三级：精读

只对首尾时间命中当天的文件做完整提取，见第 3 节。

## 3 精读：mmap，切行，按行首分派

**读。** `memmap2` 把文件映射进地址空间，不拷贝。按 stat 的 size 映射，映射长度固定，pi 之后追加的内容这一轮看不到，下一轮指纹变化自然重算。

**切。** `memchr` 找 `\n`，记 `(u32 start, u32 end)` 偏移对。31MB 文件 0.7 毫秒。最后一个换行之后的残片丢弃。

**分派。** 每行看前缀决定类别，不设窗口魔数：

| 判定 | 处理 |
| --- | --- |
| 以 `{"type":"message"` 开头，且在前 256 字节内找到 `"message":{"role":"toolResult"` | 不解码 |
| 以 `{"type":"message"` 开头，找到 `"message":{"role":"assistant"` | 解码，typed 反序列化 |
| 以 `{"type":"message"` 开头，找到 `"message":{"role":"user"` 或 `"system"` | 解码，typed 反序列化 |
| 以 `{"type":"compaction"` 开头 | 解码，只取 `systemMessage.sections.skills` |
| 以 `{"type":"session"` 开头 | 解码，只取 `id`、`cwd`、`parentSession`、`version` |
| 以 `{"type":"label"` 开头 | 不进主线集合，但它的 id 仍参与树 |
| 其它 | 只取 `id` 与 `parentId`，不解码 |
| 以 `{"type":"message"` 开头但 256 字节内找不到 role | 回退整行 `serde_json::Value` 解析后归类 |

前 256 字节内找 role 是安全的：`type`、`id`（8 到 36 字节）、`parentId`（4 到 36 字节）、`timestamp`（24 字节）加上固定标点不到 130 字节。找不到就回退，不猜。

**typed 反序列化。** assistant 行只声明用到的字段，`text`、`path`、`name` 用 `#[serde(borrow)]` 借用 mmap 生命周期，零拷贝。`content` 数组里 `thinking` 块与 `toolCall.arguments` 的其它键被 serde 跳过。30MB 文件的 assistant 行全部反序列化是 0.12 毫秒。

**分支。** 文件是树，同一 `parentId` 可有多个子节点，还可能有多个根。主线集合的算法与 pi 的 `_buildIndex` 一致：叶子是最后一个非 label 的带 id 条目，从叶子沿 `parentId` 回溯到根，带 `visited` 防环，没有 id 的行按原顺序保留。不在主线上的行丢弃。

`id` 与 `parentId` 的位置随类型变：message 与 model_change 等在行首；`custom_message` 的 `content` 在前，`compaction` 的 `summary` 可达几十 KB。对后两类用 `memmem` 在整行找 `,"id":"` 然后取紧随的 `,"parentId":`。**不能取最后一次出现**：toolCall 块里恰好有 `"id":"c","name":...`，`,"id":"` 单独一个模式在嵌套里存在。但 `"id":"…","parentId":` 这个紧邻结构只在顶级出现（toolCall 的 id 后面跟的是 `name`），所以正向找这个复合模式的第一次出现。id 长度不固定（8 位 hex 或 36 位 UUID），按 `"` 边界取。

**文本字段用 `Cow<str>` 不用 `&str`。** `#[serde(borrow)]` 的 `&str` 遇到 `\n` 等转义序列会直接报错而不是回退到分配，真实回复里换行很常见。`Cow` 在没有转义时借用 mmap，有转义时才分配。真实语料对照里这一条影响了 594 个文件。

**不 persist 任何提取结果。** 查询时现算。理由是三条：现算一天只要几十毫秒，缓存换不来可感知的收益；pi 会对旧文件做迁移重写，持久化结果要有失效与版本管理；分支与 skills 的口径一变所有缓存都要重建。

## 4 服务与接口

axum 0.8 + tokio，与仓库里 todo-web、tmux-web 一致，监听 `0.0.0.0`，端口由 `PORT` 指定。提取在 `tokio::task::spawn_blocking` 里跑，因为 mmap 与 serde 都是同步 CPU 工作。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/days?root=&tz=` | 有会话活动的日期列表，每项带会话数。首尾读，不精读 |
| `GET /api/sessions?root=&day=YYYY-MM-DD&tz=` | 该日有活动的会话摘要：id、cwd、parentSession、首末时间、消息数、llm 统计。精读 |
| `GET /api/sessions/:id?root=&day=&tz=` | 单个会话的 prompt、回复、skills 全文 |

`root` 是会话根目录（默认 `~/.pi/agent/sessions`），`tz` 是 IANA 时区名（默认 `Asia/Shanghai`）。日区间用 `chrono-tz` 算 `[start, end)`，夏令时切换日也正确。

列表接口只返回摘要，正文按会话懒加载。一次返回一天 40 到 70 个会话的全部 assistant 文本可能上百 MB。

前端是独立的 React 页面：左边日期列表，中间会话列表，右边详情。

## 5 性能

### 5.1 选型实测

2026-11-28，Node 24 与 Rust 1.97 在同一组 648 个真实 pi 文件上，release 带 LTO，page cache 热，7 次取中位数。

| 大小 | 需解码字节 | Node 全量 | Node 按需 | Rust 全量 | Rust 按需 Value | Rust typed 仅 assistant | mmap |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0.30MB | 38% | 1.1ms | 0.2ms | 0.3ms | 0.2ms | 0.21ms | 0.0ms |
| 1.77MB | 43% | 3.6ms | 1.9ms | 2.8ms | 0.7ms | 0.90ms | 0.0ms |
| 2.94MB | 50% | 5.2ms | 2.7ms | 3.5ms | 2.2ms | 1.05ms | 0.0ms |
| 10.04MB | 2% | 15.4ms | 0.8ms | 6.9ms | 0.5ms | 0.13ms | 0.0ms |
| 14.71MB | 9% | 38.5ms | 5.4ms | 23.2ms | 4.4ms | 2.60ms | 0.0ms |
| 30.23MB | 1% | 67.0ms | 1.7ms | 31.0ms | 0.5ms | 0.12ms | 0.0ms |

三个结论：serde_json 比 V8 的 JSON.parse 快 2.4 到 2.6 倍；按需解码本身是 58 倍的杠杆，比换语言大一个数量级；mmap 让读盘层归零。

一天的端到端（40 到 70MB）：Node 串行 20 到 65 毫秒，Rust 串行 18 到 63 毫秒，Rust rayon 并行 4 到 12 毫秒。串行 Rust 与 Node 持平是因为一天的成本在读盘不在解析，并行的收益才体现 Rust 的价值。

### 5.2 各功能的成本

| 功能 | 与什么成正比 | 热态实测 |
| --- | --- | --- |
| 需求 0 | 文件数，不读正文 | 全库首尾读 10 毫秒级 |
| 需求 1 | user 行字节 | 全库 1.8MB |
| 需求 2 | assistant 行字节 | 全库 134MB |
| 需求 3 | system + assistant 行字节 | 全库 153MB |
| 需求 4 | assistant 行数 | 全库 61595 行 |
| 读盘 | 文件字节 | 一天 40 到 70MB，热 15 到 50 毫秒，冷 100 到 200 毫秒 |

### 5.3 基准方法与实测

分三层、两种梯度，每层报处理字节数与耗时。基准是 `core/tests/bench.rs`，随 `cargo test` 跑，断言线性并打印数字，改解析器必跑。正确性对照是 `core/tests/corpus.rs`：typed 提取与全量 `serde_json::Value` 解析在全部真实文件上逐字段一致。

**正确性。** 652 个真实 pi 文件，0 个不一致。对照抓出两个单元测试没覆盖的 bug：`borrow` 的 `&str` 遇到转义报错；toolResult 行的时间被跳过，与「所有 message 条目」的口径矛盾。

**真实文件分层（page cache 热，7 次取中位）。**

| 大小 | 需解码字节 | 读盘 | 切行 | 首尾读 | 完整提取 |
| --- | --- | --- | --- | --- | --- |
| 0.18MB | 60% | 0.0ms | 0.00ms | 0.00ms | 0.18ms |
| 0.70MB | 67% | 0.1ms | 0.01ms | 0.00ms | 0.56ms |
| 2.19MB | 11% | 0.1ms | 0.02ms | 0.00ms | 0.24ms |
| 3.27MB | 21% | 0.4ms | 0.03ms | 0.00ms | 0.76ms |
| 6.42MB | 3% | 1.1ms | 0.07ms | 0.00ms | 0.53ms |
| 13.54MB | 1% | 3.1ms | 0.24ms | 0.00ms | 0.63ms |
| 30.23MB | 1% | 5.0ms | 0.61ms | 0.00ms | 1.01ms |

首尾读（需求 0）全部 0.00ms，与文件大小无关。30MB 文件完整提取 1ms。

**梯度 B：100 轮固定，toolResult 单行 10KB 到 1MB（文件涨 88 倍）。**

| | 小 1.1MB | 大 100.2MB | 倍数 |
| --- | --- | --- | --- |
| 切行 | 11us | 2621us | 238x，线性，memchr 的物理极限 |
| 解析 | 279us | 788us | 2.8x，行数没变 |
| 合计 | 290us | 3409us | |

切行是 O(字节) 的底噪，基准把它单独减掉再断言解析成本。解析部分涨的 500us 来自 300 行的行首分类与 id 提取的常数，与 toolResult 大小无关。

**梯度 A：单行 1KB，2000 到 20000 轮（文件涨 10 倍）。**

| | 2000 轮 5.2MB | 20000 轮 51.9MB | 倍数 |
| --- | --- | --- | --- |
| 提取 | 11.1ms | 84.8ms | 7.6x，亚线性 |

合成文件里 assistant 占 2/3 行数，每行都要 typed 反序列化，所以绝对值比真实文件高一个数量级。真实语料 assistant 只占 41% 行数、17% 字节。这验证了成本与「需解码的行数」成正比，不与文件大小成正比。

### 5.4 性能门禁

门禁守的是基线：后续任何功能变更，各功能的耗时与峰值内存不能低于当前数字。用例按功能组织，每个用例声明它覆盖的源文件，`GATE_SINCE=<ref>` 按 `git diff` 的变更文件自动选用例并打印「改了 X → 跑 Y」。`cargo gate` 跑全部 17 个用例 2 秒。用例表、基线数字与改进靶子见 `apps/review-web/README.md` 的「性能门禁」。

四条设计决定：

- **用例绑定到源文件，不绑定到实现层。** 开发者改的是文件，不知道「classify」是哪一层。每个用例的 `files` 写「这个功能的行为依赖哪些文件」：`extract` 依赖 `extract.rs`、`lines.rs`、`branch.rs` 三个，改任何一个都该跑它。依赖传播不另建表，就靠这一列。`lib.rs` 是导出层，变了跑全部。
- **每个用例在独立子进程里跑。** 峰值 RSS 是进程生命周期的峰值，同一进程跑多个用例会互相污染。子进程通过 `GATE_CHILD` 重新执行自己，父进程收数字比对阈值。
- **热态与冷 IO 分开。** 热态用例先由父进程 mmap 预热，测纯 CPU 成本，是日常要守的指标。`cold_*` 不预热，测 mmap 首次触碰的缺页，阈值放宽 10 倍，只抓选型回退。
- **两个梯度互补。** `*_100k` 是行数多单行小，`*_1g` 与 `*_64mb_line` 是行数少单行大。一次退化只影响大行时，小行用例看不出来，大行用例会抓到。

一个如实记录的事实：mmap 扫过的页全部计入 RSS，扫全文件的用例峰值约等于文件大小，1GB 文件 1GB。这是 mmap 的物理事实，不是数据结构分配。要把峰值降下来只有分块处理一条路，当前没做，门禁记录 1GB 基线作为改进靶子。

## 6 目录

```
apps/review-web/
  Cargo.toml            workspace: core, server
  core/                 review-core：纯函数。指纹、首尾读、切行、分派、分支、typed 反序列化。零 IO 依赖
  server/               review-web-server：axum 路由、目录遍历、内存索引、静态托管
  web/                  React + Vite
  SPEC.md  README.md
```

`core` 不打开文件、不建索引、不知道 HTTP，输入是 `&[u8]`，输出是结构体。这样基准与正确性测试直接喂字节，不碰文件系统。
