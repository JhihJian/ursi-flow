---
parent: ../..
references:
  - ../../../apps/pi-web/SPEC.md
  - ../../../apps/pi-web/HTTP.md
  - OVERVIEW.md
  - SESSION-VIEWS.md
---

# 按日提取 pi 会话记录：索引筛文件，Buffer 切行，按需解码

从一批 pi 会话文件里按时间范围（通常是某一天）取出五样东西：会话的 cwd 与首末消息时间、用户 prompt 原文、assistant 的回复正文、用到的 skills、以及平均上下文长度、延迟与总 token。这是一个只读的提取能力，落在 pi-web 的 `sessions` 域，不新建服务、不新建索引文件。

结论：

- **按日检索只读索引，不碰文件。** pi-web 现有的扫描器已经为每个文件存了 `created`（会话创建时刻）与 `modified`（最后一条 user 或 assistant 消息的时刻），并且有 `size + mtimeMs` 指纹缓存与落盘索引。本次只补一个 `firstMessageAt` 字段，按日筛选就变成在索引上做一次区间比较。
- **不能用文件名或创建时间分桶。** 文件名时间是会话创建时刻且是 UTC。全库 626 条 pi 会话里有 54 条跨了 UTC 日，按创建日分桶会把它们漏掉。一天的会话集合是「创建于该日之前、最后活动不早于该日零点」的文件。
- **只解码需要的字节。** 实测 974MB 真实语料里 toolResult 占 79% 的字节，assistant 占 17%，system 占 2.4%，user 只占 0.19%。toolResult 对五项需求一样都用不上。在 Buffer 上按换行切行，看行首决定要不要解码，解码量从 100% 降到约 20%。
- **assistant 行一律完整解析。** usage 后面还跟着 5 到 7 个键，从行尾抠字段不成立。而纯 toolCall（没有正文）的 assistant 行贡献了 79% 的非零 usage，是需求 4 的主要数据源，不能跳过。
- **skills 清单靠重放，不靠读文件头。** 清单在 system 消息的 `sections.skills` 里，但首条 system 最大 113KB、16 个文件有多条增量 system、250 条 compaction 都带完整快照。现有 `facts/replay.ts` 已经实现了正确的重放与分支选择，本次复用它的分支选择。
- **时间口径对齐 pi 自己的 `getSessionStats`。** 上下文长度取每次请求的 `input + cacheRead + cacheWrite`，延迟取 `durationMs`，token 累加 assistant 行的 usage。compaction 与子代理会让上下文长度上下跳，这是真实情况，取平均时要如实报，不能累加成单调曲线。

## 1 需求与数据来源

| 优先级 | 需求 | 来源字段 | 本次成本 |
| --- | --- | --- | --- |
| 0 | cwd、首条消息时间、末条消息时间 | 首行 `cwd`；user/assistant 消息行的 `message.timestamp` | 索引命中后 O(1)，不读文件 |
| 1 | user 的 prompt 原文 | `message.role === 'user'` 行的 text 块 | O(user 行字节)，全库仅 1.6MB |
| 2 | assistant 的非 tool_call 消息 | `message.role === 'assistant'` 行里 `type === 'text'` 的块 | O(assistant 行字节) |
| 3 | skills 清单与读取详情列表 | 清单：system 的 `sections.skills`，经 compaction 快照覆盖。读取：`read` 工具调用且 `path` 以 `SKILL.md` 结尾 | O(system + assistant 行字节) |
| 4 | 平均上下文长度、平均延迟、总 token | assistant 行 `usage.{input,cacheRead,cacheWrite,output}`、`durationMs` | O(assistant 行数) |

**需求 3 的「读取详情」口径。** 模型加载 skill 的主要方式是按清单用 `read` 工具读 `SKILL.md`，全库 1213 次。用户手动 `/skill:name` 展开成 `<skill name="..." location="...">` 块只有 1 次。现有 `replay.ts` 把 `<skill>` 块当作「读取」，本次不改它的语义，提取时两类证据分开输出：`listed` 是模型看到的清单，`read` 是模型自己读过的文件。`bash` 里的 `cat SKILL.md` 不计入，因为没有可靠的方法把它和普通文件读取区分开。

**需求 4 的三个指标各自的含义。**

