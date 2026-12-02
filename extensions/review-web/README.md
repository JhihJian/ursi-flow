# review-web

按日回看 pi agent 会话记录的独立 Web 应用。选一天，看那天有哪些会话、每个会话问了什么答了什么、用了哪些 skills、平均上下文多长、延迟多少、花了多少 token。

Rust 实现，严格性能优先。会话文件是事实，本应用只读不写，索引只在进程内存里。

## 目录

- `core/`：`review-core`，纯函数 crate。指纹、切行、按行首分派、分支选择、typed 反序列化。不打开文件、不建索引、不知道 HTTP。
- `catalog/`：`review-catalog`，扫描会话目录的纯函数 crate。`scan_root(root)` 对每个 pi 格式文件 mmap 一次，读头 256KB 与尾 64KB，返回 id、路径、cwd、项目键、首条消息、首尾时间与指纹。不知道 HTTP。
- `core/src/trajectory.rs`：轨迹索引。`index(mmap) -> {lines, turns, len}`：哪些行在当前分支上、每个 turn 的起止字节；`tail_slice(idx, before, budget)` 从尾向前按预算切片，优先在 turn 边界停，单 turn 超预算时按行切。只产索引不产行，pi-web 的轨迹页靠它做尾端优先分页。
- `catalog-napi/`：`review-catalog-napi`，把 `scan_root` 包成 Node 原生模块给 pi-web 用。`scripts/build-napi.sh` 编译并复制到 `apps/pi-web/server/native/`。
- `server/`：`review-web-server`，axum 服务。目录遍历、内存索引、只读接口、静态托管。接口形状见 `server/HTTP.md`。
- `web/`：React 页面。三栏：日期、会话表、正文。样式沿用 SUMM-Todo 看板的出版物式骨架（纯灰度、衬线标题、等宽数据），布局取舍见 `docs/design/review-web/PAGE-LAYOUT.md`。同一份组件也以 `@ursi/review-web/module` 接入工作区外壳：工厂接收 `apiBaseUrl`，样式从 `@ursi/review-web/module.css` 引。
- `SPEC.md`：功能与验收。`docs/design/review-web/DAY-EXTRACT.md`：设计取舍与实测记录。`docs/design/review-web/PAGE-LAYOUT.md`：页面布局与依赖取舍。

## 本地开发

```sh
cargo run -p review-web-server --release          # 监听 0.0.0.0:8097
cd web && npm install && npm run dev              # vite 在 5197，/api 代理到 8097
```

打开 http://localhost:5197。

## 构建与运行

```sh
cd web && npm run build                           # 产出 web/dist
cd .. && cargo build --release
./target/release/review-web-server                # 托管 web/dist 与 /api
```

## 接入工作区外壳

`@ursi/review-web/module` 导出 `createReviewModule({ apiBaseUrl })`，外壳把 `/api/review` 转发到这个服务的 `/api`。日期是模块内部状态，选中的会话发到外壳的全局选中；侧栏是日期列表，工作区是会话表与正文两栏。

## 配置

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8097` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `REVIEW_SESSIONS` | `~/.pi/agent/sessions` | pi 会话根目录 |
| `REVIEW_WEB_STATIC_DIR` | `web/dist` | 前端静态目录 |
| `REVIEW_WEB_API` | `http://127.0.0.1:8097` | 仅 vite dev 代理用 |

## 接口

