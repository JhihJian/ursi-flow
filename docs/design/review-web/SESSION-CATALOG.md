---
parent: ../..
references:
  - ../../../apps/review-web/SPEC.md
  - ../../../apps/pi-web/SPEC.md
  - ../../../apps/pi-web/HTTP.md
---

# 会话清单扫描：一份 Rust 实现，两个消费者

pi-web 侧栏的会话列表靠扫描本机 pi 会话目录建出来。改造前由 `apps/pi-web/server/src/sessions/scan.ts` 用 Node 实现：首次列目录每个文件读 4KB 头部，后台逐行 `JSON.parse` 整文件补 `messageCount` 与首条消息，指纹缓存落盘 892KB 的 `index.json`。下文「现状」指改造前；第 6、7 节已实施，实测见文末。review-web 已经为「按日回看」做了 mmap 切行、首尾读、四元指纹、按行首分派只解码需要的行。两边扫的是同一个目录，做的是同一件事。

结论：

- **扫描做成一个纯 Rust crate `review-catalog`，编译成 Node 原生模块给 pi-web 用。** pi-web 不依赖 review-web 这个服务，只是多一个 `.node` 文件；两边共用一份实现，指纹、格式判定、id 派生不会漂移；不需要新的服务间调用、不需要 SSE 推送。
- **不再数 `messageCount`。** 它是唯一要全文件切行的字段，全库 63ms 冷启动，运行中的会话每次指纹变化都要重切。而它在前端只用于一处 `N 条` 的次要文案。
- **只碰文件的头 256KB 与尾 64KB。** 首条用户消息在前 256KB 内的概率是 100%（实测 653 个文件最远 111KB），最后一条用户或助手消息在尾 64KB 内。切全文件 974MB 要 30ms，首尾窗口只要几毫秒。
- **只收 pi 格式。** 语料里 530 个非 pi 文件全是同一个目录下 Claude Code 的 `queue-operation` 任务队列转储，不是对话。pi-web 现在把它们收成 `format: 'unknown'`，占列表 45%，是噪音。
- **「正在进行中」的识别留在 pi-web。** 它靠本进程装配的运行时和心跳插件写的 live-sessions 文件，跟会话文件内容无关。review-web 只产磁盘事实，运行态照旧由 `syncRuntime` 与心跳写进同一个注册表，按 id 合并。
- **实测：全库 653 个会话扫一遍 45ms（Rust）/ 50ms（经 NAPI）。** id 与 pi-web 逐条一致，首条消息逐条一致，`modified` 比 pi-web 更准（见第 4 节）。

## 1 拆分线在哪里

pi-web 的会话实体 `PiSession` 是两种事实的合体：

| 事实 | 字段 | 来源 | 写入入口 |
| --- | --- | --- | --- |
| 磁盘事实 | `id`、`filePath`、`cwd`、`parentFile`、`title`、`disk.{size, mtime, format, firstMessage, createdAt, updatedAt, projectKey, projectName, projectDir}` | 会话文件的字节 | `upsertDisk` |
| 运行时事实 | `state`、`runtimes[]`、`capabilities`、`model`、`queue`、`interactions`、`execution`、`activity` | pi SDK 运行时与心跳文件 | `syncRuntime`、`syncProcessRuntimes` |

两种事实**在同一个注册表里按 id 合并**，但来源完全独立：`syncRuntime` 在实体不存在时会新建一个 `disk: null` 的实体，`upsertDisk` 在实体已存在时只合并磁盘字段。这个合流点就是拆分线：磁盘事实由谁产、怎么产，运行时一概不关心。

迁移后：

```
review-catalog (Rust crate)
  ├─ review-web 自己的 HTTP 服务直接调  ──┐
  └─ review-catalog-napi (.node) ──► pi-web ──┤ 两份实现，一份代码
                                              │
pi-web registry ◄── upsertDisk ◄──────────────┘
              ◄── syncRuntime / 心跳 ──（不变）
```

## 2 字段与来源

每个字段从文件的哪里取，成本是多少：