- 平均上下文长度：每次 assistant 请求的 `input + cacheRead + cacheWrite` 的算术平均，单位 token。`input` 已排除缓存部分，三者相加就是这次请求送进模型的 prompt 总量。compaction 后会下降，子代理穿插时会跳变，这是真实值。
- 平均延迟：`durationMs` 的算术平均，单位毫秒。它是从请求发起到响应结束，不是首 token 时间。 aborted 与出错请求也计入，因为它们确实等了那么久。
- 总 token：assistant 行 `usage.totalTokens` 之和。pi 的 `getSessionStats` 还会累加 `type:"usage"` 行、compaction 的 usage 与 toolResult 的 usage，本次只累加 assistant 行并在结果里标明口径，因为前三者合计不足 1%。

**usage 全零的会话。** 全库 61595 条 assistant 行里 49603 条 usage 为零，几乎全部来自一个代理（`sub2api-local`），它不回 usage。这些行的上下文长度与 token 是 0，延迟仍有值。平均值只在非零行上算，结果里带 `sampled`（参与平均的请求数）与 `unsampled`（usage 为零的请求数），两个数一起看才知道均值可不可信。

## 2 两层结构

### 2.1 索引层：扩展 `scan.ts`，不另建索引

`scan.ts` 已经做了三件事：首次列目录每个文件只读 4KB 头部，后台补齐全量明细，指纹 `size + mtimeMs` 不变就不重读，索引落盘到 `$PI_WEB_STATE/sessions/index.json`。

本次改动只有一处：`readTotals` 在同一次遍历里多累一个 `firstMessageAt`（第一条 user 或 assistant 消息的 `message.timestamp`）。它已经为了算 `modified` 遍历了所有消息行，多记一个最小值不增加任何 IO 或解析。`DiskRow` 与 `DiskFacts` 各加一个字段，索引版本号从 1 升到 2，旧索引加载时按不满足校验丢弃，重扫一遍即可。

**按日筛选的判定。** 给定本地时区的一天 `[dayStart, dayEnd)`：

```
dayEnd > firstMessageAt && dayStart <= modified
```

两个条件都从索引取，O(索引条数)。索引目前 1130 条，遍历是微秒级，不建日桶也不二分。

**时区。** 索引里存的是 epoch 毫秒。请求带 `day=YYYY-MM-DD` 与 `tzOffsetMin`（浏览器给的 `-new Date().getTimezoneOffset()`），服务端用它算出 `[dayStart, dayEnd)`。不在服务端猜时区，因为 pi-web 可以被别的机器访问。

**fork 出来的会话。** 首行带 `parentSession` 的文件复制了父会话的全部历史（全库 46 个）。同一段对话会在父子两个文件里各出现一次。索引里已经有 `parentFile`，提取结果按会话原样输出，每条带 `parentSession`，由调用方决定要不要去重。提取层不擅自合并，因为「哪些算重复」取决于使用目的。

**子代理会话。** pi 把子代理对话记在 `<会话>/subagents/*.jsonl`，`scan.ts` 已经跳过这个目录。它们的 token 与 prompt 不会进入结果。

### 2.2 提取层：一次整读，Buffer 切行，按行首分派

只对索引命中的文件做提取。每个文件的处理分三步，成本严格分离：

**第一步，读。** `readFileSync(path)` 拿到一个 Buffer，不解码。耗时与文件字节线性，实测 2.4MB 6.8ms、8.7MB 21.9ms、30MB 89ms。

**第二步，切。** 在 Buffer 上用 `indexOf(0x0a)` 找换行，得到每行的 `[start, end)` 偏移，不生成字符串。实测 30MB 文件 0.9ms，而 `toString` 后 `split('\n')` 要 9.4ms。

**第三步，按行首分派。** 每行只解码前 64 字节，判断它是哪一类：

| 行首 | 占字节 | 处理 |
| --- | --- | --- |
| `{"type":"message","id":"...","parentId":...,"timestamp":"...","message":{"role":"toolResult"` | 79% | **不解码**，只记偏移与长度 |
| `..."message":{"role":"assistant"` | 17% | 解码并 `JSON.parse`，取 text 块、usage、durationMs、toolCall 里的 read 调用 |
| `..."message":{"role":"user"` | 0.19% | 解码并 `JSON.parse`，取 text 块 |
| `..."message":{"role":"system"` | 2.4% | 解码，只解析 `sections.skills` |
| `{"type":"compaction"` | 小 | 解码 `systemMessage.sections.skills`（若带快照）与 `firstKeptEntryId` |
| 其它（`model_change`、`custom`、`context_edit` 等） | 小 | 解码前 64 字节取 `id`/`parentId`，不 `JSON.parse` |

