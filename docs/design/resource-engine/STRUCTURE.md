# resource-engine 代码结构（次级文档）

验收契约见 [SPEC.md](../../../packages/resource-engine/SPEC.md)，测试落地见 [IMPLEMENTATION.md](IMPLEMENTATION.md)。本文只说明代码怎么组织、模块之间怎么连。

## 总览

三个 Rust crate 加一层 TypeScript。所有逻辑都在 `core`，`agent` 和 `napi` 只是它的两个壳，彼此不依赖。

```
packages/resource-engine（共 4344 行源码，不含 build.rs）
├─ core/    库：协议、本机实现、SSH 复用、路径安全（2928 行）
├─ agent/   二进制 ursi-agent：远端入口（23 行）
├─ napi/    动态库 .node：Node 绑定（467 行）
├─ ts/      对外 API：URI 解析、加载 .node（391 行）
├─ test/    TS 封装层契约测试（269 行）
├─ bench/   本机性能基准脚本（76 行）
├─ scripts/ 原生与跨平台构建脚本 build.sh（90 行）
└─ native/  构建产物：.node 与各平台 ursi-agent（不入库）
```

## 调用链

```mermaid
flowchart TD
    JS["JS 模块<br/>fs-web / pi-web / agy-web"]
    TS["ts/index.ts<br/>用 @ursi/location 解析 URI<br/>得到 target + op"]
    NAPI["napi/lib.rs<br/>转成 ResourceTarget + Request<br/>结果以 JSON 返回"]
    ENG{"core::ResourceEngine<br/>按 target.device 分流"}
    LOCAL["local/ (mod.rs 分派)"]
    GUARD["path_guard.rs"]
    SYS["fs / exec / pty / watch"]
    HUB["ssh.rs SshHub"]
    MUX["mux.rs MuxClient"]
    AGENT["ursi-agent<br/>agent/main.rs"]
    SERVE["mux.rs serve_stdio"]
    LOCAL2["local/<br/>同一份本机实现"]

    JS -->|"engine.read('ssh://dev/x')"| TS --> NAPI --> ENG
    ENG -->|本机| LOCAL --> GUARD --> SYS
    ENG -->|远程| HUB --> MUX
    MUX -->|"ssh -T ... ursi-agent --stdio<br/>每设备一条长连接"| AGENT
    AGENT --> SERVE --> LOCAL2
```

## 各部分职责

### core（2928 行）

| 文件 | 行数 | 职责 |
| ---- | ---: | ---- |
| `lib.rs` | 298 | `ResourceEngine`：本机与远程分流点 `endpoint()`（`dispatch_sync` / `dispatch` / `stream` / `ping` / `shutdown`），以及核心 roundtrip 测试 |
| `ssh.rs` | 486 | `SshHub`：起 ssh 进程、探测版本、上传自举、按需下载二进制、按设备缓存连接 |
| `mux.rs` | 369 | 帧多路复用：控制端 `MuxClient` 与对端 `serve_stdio`，支持乱序响应与取消 |
| `protocol.rs` | 231 | 帧格式（10 字节帧头、`FrameKind`）与 `Request` / `Response` 枚举、JSON 转换 |
| `path_guard.rs` | 187 | 路径段校验、realpath、根内约束、根目录缓存、`~` 展开 |
| `types.rs` | 183 | DTO、流事件/句柄、握手信息与 `ResourceTarget`，同时是 bincode 帧与 JS JSON 的形状 |
| `error.rs` | 70 | `ResourceError` 与错误码 |
| `local/mod.rs` | 125 | 本机/agent 统一分派（`dispatch_sync` / `dispatch` / `open_stream` 与 `LocalStream`） |
| `local/files.rs` | 282 | 文件与目录操作（含并发写冲突校验与目录打包下载） |
| `local/process.rs` | 590 | 一次性命令 `exec`、交互式 PTY（`open_pty`）与管道流式进程（`open_spawn`） |
| `local/watch.rs` | 207 | 目录变更监听与按后缀名增量文件内容监听 |
| `build.rs` | — | 构建时生成源码哈希，作为 `AGENT_FINGERPRINT` |

### agent（23 行）

`agent/src/main.rs`：只处理 `--version`（输出 `ursi-agent <指纹>`）与 `--stdio`（调用 `serve_stdio`）。

### napi（467 行）

