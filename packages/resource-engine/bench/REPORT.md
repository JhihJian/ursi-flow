# resource-engine 改进对照

基线：`feature/resource-engine-api` 分支 `5c2cdc5e`。基准脚本 `bench.ts`，每项 40 轮取中位数，再对 5 次独立运行取中位数。机器 16 核 Linux 7.0。

## 代码量

统计口径：非空、非注释行。

| 文件 | 基线 | 改后 | 缩减 |
|---|---:|---:|---:|
| `core/src/lib.rs` | 817 | 271 | 67% |
| `core/src/local.rs` | 1634 | 1318 | 19% |
| `core/src/mux.rs` | 598 | 444 | 26% |
| `core/src/ssh.rs` | 469 | 381 | 19% |
| `core/src/protocol.rs` | 231 | 234 | -1% |
| `core/src/types.rs` | 173 | 212 | -23% |
| `core/src/error.rs` | 92 | 66 | 28% |
| `core/src/path_guard.rs` | 158 | 150 | 5% |
| `napi/src/lib.rs` | 665 | 365 | 45% |
| `agent/src/main.rs` | 21 | 21 | 0% |
| `ts/index.ts` | 390 | 285 | 27% |
| `ts/git.ts` | 95 | 65 | 32% |
| **合计（含测试）** | **5343** | **3812** | **29%** |
| **合计（不含测试）** | **4787** | **3311** | **31%** |

二进制：`.node` 7041472 → 5657152 字节（-20%），`ursi-agent` 4849680 → 4591120 字节（-5%）。

缩减集中在样板层：`lib.rs` 的 25 个「构造 Request、match Response」方法、`napi` 的 25 个方法与 20 个 `Js*` 结构、`ts` 的逐方法转发。`types.rs` 变长是因为把分散在 napi 的 DTO 定义收拢进来并加了 `camelCase`。

## 性能

| 指标 | 基线(ms) | 改后(ms) | 提升 |
|---|---:|---:|---:|
| realize | 0.045 | 0.012 | 3.75x |
| stat (small file) | 0.030 | 0.010 | 3.00x |
| read (small) | 0.033 | 0.014 | 2.36x |
| read (256KB) | 0.321 | 0.242 | 1.33x |
| write (small) | 0.126 | 0.088 | 1.43x |
| list (root, 1003 entries) | 2.908 | 2.357 | 1.23x |
| list (empty segments) | 0.064 | 0.044 | 1.45x |
| browse | 1.704 | 0.379 | 4.50x |
| mkdir+delete | 0.101 | 0.060 | 1.68x |
| stat x50 (concurrent) | 0.393 | 0.454 | 0.87x |
| list x20 (concurrent) | 21.046 | 12.222 | 1.72x |
| exec (true) | 0.512 | 0.509 | 1.01x |
| exec (echo) x10 concurrent | 0.808 | 0.825 | 0.98x |
| git.status | 4.048 | 2.058 | 1.97x |
| git.branches | 2.144 | 1.920 | 1.12x |
| git.diff | 2.100 | 2.130 | 0.99x |
| git.status x5 concurrent | 4.252 | 3.789 | 1.12x |
| stat x100 serial | 3.712 | 0.891 | 4.17x |
| read x100 serial | 4.180 | 1.273 | 3.28x |
| realize x100 serial | 3.107 | 0.681 | 4.56x |
| **几何平均** | | | **1.82x** |

### 哪些提升来自哪里

- **单次小操作 3 到 4.5 倍**：本机走 N-API 同步入口，省掉 `spawn_blocking` 的线程调度与 `#[napi] async fn` 的跨线程回调。`realize` 的原生调用 3.2 微秒，已低于 Node 自己的 `realpathSync + statSync`（4.9 微秒）。
- **`browse` 4.5 倍**：基线对每个条目做一次 `stat` 只为判断是不是目录，改用 `DirEntry::file_type()` 直接读 `d_type`，只剩 `readdir` 的固有成本。
- **`git.status` 2 倍**：四条 git 命令全部并行，基线是「status 与 rev-parse 并行，再 numstat 与 log 并行」两阶段。
- **`list` 并发 1.7 倍**：基线每次 `list` 都 `spawn_blocking`，改后直接在 tokio 工作线程上跑。

### 哪些没法再快

- `stat`、`realize`、`read` 的下限是 `realpath`（约 3 微秒）加 `stat`（约 2 微秒），改后原生调用 3 到 6 微秒，离下限只剩 1 到 2 微秒的 N-API 边界。
- `exec` 与 `git.*` 的下限是子进程启动（`fork` 约 0.4 毫秒，`git` 自身约 1.1 毫秒），基线已经并行，没有可省的进程。
- `list` 的下限是 1003 次 `statx`（约 1.1 毫秒），Linux 没有批量 stat。
- `stat x50 concurrent` 退化 13%：同步入口在 JS 主线程串行跑，基线用 tokio 线程池并行。单次调用（fs-web 的真实模式）从 30 微秒降到 10 微秒，并发 50 个从 0.39 毫秒升到 0.45 毫秒。

## 怎么复现

```sh
cd packages/resource-engine
node --experimental-strip-types bench/bench.ts            # 打印表格
node --experimental-strip-types bench/bench.ts --json     # 便于脚本对照
```