行首判断不用 `indexOf('"role":"')`，因为它会命中 compaction 行里嵌着的 `systemMessage.role`，全库 250 条 compaction 行全部误命中。改为先要求行以 `{"type":"message"` 开头，再找 `"message":{"role":"` 第一次出现的位置。

**行首窗口取 192 字节。** 从 `type` 到 role 值最坏约 140 字节（`parentId` 为完整 UUID 时），窗口取不到 role 的行回退到完整解析，不静默丢弃。

**非 message 行的 `id` 与 `parentId` 不一定在行首。** `custom_message` 的 `content` 与 `compaction` 的 `summary`（可达几十 KB）排在这两个键前面。分支选择需要这两个键，所以对这两类行在整行上取最后一次 `,"id":"…","parentId":…` 匹配：嵌套对象里不会有恰好相邻的这两个键，匹配唯一。这两类行全库合计 319 条，全行扫描成本可忽略。

**分支选择。** 文件是树，同一 `parentId` 可以有多个子节点。主线是从最后一行沿 `parentId` 回溯到根的路径。现有 `replay.ts` 的 `selectBranch` 已正确处理了多根与防环，本次把它抽成独立函数复用。它只需要每行的 `id` 与 `parentId`，这两个字段在行首前 100 字节内，不解码整行。

**不在主线上的行直接丢弃。** 它们属于被放弃的分叉，不是这次会话实际发生的事。

## 3 输出形状

每个命中的会话一个对象，数组按 `modified` 降序：

```ts
interface DayExtractSession {
  id: string
  cwd: string
  parentSession: string | null
  path: string
  firstMessageAt: number   // epoch 毫秒，第一条 user 或 assistant 消息
  lastMessageAt: number    // epoch 毫秒，最后一条 user 或 assistant 消息
  prompts: string[]        // 需求 1，user 的 text 块按顺序拼接，一条消息一项
  replies: string[]        // 需求 2，assistant 的 text 块按顺序拼接，一条消息一项
  skills: {
    listed: SkillRef[]     // 需求 3，重放后的最终清单
    read: SkillRef[]       // 需求 3，模型用 read 读过的 SKILL.md，去重
  }
  llm: {
    requests: number       // assistant 行数
    sampled: number        // usage 非零的请求数
    unsampled: number      // usage 为零的请求数
    avgContextTokens: number | null   // 只在 sampled 上平均
    avgDurationMs: number | null      // 在全部 requests 上平均
    totalTokens: number
    totalCostUsd: number
  }
}
```

`prompts` 与 `replies` 是原文，不截断、不改写。一条 user 消息里的 image 块不计入，一条 assistant 消息里的 thinking 与 toolCall 不计入。

## 4 性能预算与实测方法

### 4.1 各功能的复杂度

| 功能 | 复杂度 | 与什么成比例 |
| --- | --- | --- |
| 需求 0 | O(索引条数)，不读文件 | 历史文件总数，与文件大小无关 |
| 需求 1 | O(user 行字节) | 用户输入量 |
| 需求 2 | O(assistant 行字节) | 模型输出量 |
| 需求 3 | O(system + assistant 行字节) | 清单大小与读取次数 |
| 需求 4 | O(assistant 行数) | 请求次数 |
| 读取本身 | O(文件字节) | 文件大小，是所有功能共享的底噪 |

所有项都是线性的，没有随会话长度平方增长的环节。其中只有「读取本身」与文件大小成正比，四项需求的解析成本都只与各自涉及的行成正比，与占字节 79% 的 toolResult 无关。

### 4.2 加速比由「需解码字节占比」决定

原型在 648 个真实文件上与全量解析对照，结果逐字节一致。按需解码的加速比不取决于文件大小，而取决于有多少字节必须解码：