`napi/src/lib.rs`：每个方法只做三件事——JS 对象转 `ResourceTarget`、构造 `Request`、`Response` 序列化成 JSON（本机读文件 `readSync` 走 Buffer 直传；流式能力通过回调桥接）。错误以 `URSI_RES_ERR:<code>:<status>:<message>` 抛出，由 TS 层还原。

### ts（391 行）

`ts/index.ts`：解析位置 URI（`@ursi/location`），加载 `native/ursi-resource.<平台>.node`，暴露 `ResourceEngine`（文件、进程、监听、位置与生命周期方法）。

### 测试、基准与构建（435 行）

- `test/wrapper.test.ts`（269 行）：TS 封装层契约测试（cwd 语义、`~` 展开、无应用语义、SSH 建连失败无僵尸进程）。
- `bench/bench.ts`（76 行）：本机操作与并发基准测试。
- `scripts/build.sh`（90 行）：编译本地 `.node` 与跨平台 `ursi-agent` 二进制。

## 依赖方向

```mermaid
flowchart LR
    agent --> core
    napi --> core
    ts -->|运行时加载 .node| napi
    ts -->|URI 解析| location["@ursi/location"]
```

`core` 内部：

```mermaid
flowchart LR
    lib["lib.rs"] --> local["local/"]
    lib --> ssh["ssh.rs"]
    lib --> mux["mux.rs"]
    ssh --> mux
    mux -->|对端分派| local
    local --> guard["path_guard.rs"]
    local --> common
    mux --> common
    ssh --> common
    common["protocol.rs / types.rs / error.rs<br/>共用定义"]
```

## 关键设计点

- **远端复用本机代码。** `serve_stdio` 读一帧 `Request` 后直接调 `local::dispatch` 或 `local::open_stream`，远端没有独立实现，所以两边行为一致。
- **`ssh.rs` 与 `mux.rs` 分工。** `ssh.rs` 管怎么建管道，`mux.rs` 管管道建好后怎么跑请求。`mux.rs` 不关心管道来源，所以 `core` 与 `agent` 都能用它。
- **三类入口。** `dispatch_sync` 用于本机纯同步文件操作；`dispatch` 是一次请求一次响应；`stream` 用于 PTY、`spawn` 与 watch，返回事件接收端、写回端与取消函数。远程一律异步。
- **协议定义只有一处。** DTO 与 `Request` 是本机路径、远程路径和 JS 之间唯一的数据形状，没有逐层转换。
- **PTY 写端非阻塞。** master 设 `O_NONBLOCK`，读端用 `poll` 等数据，写端写不完就进有界队列并由独立线程 `poll(POLLOUT)` 排空。子进程停止读取（`Ctrl-S` / `SIGSTOP`）时不会冻住整条流的控制路径，`resize` 照常生效。Linux 的 tty 输入队列约 12 KiB 后出现 `WouldBlock`，macOS 则直接丢弃并响铃，两个平台走同一条代码。

## 新增一个能力

1. `core/src/protocol.rs`：加 `Request`（与需要时的 `Response`）变体。
2. `core/src/local/`：在对应子模块写实现，并在 `local/mod.rs` 的 `dispatch` / `dispatch_sync` / `open_stream` 中分派；同步、异步、流式要在 `is_async` / `is_stream` 里归类。
3. `napi/src/lib.rs`：加一行装配。
4. `ts/index.ts`：加对外方法。
5. 同步 `SPEC.md` 的能力接口。

远端无需额外改动，`serve_stdio` 会自动分派到 `local/mod.rs`。

## 实现细节（原 SPEC 中的实现层内容）

这些是实现选择，不属于验收契约，可以随实现调整。

- **一个能力只写一次。** 每个能力在 `protocol.rs`、`local/mod.rs`、`napi/lib.rs` 各出现一行，没有逐层转换。
- **同步与异步入口。** 本机文件操作走 N-API 同步入口 `callSync`，因为操作只要几微秒，异步调度的开销反而更大。exec、目录打包与 `list` 走异步入口，不占 JS 主线程。远程一律异步。
- **根目录缓存。** 根的 realpath 在进程内缓存，命中时只 `stat` 一次验证 inode，目录被删后重建或换成符号链接，缓存自动失效。
- **帧格式。** 帧头固定 10 字节：`stream_id:u32 | kind:u8 | flags:u8 | len:u32`；负载为 `bincode`，原始字节直传；单帧上限 32 MiB。
- **传输。** 系统 `ssh -T -o BatchMode=yes -o LogLevel=ERROR`，每台设备单飞建连并复用长连接，支持乱序响应与 `Cancel` 帧。
- **自举。** 探测 `~/.local/share/ursi/bin/ursi-agent --version`，缺失或指纹不符时经同一条管道上传并原子替换，再 `exec ursi-agent --stdio`。
- **二进制来源。** 本机 `native/` 缺少对应平台的 `ursi-agent.<os>-<arch>` 时，构建期与运行期按需从 `URSI_AGENT_RELEASE_BASE_URL`（默认 GitHub Release）下载并缓存；`URSI_AGENT_AUTO_DOWNLOAD=0` 关闭。
- **PTY 与 watch。** 分别基于 `portable-pty` 与 `notify`，watch 通过 `Cancel` 帧关闭。