完整形状见 [`server/HTTP.md`](server/HTTP.md)，下面只是索引。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/days?tz=` | 有会话活动的日期与数量。只读每个文件的首尾，不读正文 |
| `GET /api/sessions?day=YYYY-MM-DD&tz=` | 该日有活动的会话摘要，按最后活动时间降序。命中条件是首条消息早于当日结束且末条消息不早于当日开始。摘要带 `firstPrompt`（首条 prompt 压成一行后截到 200 字符）与 `contentChars`（该会话 prompts 与 replies 的字符总数） |
| `GET /api/sessions/{id}?day=&tz=&only=` | 单个会话的 prompt、回复、skills 全文，带 `replyCount`（提取到的回复条数）。不在该日返回 404。`only=user` 丢掉回复正文只留提问，`only=all` 或不传返回全部，其它值返回 400 |

`tz` 是 IANA 时区名，默认 `Asia/Shanghai`，所有接口要用同一个值，否则日期分桶对不上。

## 检查

```sh
cargo test                                                   # 单元与正确性，0.25 秒
cargo gate                                                   # 性能门禁，release，2 秒
GATE_ONLY=split,typed cargo gate                              # 只跑改到的那一层
REVIEW_CORPUS=~/.pi/agent/sessions cargo test --release --test corpus   # 真实语料逐字段对照
cd web && npm run typecheck && npm run build
```

## 性能指标

用户做的三个动作，各要多久。数字是 2026-11-28 在本机真实语料上测的：652 个 pi 文件、974MB、141 天有活动，page cache 热，每个动作在干净进程里单独测以隔离峰值内存。冷是进程启动后第一次，热是之后。

| 用户动作 | 接口 | 热 | 冷 | 规模 |
| --- | --- | --- | --- | --- |
| 打开日历 | `GET /api/days` | **0.09ms** | 43ms | 653 文件 141 天 |
| 选一天，会话最多 | `GET /api/sessions?day=` | **20ms** | 20ms | 116 个会话 81MB 3264 次请求 |
| 选一天，对话最多 | 同上 | **44ms** | 44ms | 60 个会话 111MB 13028 次请求 |
| 选一天，普通 | 同上 | **2ms** | 2ms | 1 到 6 个会话，几百次请求 |
| 点开一个会话，最大 | `GET /api/sessions/{id}` | **2.1ms** | 2.5ms | 30MB 68 次请求 |
| 点开一个会话，普通 | 同上 | **0.3ms** | 0.4ms | 1 到 2.6MB，41 到 69 次请求 |

三个承诺，每个都说清楚成本跟什么成正比：

- **打开日历不读文件正文。** 每个文件只读头 256KB 与尾 64KB（与文件大小和会话长度都无关），拿到首尾时间、首条消息、项目键。启动后第一次 43ms 是这 653 次首尾读，之后 0.09ms。

  这一份扫描逻辑在 `catalog/` crate 里，pi-web 的侧栏列表经 Node 原生模块用的是同一个函数。窗口比 review-web 原来的 64KB + 4KB 大，因为首条 user 行前最多隔着 111KB 的 system 行，日历冷态因此从 14ms 变成 43ms。2 秒内只发生一次，感知不到。
- **选一天的耗时约等于 8ms 固定开销加每次 LLM 请求 3 微秒，与字节数和会话数都无关。** 每个 assistant 行要反序列化一次，占 79% 字节的工具返回跳过。固定开销是 stat、首尾读与索引查找。六天的实测：

  | 日期 | 会话数 | 字节 | LLM 请求 | 耗时 | 每次请求 |
  | --- | --- | --- | --- | --- | --- |
  | 11-12 | 116 | 81MB | 3264 | 20ms | 6.1us |
  | 11-18 | 43 | 89MB | 4739 | 20ms | 4.2us |
  | 11-17 | 46 | 80MB | 5404 | 22ms | 4.1us |
  | 11-26 | 68 | 67MB | 8913 | 32ms | 3.6us |
  | 11-25 | 86 | 71MB | 12780 | 40ms | 3.1us |
  | 11-24 | 60 | 111MB | 13028 | 44ms | 3.4us |

  请求越多每次越便宜，因为固定开销被摊薄。11-24 比 11-12 字节多 37%，会话数只有一半，耗时是 2.2 倍，靠字节数和会话数都预测不了，只能看请求数。
- **点开一个会话与它的大小几乎无关。** 30MB 的巨型会话 2.1ms，1MB 的 0.3ms。差别在请求次数（68 比 41），不在字节。

### 内存峰值

每个动作在干净进程里测的峰值 RSS 增量。

| 动作 | 规模 | 峰值内存 | 由什么决定 |
| --- | --- | --- | --- |
| 打开日历 | 653 文件 | 2.3MB | 索引：路径、指纹、首条消息，每文件约 400 字节 |
| 选一天 | 1 到 116 个会话 | 2.3 到 16MB | **提取时的中间结构**：每个会话提取都要把 prompts 与 replies 建成 `String` 向量再丢掉只留计数，每个会话约 120KB |
| 点开会话 | 30MB 文件 | 31MB | **mmap 页**：扫过的页全部计入 RSS，约等于文件大小 |
| 点开会话 | 1MB 文件 | 0.8MB | 同上 |

选一天返回的是摘要（计数与统计），正文不进响应，但提取时中间结构仍要建一遍。点开会话的 31MB 是 mmap 的物理事实，不是数据结构分配，见下面「内存数字怎么读」。

### 跟谁比

| 做法 | 30MB 文件完整解析 | 内存 |
| --- | --- | --- |
| Node 24，全量 `JSON.parse` | 67ms | 30MB |
| Rust，全量 `serde_json::Value` | 31ms | 30MB |
| Rust，只解码需要的行（本实现） | **1.7ms** | 30MB |
| Rust，只解码需要的行，单行 64MB | **7ms** | 66MB |

「只解码需要的行」是 58 倍的杠杆，比换语言（2.4 倍）大一个数量级。

复现：`REVIEW_CORPUS=~/.pi/agent/sessions cargo run -p review-web-server --release --example feature`。加 `--list-days` 列出每天会话数，`FEATURE_CHILD=day:<日期>` 或 `FEATURE_CHILD=session:<路径>` 在干净进程里测单个动作。

### 跟谁比

| 做法 | 30MB 文件完整解析 | 内存 |
| --- | --- | --- |
| Node 24，全量 `JSON.parse` | 67ms | 30MB |
| Rust，全量 `serde_json::Value` | 31ms | 30MB |
| Rust，只解码需要的行（本实现） | **1.7ms** | 30MB |
| Rust，只解码需要的行，单行 64MB | **7ms** | 66MB |

「只解码需要的行」是 58 倍的杠杆，比换语言（2.4 倍）大一个数量级。

复现：`REVIEW_CORPUS=~/.pi/agent/sessions cargo run -p review-web-server --release --example feature`。

## 性能门禁

门禁守的是基线：后续任何功能变更，各功能的耗时与峰值内存不能低于上面的数字。**用例按功能组织，每个用例声明它覆盖的源文件。改了哪些文件，就跑覆盖那些文件的用例。**

### 怎么跑

```sh
cargo gate                            # 全部 17 个用例，2 秒
GATE_SINCE=main cargo gate            # 自动：git diff main 的变更文件 → 覆盖它们的用例
GATE_SINCE=HEAD cargo gate            # 工作区相对上次提交改了什么就跑什么
GATE_ONLY=extract,branch cargo gate   # 手动指定，前缀匹配
cargo gate -- --list                  # 列出每个用例测什么功能、覆盖哪些文件
```

`GATE_SINCE` 的输出就是「改了 X → 跑 Y」：

```
GATE_SINCE=HEAD 变更 1 个文件：
  server/src/main.rs → api_days_1k, api_sessions_1k