| 场景 | 文件大小 | 需解码字节 | 全量解析 | 按需解码 | 加速比 |
| --- | --- | --- | --- | --- | --- |
| 真实会话 | 1.8MB | 43% | 3.6ms | 1.9ms | 1.9x |
| 真实会话 | 2.9MB | 50% | 5.2ms | 2.7ms | 2.0x |
| 真实会话 | 10.0MB | 2% | 15.4ms | 0.8ms | 18x |
| 真实会话 | 14.7MB | 9% | 38.5ms | 5.4ms | 7x |
| 真实会话 | 30.2MB | 1% | 67.0ms | 1.7ms | 40x |
| 合成：100 轮，toolResult 每条 1KB | 0.27MB | 56% | 0.6ms | 0.5ms | 1.3x |
| 合成：100 轮，toolResult 每条 1MB | 97.8MB | 0.2% | 134.9ms | 2.8ms | 47x |
| 合成：100 轮，toolResult 每条 3MB | 293MB | 0.1% | 374.1ms | 6.8ms | 55x |

两句话：

- 对话为主、工具输出少的小会话，按需解码与全量解析持平，没有收益也没有损失。
- 读过大文件、看过截图的会话，提取耗时几乎不随文件大小增长。toolResult 从 1KB 涨到 3MB（文件涨 1085 倍），按需解码只从 0.5ms 涨到 6.8ms。

### 4.3 一天的端到端

真实数据，page cache 热（索引已建、文件刚被扫描过）：

| 日期 | 文件数 | 字节 | 提取耗时 |
| --- | --- | --- | --- |
| 2026-11-17 | 42 | 70.3MB | 45ms |
| 2026-11-18 | 36 | 39.4MB | 20ms |
| 2026-11-25 | 69 | 47.2MB | 65ms |

其中读盘占 70% 到 90%，解码与解析占 10% 到 30%。冷 cache 下读盘约为热的 3 到 5 倍（实测单文件 30MB 热 4.8ms、冷 15.5ms），一天约 100 到 200ms。需求 0 只读索引，低于 1ms。

### 4.4 增量与失效

文件指纹保持 `size + mtimeMs`，加 `ctimeMs`。`_rewriteFile` 会整文件重写，重写后 size 可能不变，但 ctime 必然变。任何一项变化都整文件重新提取，**不做 offset 续读**：续读要持久化解析状态（分支集合、当前 skills 清单、累计 usage），复杂度高，而活跃会话的明细本来就有 30 秒节流（`DETAIL_THROTTLE_MS`），节流期间返回上次结果。

### 4.5 基准：分三层、两种梯度

**分三层**是为了把每个功能自己的成本从「读盘」里分离出来，同一组文件各测各的：

1. 只读：`readFileSync`，不切不解码。
2. 切行：Buffer 找换行，不解码。
3. 分功能：需求 0 只 `stat`；需求 1 只解码并解析 user 行；需求 2 只解码并解析含 text 的 assistant 行；需求 3 在 2 的基础上加 system 与 compaction 行；需求 4 只解析 assistant 行取 usage。

每层报「处理的字节数」与「耗时」两个数。这样需求 1 的增长是 user 行字节的函数，不会混进 toolResult 膨胀。

**两种梯度**是因为「会话变长」有两个独立的维度：

- 行数变多，单行固定：每轮一条 user、一条 assistant、一条 toolResult，各 1KB。行数从 100 到 100000。
- 行数固定，单行变大：100 轮，toolResult 从 1KB 到 1MB。这模拟读大文件、看大截图的会话。

两种梯度下各层的耗时都应当是线性的。第二种梯度下需求 1 的耗时应当几乎不变，因为 toolResult 不解码。基准结果写进 4.2 与 4.3 两节，每次改解析器都重跑，并先跑正确性对照（按需解码与全量解析在全部真实文件上逐字节一致）。

## 5 改动范围与状态

| 状态 | 文件 | 改动 |
| --- | --- | --- |
| 已实现 | `apps/pi-web/server/src/sessions/extract.ts` | 新文件。Buffer 切行、按行首分派、产出 `DayExtractSession`。纯函数，输入 Buffer，输出对象，不做 IO |
| 已实现 | `apps/pi-web/server/src/facts/replay.ts` | `selectBranch` 改为导出、返回行下标，供 `extract.ts` 复用 |
| 已实现 | `apps/pi-web/server/test/extract.test.ts` | 八个正确性用例加一个基准用例（分两种梯度） |
| 待接线 | `apps/pi-web/server/src/sessions/scan.ts` | `readTotals` 多累 `firstMessageAt`；`rowOf` 带上 `parentSession`；指纹加 `ctimeMs` |
| 待接线 | `apps/pi-web/server/src/sessions/registry.ts` | `DiskRow`、`DiskFacts` 各加 `firstMessageAt`、`parentSession` |
| 待接线 | `apps/pi-web/server/src/sessions/service.ts` | 索引 `version` 升到 2 |
| 待接线 | `apps/pi-web/server/src/sessions/routes.ts` | 新增 `GET /api/sessions/extract?root=&day=&tzOffsetMin=`，在索引上按 2.1 的条件筛文件，对命中文件调 `extractSession` |
| 已登记 | `apps/pi-web/HTTP.md` | 新接口 |
| 已登记 | `apps/pi-web/SPEC.md` | 「按日提取」的功能与验收 |