| 字段 | 来源 | 成本 | 与 pi-web 现口径的差别 |
| --- | --- | --- | --- |
| `id` | 首行 `id` | O(1) | 一致。pi-web 的三级回退（`id` → `sessionId` → 文件名 uuid → 文件名）只对非 pi 格式有意义，不收它们后用不到 |
| `cwd`、`projectKey`、`projectName` | 首行 `cwd` | O(1) | 一致 |
| `parentFile` | 首行 `parentSession` | O(1) | 一致 |
| `created` | 首行 `timestamp` | O(1) | 一致 |
| `size` | stat | O(1) | 一致 |
| `format` | 首行 `type` | O(1) | 只有 `pi` |
| `modified` | 尾 64KB 内最后一条 user 或 assistant 行的 `timestamp` | O(64KB) | **更准**，见第 4 节 |
| `firstMessage` | 头 256KB 内首条 user 行的 text，空白折叠，截 200 字 | O(256KB) | 一致 |
| `name` | 头 256KB 内 `session_info` 行的 `name` | O(256KB) | 一致 |
| `messageCount` | **不提供** | - | 删除，见第 3 节 |
| `fingerprint` | `(size, mtime_ns, ctime_ns, tail_hash)` | O(4KB) | 新增，替代 pi-web 的 `size + mtimeMs` |

两个窗口的边界：头窗口从 0 到 256KB，切到最后一个换行；尾窗口从 `len - 64KB` 到末尾，起点切到下一个换行。窗口外的字节一个都不碰。

## 3 删掉 `messageCount`

它是 pi-web 现在唯一的「全文件扫描」字段，`foldRow` 数的是所有带 `message.role` 的行，toolResult 占 79% 字节且行数最多。保留它意味着 review-catalog 要切全文件，冷启动 63ms，而且**运行中的会话每条消息都改指纹，每次都重切**。pi-web 现在靠 30 秒节流和 `detailsPending` 省略号回避这个问题。

它在前端的用处只有 `format.ts sessionMeta` 拼成 `N 条 · 2.0 KB` 一行次要文案。搜索、排序、分组都不用它。

删掉后：`DiskFacts.messageCount`、`pendingDetails`、`truncated` 三个字段从契约里删除，前端 `sessionMeta` 只显示体积，`detailsPending` 的省略号分支删掉。pi-web SPEC 里「后台补齐全量明细」整段作废。

## 4 `modified` 为什么更准

pi-web 的 `modified` 口径是「所有 user 或 assistant 行 `message.timestamp` 的最大值」，实现上先读头部给出 `mtime`，后台补齐后才换成真值，补齐结果落盘 `index.json`，补齐有 30 秒节流。结果是**索引里的 `modified` 滞后于文件**：对照 626 个文件，618 个有差异，最大差 14.7 小时（文件尾部是 `11-28 05:10`，索引里是 `11-27 14:29`），差异方向全是索引更旧。

review-catalog 每次扫都实时读尾部，没有节流没有落盘。口径取条目级 `timestamp` 而不是 `message.timestamp`，两者相差 1 到 5 毫秒，576 个文件的差异在 1 分钟内就是这个来源。

## 5 不收非 pi 格式

语料里 502 个非 pi 文件全在 `-tmp-data-project-costrict-security-…-scan/` 一个目录，首行是 `{"type":"queue-operation","operation":"enqueue",…}`，是 Claude Code 的任务队列转储，不是对话。pi-web 现在把它们收成 `format: 'unknown'`、`identitySource: 'derived'`、`canContinue: false`，标题是一段 security-audit 提示词。

不收它们：列表少 45% 的噪音，`formatOf` 的三个分支变一个，`idOf` 的三级回退用不到。pi-web SPEC 里「扫描只收 `*.jsonl`」改为「只收首行是 `{"type":"session"}` 的 pi 格式」。

## 6 pi-web 侧的改动（已实施）