## 接口清单（精确名称）

[SPEC.md](../../../packages/resource-engine/SPEC.md) 用抽象语言描述能力，这里给出 `ts/index.ts` 对外暴露的真实方法名（统一接收位置 URI：`file:///abs/path` 或 `ssh://<设备>/abs/path`，`~` 在执行的那台机器上展开）：

- **位置与生命周期**：`resolveTargetInfo(rawOrUri)`、`realize(rawOrUri)`、`ping(device)`、`shutdown()`
- **文件与目录**（受 `path_guard` 根内安全约束，参数为 `rootUri + segments`）：
  - 导航：`browse(rawOrUri)`、`createDir(rawOrUri, name)`
  - 读写：`list(rootUri, segments)`、`read(rootUri, segments)`、`download(rootUri, segments)`、`write(rootUri, segments, content, options?)`（支持 `expectMtime` 并发冲突校验与 `overwrite`）
  - 变更：`stat(rootUri, segments)`、`mkdir(rootUri, segments)`、`rename(rootUri, segments, newName)`、`delete(rootUri, segments)`
- **进程与终端**（以已存在的 `cwdUri` 为工作目录，不加登录 shell 包装）：
  - `exec(cwdUri, command, args?, timeoutMs?)`：一次性命令执行
  - `openPty(cwdUri, options, onEvent)`：交互式终端流，支持写入、`resize` 与关闭
  - `spawn(cwdUri, options, onEvent)`：非终端管道流式命令，分离 stdout/stderr，支持写入/关闭 stdin、`kill` 进程组与超时清理
- **监听**：
  - `watch(rootUri, segments, recursive, onEvent)`：目录增删改事件监听
  - `watchDirFiles(rootUri, segments, suffix, onDelta)`：指定后缀文件的增量内容变更推送（`upserts` / `removes`）

## 应用层（不在引擎内）

引擎只对接操作系统。Git、SQLite 查询是应用能力，拆成两个纯 TS 包，各自只声明需要的 `exec` 函数类型，由组合根（当前是 fs-web 与 agy-web 的服务端）把引擎的 `exec` 注入进去。引擎与它们互不 import。

```mermaid
flowchart LR
    G["@ursi/git<br/>packages/git"] -->|"exec(cwd, 'sh', ['-c', …, 'git', …])"| EX
    Q["@ursi/sqlite-query<br/>packages/sqlite-query"] -->|"exec(root, 'sqlite3', ['-readonly','-json', …])"| EX
    EX["ResourceEngine.exec"]
    FS["fs-web server"] -->|注入 exec| G
    AGY["agy-web server"] -->|注入 exec| Q
```

- **Git**：每个方法翻译成一组 `git` 命令，经 `sh -c` 固定 `LC_ALL=C`、`GIT_TERMINAL_PROMPT=0`、`ssh -o BatchMode=yes`（引擎的 `exec` 不加环境包装）。解析（porcelain、分支树、numstat）是纯函数。路径参数在这里校验路径段，并用 `--literal-pathspecs`；符号链接越界交给 git 自己拒绝。目标机没有 `git` 返回 `git_unavailable`。
- **SQLite 查询**：`sqlite3 -readonly -json ./<相对路径> <SQL>`，只读由连接标志保证；以 `.` 开头的 SQL 会被当成 shell 点命令，所以拒绝。目标机没有 `sqlite3` 返回 `sqlite_unavailable`。返回值是行对象数组，不再有 `columns`+`rows` 与绑定参数（唯一调用方不使用）。
- **代价**：每次调用多一次进程启动；Git 状态四条命令仍并发。没有 `exec` 以外的引擎改动，所以远端代理体积更小、不再依赖 `rusqlite`。