`extract.ts` 只做 Buffer 与 JSON 处理，不读配置目录、不做 IO，与 `facts/` 的零依赖约束一致，测试直接喂 Buffer。接线部分不引入新概念，只是把索引里已有的 `created`/`modified` 加一个 `firstMessageAt` 后串起来。

## 实测记录

2026-11-28，Node 24，本机 `~/.pi/agent/sessions`（974MB、1177 个文件，其中 pi 格式 648 个）。下面前两张表来自原型与全量解析的对照，对照组为整文件 `toString` 后逐行 `JSON.parse`。

**正确性。** 648 个文件，按需解码与全量解析的输出逐字节一致。

**分层耗时（真实文件，page cache 热，5 次取中位数）。**

| 大小 | 读盘 | 切行 | 全量解析 | 按需解码 | 折叠 | 解码字节占比 |
| --- | --- | --- | --- | --- | --- | --- |
| 0.30MB | 0.0ms | 0.00ms | 1.1ms | 0.2ms | 0.0ms | 38% |
| 1.77MB | 0.1ms | 0.02ms | 3.6ms | 1.9ms | 0.1ms | 43% |
| 2.94MB | 0.2ms | 0.04ms | 5.2ms | 2.7ms | 0.1ms | 50% |
| 4.80MB | 1.7ms | 0.05ms | 9.0ms | 1.7ms | 0.1ms | 11% |
| 10.04MB | 1.4ms | 0.10ms | 15.4ms | 0.8ms | 0.0ms | 2% |
| 14.71MB | 2.4ms | 0.26ms | 38.5ms | 5.4ms | 0.4ms | 9% |
| 30.23MB | 4.8ms | 0.75ms | 67.0ms | 1.7ms | 0.0ms | 1% |

**梯度 A：行数变多，单行固定 1KB。**

| 轮数 | 大小 | 读盘 | 全量 | 按需 | 加速比 |
| --- | --- | --- | --- | --- | --- |
| 100 | 0.26MB | 0.0ms | 0.6ms | 0.6ms | 1.0x |
| 1000 | 2.64MB | 0.2ms | 5.4ms | 5.4ms | 1.0x |
| 10000 | 26.47MB | 9.9ms | 72.8ms | 76.5ms | 1.0x |
| 30000 | 79.53MB | 33.0ms | 258.5ms | 251.6ms | 1.0x |

**梯度 B：100 轮固定，toolResult 单行变大。**

| 单条 toolResult | 大小 | 读盘 | 全量 | 按需 | 解码占比 | 加速比 |
| --- | --- | --- | --- | --- | --- | --- |
| 1KB | 0.27MB | 0.0ms | 0.6ms | 0.5ms | 56% | 1.3x |
| 10KB | 1.15MB | 0.1ms | 0.9ms | 0.5ms | 13% | 1.7x |
| 100KB | 9.93MB | 3.9ms | 4.6ms | 0.7ms | 1.5% | 6.6x |
| 1MB | 97.82MB | 42.2ms | 134.9ms | 2.8ms | 0.2% | 47x |
| 3MB | 293.14MB | 124.5ms | 374.1ms | 6.8ms | 0.1% | 55x |

**正式实现的基准（`test/extract.test.ts`，随测试套件跑，断言线性并打印数字）。**

| 梯度 | 小 | 大 | 耗时增长 | 文件增长 | 断言 |
| --- | --- | --- | --- | --- | --- |
| B：100 轮，toolResult 10KB 到 1MB | 1.1MB 0.94ms | 100.2MB 3.57ms | 3.8 倍 | 91 倍 | 耗时增长小于 6 倍 |
| A：单行 1KB，2000 到 20000 轮 | 5.4MB 11.3ms | 53.8MB 131.2ms | 11.7 倍 | 10 倍 | 耗时增长小于 15 倍 |

