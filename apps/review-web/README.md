# review-web

按日回看 pi agent 会话记录的独立 Web 应用。选一天，看那天有哪些会话、每个会话问了什么答了什么、用了哪些 skills、平均上下文多长、延迟多少、花了多少 token。

Rust 实现，严格性能优先。会话文件是事实，本应用只读不写，索引只在进程内存里。

## 目录

- `core/`：`review-core`，纯函数 crate。指纹、首尾读、切行、按行首分派、分支选择、typed 反序列化。不打开文件、不建索引、不知道 HTTP。
- `server/`：`review-web-server`，axum 服务。目录遍历、内存索引、三个只读接口、静态托管。
- `web/`：React 页面。三栏：日期、会话列表、详情。
- `SPEC.md`：功能与验收。`docs/design/review-web/DAY-EXTRACT.md`：设计取舍与实测记录。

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

## 配置

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8097` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `REVIEW_SESSIONS` | `~/.pi/agent/sessions` | pi 会话根目录 |
| `REVIEW_WEB_STATIC_DIR` | `web/dist` | 前端静态目录 |
| `REVIEW_WEB_API` | `http://127.0.0.1:8097` | 仅 vite dev 代理用 |

## 接口

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/days?tz=` | 有会话活动的日期与数量。只读每个文件的首尾，不读正文 |
| `GET /api/sessions?day=YYYY-MM-DD&tz=` | 该日有活动的会话摘要，按最后活动时间降序。命中条件是首条消息早于当日结束且末条消息不早于当日开始 |
| `GET /api/sessions/{id}?day=&tz=` | 单个会话的 prompt、回复、skills 全文。不在该日返回 404 |

`tz` 是 IANA 时区名，默认 `Asia/Shanghai`。

## 检查

```sh
cargo test                                                   # 单元与正确性，0.25 秒
cargo gate                                                   # 性能门禁，release，2 秒
GATE_ONLY=split,typed cargo gate                              # 只跑改到的那一层
REVIEW_CORPUS=~/.pi/agent/sessions cargo test --release --test corpus   # 真实语料逐字段对照
cd web && npm run typecheck && npm run build
```

## 性能门禁

门禁守的是基线：后续任何功能变更，各层的耗时与峰值内存不能低于下面的数字。用例按层拆开，改哪一层跑哪一层，`GATE_ONLY` 前缀匹配。

### 怎么跑

```sh
cargo gate                       # 全部 11 个用例，2 秒
GATE_ONLY=split cargo gate       # 只跑切行
cargo gate                        # 拖慢了日常测试，所以默认 cargo test 不跑它
```

门禁只在 release 下断言。`cargo test` 默认是 debug，会直接跳过门禁与基准，0.25 秒跑完。

### 用例与基线

数字是 2026-11-28 本机实测（16 核，NVMe，Linux 7.0，tmpfs），阈值是实测乘 1.5。

| 用例 | 测什么 | 文件 | 耗时 | 峰值内存 | 耗时上限 | 内存上限 |
| --- | --- | --- | --- | --- | --- | --- |
| `split_100k` | memchr 切行 | 10 万行 33MB | 7.9ms | 57MB | 14ms | 90MB |
| `classify_100k` | 行首 256 字节分类 | 10 万行 33MB | 22ms | 57MB | 36ms | 90MB |
| `branch_100k` | 10 万节点分支回溯 | 10 万行 33MB | 68ms | 70MB | 108ms | 108MB |
| `typed_10k` | serde typed 反序列化 | 1 万条 assistant | 32ms | 12.5MB | 51ms | 19.5MB |
| `time_range_1g` | 首尾读 | 1GB | **0.05ms** | **0.3MB** | 2ms | 375kB |
| `extract_64mb_line` | 单行 64MB 的提取 | 64MB | 7ms | 66MB | 14ms | 102MB |
| `split_1g` | 切 1GB | 1GB | 101ms | 1GB | 165ms | 1.5GB |
| `extract_1g` | 提取 1GB | 1GB | 105ms | 1GB | 168ms | 1.5GB |
| `cold_mmap_64mb_line` | 不预热，mmap 首次触碰 | 64MB | 9ms | 66MB | 90ms | 680MB |
| `cold_mmap_1g` | 不预热，mmap 首次触碰 | 1GB | 104ms | 1GB | 1s | 10GB |
| `fingerprint_1k` | 1000 个文件的 stat 加末 4KB 哈希 | 1000 个小文件 | 19ms | 0.3MB | 33ms | 480kB |

上限由代码里的基线乘系数自动推导：热态 1.5 倍，`cold_*` 10 倍。改基线只改 `core/tests/gate/main.rs` 里每个用例的 `Limits::new(实测毫秒, 实测kB)`。

两个梯度互补：`*_100k` 是行数多单行小，`*_1g` 与 `*_64mb_line` 是行数少单行大。一次退化只改慢了大行的处理时，`*_100k` 可能看不出来，`*_1g` 会抓到。反过来也一样。

### 内存数字怎么读

**mmap 扫过的页全部计入 RSS，所以凡是扫全文件的用例，峰值约等于文件大小。** 1GB 文件峰值 1GB，这是 mmap 的物理事实，不是数据结构分配。数据结构本身很小：10 万行的 span 向量 800KB，分支的 HashMap 与 HashSet 约 10MB。

真正与文件大小无关的只有 `time_range_1g`：0.05ms、0.2MB，因为它只读头 64KB 与尾 4KB。这是需求 0「按日检索不解析文件」的保证。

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

把 `classify` 改成每行多扫一遍整行，`extract_1g` 从 109ms 涨到 135ms 超过 120ms 阈值，不通过。`classify_100k` 本身没超（小行扫描开销小），大行用例抓到了。