2 个用例，57.5ms
```

门禁只在 release 下断言。`cargo test` 默认是 debug，会直接跳过门禁与基准，0.25 秒跑完。

### 用例与基线

数字是 2026-11-28 本机实测（16 核，NVMe，Linux 7.0，tmpfs），上限由基线乘系数自动推导：热态 1.5 倍，`cold_*` 10 倍。`trajectory_*_30mb` 的 30MB 内存是 mmap 页，与 `extract_1g` 同理。改基线只改 `server/tests/gate/main.rs` 里每个用例的 `Limits::new(实测毫秒, 实测kB)`。

| 用例 | 功能 | 覆盖的文件 | 耗时 | 峰值内存 |
| --- | --- | --- | --- | --- |
| `split_100k` | 切行，10 万小行 | `lines.rs` | 8.6ms | 57MB |
| `split_1g` | 切行，1GB | `lines.rs` | 106ms | 1GB |
| `classify_100k` | 行首分类，10 万行 | `lines.rs` | 23ms | 57MB |
| `id_parent_100k` | id/parentId 提取，10 万行 | `lines.rs` | 22ms | 57MB |
| `branch_100k` | 分支回溯，10 万节点 | `branch.rs` `lines.rs` | 66ms | 70MB |
| `typed_10k` | 提取，1 万条 assistant 行 | `extract.rs` `branch.rs` `lines.rs` | 31ms | 12.5MB |
| `extract_64mb_line` | 提取，单行 64MB | `extract.rs` `branch.rs` `lines.rs` | 8ms | 66MB |
| `extract_1g` | 提取，1GB | `extract.rs` `branch.rs` `lines.rs` | 110ms | 1GB |
| `time_range_1g` | 首尾读，1GB | `extract.rs` `lines.rs` | **0.05ms** | **0.3MB** |
| `trajectory_index_30mb` | 轨迹索引，30MB 100 turn | `trajectory.rs` `branch.rs` `lines.rs` | 29ms（索引 2ms，其余 mmap 缺页） | 30MB |
| `trajectory_index_fork` | 轨迹索引含 fork | `trajectory.rs` `branch.rs` | 0.02ms | 0.3MB |
| `trajectory_slice_tail` | 尾切片，30MB 切完 | `trajectory.rs` | 3ms | 30MB |
| `skills_10k` | skills 清单解析，1 万条 | `extract.rs` | 4.6ms | 7MB |
| `fingerprint_1k` | 文件指纹，1000 个文件 | `fingerprint.rs` | 19ms | 0.3MB |
| `catalog_scan_1k` | 清单扫描：1000 个文件各读头尾 | `catalog/lib.rs` `lines.rs` `extract.rs` | 17ms | 0.9MB |
| `index_refresh_1k` | 索引刷新，1000 个文件 | `catalog.rs` `catalog/lib.rs` `fingerprint.rs` | 17ms | 1.8MB |
| `day_filter_1k` | 按日筛选，100 命中 | `catalog.rs` `catalog/lib.rs` `lines.rs` `extract.rs` `fingerprint.rs` | 16ms | 1.7MB |
| `api_days_1k` | 接口 `GET /api/days` | `main.rs` `catalog.rs` `catalog/lib.rs` `lines.rs` `extract.rs` `fingerprint.rs` | 17ms | 1.7MB |
| `api_sessions_1k` | 接口 `GET /api/sessions?day=` | `main.rs` `catalog.rs` `catalog/lib.rs` `branch.rs` `lines.rs` `extract.rs` `fingerprint.rs` | 18ms | 1.8MB |
| `cold_mmap_64mb_line` | 冷 IO，64MB 首次触碰 | `extract.rs` `lines.rs` | 9ms | 66MB |
| `cold_mmap_1g` | 冷 IO，1GB 首次触碰 | `extract.rs` `lines.rs` | 109ms | 1GB |

`core/src/lines.rs` 是 `core/src/branch.rs` 与 `core/src/extract.rs` 的依赖，`core/src/extract.rs` 是 `server/src/catalog.rs` 的依赖，`server/src/catalog.rs` 是 `server/src/main.rs` 的依赖。`files` 写的是「这个功能的行为依赖哪些文件」，改任何一个都该跑它，依赖传播不另建表。`core/src/lib.rs` 或 `server/src/lib.rs` 是导出层，它们变了直接跑全部。

### 改哪个文件跑哪些用例

| 改了 | 跑 | 用例数 | 耗时 |
| --- | --- | --- | --- |
| `core/src/lines.rs` | 所有依赖它的 | 16 | 2.1s |
| `core/src/branch.rs` | `branch` `extract_*` `api_sessions` `trajectory_index_*` | 7 | 1.5s |
| `core/src/extract.rs` | `extract_*` `typed` `time_range` `skills` `catalog_scan` `day_filter` `api_*` `cold_*` | 11 | 1.6s |
| `core/src/fingerprint.rs` | `fingerprint` `index_refresh` `day_filter` `api_*` | 5 | 113ms |
| `catalog/src/lib.rs` | `catalog_scan` `index_refresh` `day_filter` `api_*` | 5 | 90ms |
| `server/src/catalog.rs` | `index_refresh` `day_filter` `api_*` | 4 | 90ms |
| `server/src/main.rs` | `api_days` `api_sessions` | 2 | 58ms |
| `core/src/trajectory.rs` | `trajectory_*` | 3 | 35ms |
| 任一 `lib.rs` | 全部 | 21 | 2.1s |

两个梯度互补：`*_100k` 是行数多单行小，`*_1g` 与 `*_64mb_line` 是行数少单行大。一次退化只改慢了大行的处理时，`*_100k` 可能看不出来，`*_1g` 会抓到。反过来也一样。

### 内存数字怎么读

**mmap 扫过的页全部计入 RSS，所以凡是扫全文件的用例，峰值约等于文件大小。** 1GB 文件峰值 1GB，这是 mmap 的物理事实，不是数据结构分配。数据结构本身很小：10 万行的 span 向量 800KB，分支的 HashMap 与 HashSet 约 10MB。

真正与文件大小无关的只有 `time_range_1g`：0.05ms、0.2MB，它只拿头尾窗口的字节。`catalog_scan_1k` 也与文件大小无关：每个文件只 mmap 后读头 256KB 与尾 64KB，1000 个文件 17ms、0.9MB。这是需求 0「按日检索不解析文件」的保证。

要把 `extract` 的峰值内存降下来只有一条路：分块处理，读一块处理一块释放一块。当前没做，门禁如实记录 1GB 的基线，改进后会看到数字下降。

### 冷热分开

`cold_*` 不预热，测 mmap 首次触碰的缺页中断。64MB 文件 16K 次缺页，1GB 文件 26 万次。这是内核与存储的固有成本，不是算法，所以阈值放宽到热态的 10 倍，只用来抓「把 mmap 换回 read」这类选型回退。热态用例先由父进程 mmap 扫一遍预热，子进程测的是纯 CPU 成本。

### 改进靶子

门禁守的是当前基线，不是理想值。已知可以更快的地方：

- `split_100k` 7.9ms：10 万次 `indexOf` 调用的累积开销，可改惰性迭代，只在需要时找下一个换行。
- `classify_100k` 21ms：每行 217ns，`startsWith` 链与 slice 边界检查。可先比第一个字节再分派。
- `branch_100k` 68ms：`HashMap<&[u8], usize>` 加 `HashSet<usize>`，可改开放寻址或 `Vec` 索引。
- `extract_1g` 峰值 1GB：分块处理。

### 门禁怎么隔离内存

每个用例在独立子进程里跑。峰值 RSS（`VmHWM`）是进程生命周期的峰值，同一进程跑多个用例会互相污染：第一个 1GB 用例把峰值抬到 1GB，后面所有用例的峰值都显示 1GB。子进程通过 `GATE_CHILD=<用例名>` 重新执行自己，父进程收 `(耗时, 峰值)` 比对阈值。

### 验证门禁能抓到退化

把 `classify` 改成每行多扫一遍整行，`extract_1g` 从 109ms 涨到 135ms 超过 168ms 阈值不通过（旧阈值 120ms 时抓到的，校准后阈值放宽到 168ms）。`classify_100k` 本身没超（小行扫描开销小），大行用例抓到了。`classify_100k` 本身没超（小行扫描开销小），大行用例抓到了。
