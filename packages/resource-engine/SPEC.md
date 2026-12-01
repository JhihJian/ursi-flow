# `@ursi/resource-engine` 资源引擎

## 定位与边界

`packages/resource-engine` 是跨模块复用的性能敏感资源访问库（Rust 实现 + N-API 绑定 + 对端 `ursi-agent`），负责本机与 SSH 远程设备的文件系统操作、Git 只读视图与管理动作，以及受控目录命令执行。

- 本机与远程使用同一套领域模型与安全校验，调用方只传位置与操作参数。
- 设备注册表与目录清单不属于本包（仍由 `fs-web` 持有）；SSH 参数通过注入的 `fetchSshArgs` 获取。
- **它是模块访问系统级能力的唯一入口。** 文件、进程、终端、目录监听一律是「位置 URI 加本包的方法」，模块不直接调 fs、exec、pty，不自己建 SSH 连接，不在代码里区分本机与远程。约束见根 `AGENTS.md`。

## 核心能力

### 0. 一个能力只写一次

- 每个能力在 `protocol.rs`（`Request` 变体）、`local.rs`（分派到本机实现）、`napi/lib.rs`（JS 的 `{ op, ...args }` 装成变体）各出现一行，没有逐层转换的样板。DTO 同时是 bincode 帧与 JS JSON 的形状。
- 本机文件操作走 N-API **同步入口**（`callSync`）：文件操作本身只有几微秒，异步调度的固定开销比操作还大。git、exec、目录打包与 `list` 走异步入口，既保留并发并行度也不占 JS 主线程。远程位置一律异步。
- 根目录的 realpath 在进程内缓存，命中时只 `stat` 一次验证 inode 没变；目录被删了重建或换成符号链接，inode 不同，缓存自动失效。

### 1. 二进制帧多路复用（SSH `--stdio` 通道）

- 传输层优先通过系统 OpenSSH（`ssh -T -o BatchMode=yes -o LogLevel=ERROR`）建立全双工二进制管道，复用 `~/.ssh/config`、跳板机、ssh-agent 与私钥配置，无需远端开放额外 TCP 端口。
- 帧头固定 10 字节（`stream_id: u32 | kind: u8 | flags: u8 | len: u32`），负载采用 `bincode` 二进制编码（原始字节直传，无 base64 膨胀）。
- 每台设备单飞建连并复用长连接，支持并发请求乱序返回与 `Cancel` 帧取消。
- 首次连接远端时自动探测 `~/.local/share/ursi/bin/ursi-agent --version`；缺失或版本不匹配时通过同一条 SSH 管道流式上传并原子替换对应平台产物后 `exec ursi-agent --stdio`。若本机 `native/` 目录缺少远端平台对应的 `ursi-agent.<os>-<arch>`，构建期（`build.sh`）与运行期（`SshHub`）均按需从 `URSI_AGENT_RELEASE_BASE_URL`（默认 GitHub Release）下载并缓存到 `native/`（可通过 `URSI_AGENT_AUTO_DOWNLOAD=0` 关闭）。

### 2. 安全边界（本机与远端对等）

三组能力的约束不同，这是理解本包的关键：

- **文件与观测**（`browse` `list` `read` `write` `watch` `sqliteQuery` …）：参数是「根 + 根内段」。所有路径段以 `segments: string[]` 传递，逐段拒绝 `.`、`..`、`/`、`\`、NUL、控制字符及超 255 字符；每次操作先对 `root` 与目标做 `canonicalize`（`realpath`），校验目标仍在规范 `root` 之内，符号链接跳出返回 `403 path_outside_root`。根是安全边界，调用方必须是已经确定好的目录。
- **进程**（`exec` `openPty`）：参数是「工作目录」，只要求是已存在的目录，不做越界校验。进程的 cwd 是一个位置，不是「某根下的文件」。命令不加登录 shell 包装，环境由调用方决定。
- **home 简写**：`~` 的展开只在执行的那台机器上有意义。本机位置的 `~` 在解析时按本机 `HOME` 展开；远程位置 `ssh://<设备>/~` 原样送到对端，由对端 `ursi-agent` 按对端 `HOME` 展开。这是远程 home 能被正确解析的唯一地方，pi-web、agy-web 解析远程 home 都依赖它。

### 3. 错误契约

错误统一映射为 `{ code, status, message }`，与 `fs-web` `ApiError` 对齐：

- `bad_request` (400)、`not_found` (404)、`not_dir` (400)、`path_outside_root` (403)
- `exists` (409)、`conflict` (409)、`too_large` (413)、`binary` (415)
- `git_unavailable` (503)、`ssh_unavailable` (503)、`device_not_found` (404)、`io` (403/500)

## 能力接口

所有方法以位置 URI 为入口，本机 `file:///abs/path`、远程 `ssh://<设备>/abs/path`，调用方不区分两者。

- **位置**：`realize(uri)` 规范化位置；`ping(device)` 探测一台已登记设备，收设备名而非 URI，因为探测的对象是机器而不是目录。
- **文件**：`browse`、`createDir`、`list`、`read`、`download`、`write`、`stat`、`mkdir`、`rename`、`delete`，参数是 `root + segments`。
- **进程**：`exec(cwdUri, command, args?, timeoutMs?)`、`openPty(cwdUri, options, onEvent)`，`cwdUri` 必须是已存在的目录。
- **观测**：`watch(rootUri, segments, recursive, onEvent)`、`watchDirFiles(rootUri, segments, suffix, onDelta)`、`sqliteQuery(rootUri, segments, sql, params?)`（`SQLITE_OPEN_READ_ONLY` + `query_only = true`）。
- **Git**：`engine.git.status / branches / push / pull / diff / stage / unstage / commit`，类型由子出口 `@ursi/resource-engine/git` 导出。单独一个子出口是为了让「谁依赖 Git」在 import 图里可见：仓库里只有 fs-web 用它。

`openPty` 基于 `portable-pty`，支持实时 `write`、`resize` 与 `exit` 事件；`watch` 基于 `notify`，通过 `Cancel` 帧关闭。远程 Git 只读（`status` `branches` `diff`），写操作返回 `git_unavailable`。