| 文件 | 改动 |
| --- | --- |
| `server/src/sessions/scan.ts`、`server/test/scan.test.ts` | **删除**。`createScanner`、`readTotals`、`foldRow`、`index.json` 的 load/toJSON 与 16 个用例全部不要 |
| `server/src/sessions/catalog.ts` | **新建**。`createRequire` 加载 `server/native/review-catalog.<platform>.node`，导出 `scanRoot(root)`，返回类型 `CatalogEntry[]`（camelCase）。模块级缓存，第二次调用不重复加载 |
| `server/src/sessions/service.ts` | `createSessionService` 删 scanner 与 persister。`list(origin)` 调 `scanRoot`，对每条 `upsertDisk`，循环结束调 `removeVanished`、`flushChanges`。`scanStatus()` 删掉。`flush()` 保留空实现给关停流程 |
| `server/src/sessions/registry.ts` | `DiskRow` 删 `messageCount`、`detailsPending`，`format` 只剩 `'pi'`。`DiskFacts` 同步。`upsertDisk` 只 `bump` 不 `flush`。新增 `removeVanished(root, paths)`。`identitySource` 删 `'derived'`，`capabilitiesOf` 删 `legacy_without_header` 分支。新增 `projectRow()` 瘦投影 |
| `server/src/sessions/routes.ts` | `GET /api/sessions` 与 `/events` 的响应删 `pendingDetails`、`truncated`，`sessions` 改用 `projectRow` |
| `server/src/server.ts` | `await service.rescanAll()` 后再 `listen()`。扫不到目录不阻塞启动 |
| `server/src/config.ts`、`server/src/state.ts` | 删 `SCAN_MAX_FILES`、`PI_WEB_MAX_FILES`、`statePaths().index` |
| `server/test/catalog.test.ts` | **新建**。5 个用例：只收 pi 格式与项目键、头窗口 256KB 能命中 200KB 后的首条 user 行、截 200 字、目录不存在返回空、`list()` 对外部删除的感知与重扫不重复登记 |
| `server/test/collection-stream.test.ts` | 写入后显式 `flushChanges()`。它原来依赖 `upsertDisk` 自动 flush 这个实现细节 |
| `server/native/` | 新目录，放 `.node` 产物，不进 git。由 `apps/review-web/scripts/build-napi.sh` 生成 |
| `web/src/views/sessions/api.ts` | `SessionRow` 删 `messageCount`、`detailsPending`，`Listing` 删 `pendingDetails`、`truncated`，`SessionFormat` 只剩 `'pi'` |
| `web/src/views/sessions/lib/format.ts` | `sessionMeta` 只显示体积 |
| `web/src/views/sessions/components/SessionsPanel.tsx` | 删 `pendingDetails`、`truncated` 显示 |
| `web/src/views/sessions/hooks/useSessions.ts` | 删 `pendingDetails > 0` 驱动的追轮询与三个退避常量 |
| `web/src/views/config/api/client.ts` | 同步删四个字段 |

### 与原方案的三处偏差

- **`project()` 没动，加了 `projectRow()`。** 原方案是收窄 `project()`，但 `runtime/routes.ts` 有 5 处用它，前端对话页从单实体接口读 `error`、`queue`、`origin`、`stateSince`、`seenAt`。集合流与列表用 `projectRow`（10 个字段 + `capabilities`），单实体接口继续用 `project`。
- **`collection-stream.test.ts` 改了 4 行。** 它直接调 `upsertDisk` 后等帧，依赖的是「写入口自动 flush」。契约改成「写入口只登记，调用方在轮末 flush」后，测试显式加 `flushChanges()`，断言一字未改。
- **前端 `useSessions.test.tsx` 删了 1 个用例改了 4 个。** 「补明细间隔退避」随机制删除。其余轮询用例原来借补明细定时器在 1 秒内触发第二拉，现在要过首帧超时 8 秒 + 轮询周期 15 秒，且 `act` 只在自己结束时 flush render，要分两步推时钟。

### 顺手修的两个现有问题

- `upsertDisk` 内部直接调 `flushChanges()`，1164 条就是 1164 帧。改为只 `bump()`，由 `list()` 末尾统一 flush。
- 文件被外部删除后，带磁盘事实的实体原来不会被移除，直到进程重启。`removeVanished` 在 `list()` 完成后摘掉 `origin` 下 `disk !== null`、`discovered`、无运行态、文件不在本次结果里的实体。

## 7 review-web 侧的改动（已实施）

| 文件 | 改动 |
| --- | --- |
| `catalog/` | **新建 crate** `review-catalog`，纯 Rust。`scan_root(root) -> Vec<SessionEntry>`。`SessionEntry.fingerprint` 直接是 `review_core::Fingerprint`，服务端不用重新 stat |
| `catalog-napi/` | **新建 crate** `review-catalog-napi`，薄包装。`cargo build -p review-catalog-napi --release` 产出 `libreview_catalog_napi.so`，`scripts/build-napi.sh` 复制为 pi-web 的 `server/native/review-catalog.linux-x64-gnu.node` |
| `core/src/fingerprint.rs` | `Fingerprint` 加 `Serialize`、`Deserialize`、`Default` 派生，纯数据 |
| `server/src/catalog.rs` | **重写**。删掉自己那套 `walk`、`read_head_tail`、首 20 字节判断、`Fingerprint::of` 调用。`refresh()` 调 `scan_root`，`Entry` 存首尾时间与首条消息。`candidates_for_day` 用 `created`/`modified` 做区间匹配，不再调 `review_core::time_range`。`days()` 不再做 IO |
| `core/` 其余 | 不动。`time_range` 保留给 corpus 对照与 `extract` 路径 |

### 代价：日历冷态 14ms 变 43ms

原来 review-web 的首尾读是 64KB + 4KB，`scan_root` 是 256KB + 64KB（首条 user 行最远 111KB，64KB 拿不到）。653 个文件每个多读 250KB，冷态多 30ms。2 秒内只发生一次，感知不到。

换来的：一份实现、一份口径；每个文件从 open 三次（walk 读 20 字节、`Fingerprint::of` 读尾、`read_head_tail`）变成 mmap 一次，`index_refresh_1k` 从 60ms 降到 17ms，`day_filter_1k` 与 `api_days_1k` 从 80ms 降到 17ms；`modified` 把 toolResult 与 system 算进去，最忙一天从 102 个会话变成 116 个，修正了尾部正在跑工具调用的会话被漏判的问题。

## 8 构建与部署

`.node` 是二进制产物，不进 git。两条路：

- 开发：`apps/review-web` 下 `cargo build -p review-catalog-napi --release`，把 `target/release/libreview_catalog_napi.so` 复制到 `apps/pi-web/server/native/review-catalog.linux-x64-gnu.node`。写一个 `apps/review-web/scripts/build-napi.sh`。
- 部署：`deploy.sh` 在 `cargo build --release` 之后多一步复制。systemd 单元与 launchd plist 不变，pi-web 的 `WorkingDirectory` 不变，`require('./native/review-catalog.linux-x64-gnu.node')` 用相对路径。

平台后缀按 `process.platform` 与 `process.arch` 选，当前只有 `linux-x64-gnu`。macOS 要另编一份，这次不做。

## 9 性能

2026-11-28，本机，653 个 pi 文件 974MB，page cache 热。

| 动作 | pi-web 现在 | review-catalog |
| --- | --- | --- |
| 全库扫一遍（不含 messageCount） | 头部 4KB 读 1164 文件 + 后台全扫 974MB | **45ms**（Rust）/ 50ms（经 NAPI） |
| 其中 stat | - | 1ms |
| 首尾窗口 IO | - | 9ms |
| 首条 user 行解码 + 指纹 | - | 35ms |
| 重扫（指纹未变的文件） | 落盘索引直接读 | 同样 45ms，因为 stat 加首尾读就是全部成本，没有缓存层 |
| 列表接口响应 | 1.38MB | 约 0.6MB（`project()` 收窄后） |
| 启动 | 读 892KB 索引 | 45ms 扫一遍后再 listen |

指纹未变的文件仍然要 stat 与首尾读，这是设计选择：不落盘、不做缓存层，45ms 的全量成本足够低，换来实现只有一条路径。运行中的会话每次都变指纹，每次重扫 1 到 2ms，可接受。

内存：清单常驻约 480KB（653 条，每条 7 个 String 加 6 个数值）。扫单个文件时 mmap 只碰头尾窗口，峰值不随文件大小增长。

## 10 门禁

`server/tests/gate/main.rs` 加一个用例，绑定到新 crate。真实语料用例不加：门禁不能依赖 `~/.pi/agent/sessions` 存在，653 文件的实测由 `server/examples/catalog_bench.rs` 承担。

| 用例 | 测什么 | 覆盖文件 | 基线 |
| --- | --- | --- | --- |
| `catalog_scan_1k` | 合成 1000 文件全扫 | `catalog/src/lib.rs`、`lines.rs`、`extract.rs` | 24ms，内存 1MB |

## 实测记录

**正确性对照。** 对 pi-web 现有 `index.json` 里 626 个 pi 格式条目：`id` 626/626 一致，`firstMessage` 626/626 一致，`modified` 8 个完全一致、576 个差在 1 分钟内（条目级与消息级时间戳的毫秒差）、42 个差超过 1 分钟（全是索引滞后，review-catalog 更新）。

**窗口覆盖。** 首条 user 行位置：p50 28KB、p90 45KB、p99 70KB、最大 111KB，256KB 窗口 100% 命中。`firstMessage` 为空 0 个，`modified` 缺失 0 个。

**NAPI 开销。** Rust 侧 45ms，经 NAPI 到 Node 侧 50ms，转换开销约 5ms，可以忽略。

**fork 识别。** 46 个文件首行带 `parentSession`，`parentFile` 字段正确填上。
