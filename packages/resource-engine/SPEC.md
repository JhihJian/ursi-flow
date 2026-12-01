# `@ursi/resource-engine` 资源引擎

## 定位与边界

`packages/resource-engine` 是跨模块复用的性能敏感资源访问库（Rust 实现 + N-API 绑定 + 对端 `ursi-agent`），负责本机与 SSH 远程设备的文件系统操作、Git 只读视图与管理动作，以及受控目录命令执行。

- 本机与远程使用同一套领域模型与安全校验，调用方只传位置与操作参数。
- 设备注册表与目录清单不属于本包（仍由 `fs-web` 持有）；SSH 参数通过注入的 `fetchSshArgs` 获取。

## 核心能力

### 1. 二进制帧多路复用（SSH `--stdio` 通道）

- 传输层优先通过系统 OpenSSH（`ssh -T -o BatchMode=yes -o LogLevel=ERROR`）建立全双工二进制管道，复用 `~/.ssh/config`、跳板机、ssh-agent 与私钥配置，无需远端开放额外 TCP 端口。
- 帧头固定 10 字节（`stream_id: u32 | kind: u8 | flags: u8 | len: u32`），负载采用 `bincode` 二进制编码（原始字节直传，无 base64 膨胀）。
- 每台设备单飞建连并复用长连接，支持并发请求乱序返回与 `Cancel` 帧取消。
- 首次连接远端时自动探测 `~/.local/share/ursi/bin/ursi-agent --version`；缺失或版本不匹配时通过同一条 SSH 管道流式上传并原子替换对应平台产物后 `exec ursi-agent --stdio`。若本机 `native/` 目录缺少远端平台对应的 `ursi-agent.<os>-<arch>`，构建期（`build.sh`）与运行期（`SshHub`）均按需从 `URSI_AGENT_RELEASE_BASE_URL`（默认 GitHub Release）下载并缓存到 `native/`（可通过 `URSI_AGENT_AUTO_DOWNLOAD=0` 关闭）。

### 2. 安全边界（本机与远端对等）

- 所有路径参数以 `segments: string[]` 传递，逐段拒绝 `.`、`..`、`/`、`\`、NUL、控制字符及超 255 字符。
- 每次文件/目录/Exec 操作先对 `root` 与目标做 `canonicalize`（`realpath`），并校验目标仍在规范 `root` 之内，符号链接跳出返回 `403 path_outside_root`。

### 3. 错误契约

错误统一映射为 `{ code, status, message }`，与 `fs-web` `ApiError` 对齐：

- `bad_request` (400)、`not_found` (404)、`not_dir` (400)、`path_outside_root` (403)
- `exists` (409)、`conflict` (409)、`too_large` (413)、`binary` (415)
- `git_unavailable` (503)、`ssh_unavailable` (503)、`device_not_found` (404)、`io` (403/500)

## 能力接口

- **FS**：`realize`、`browse`、`createDir`、`list`、`read`、`download`、`write`、`stat`、`mkdir`、`rename`、`delete`
- **Git**：`gitStatus`、`gitBranches`、`gitPush`、`gitPull`、`gitDiff`、`gitStage`、`gitUnstage`、`gitCommit`
- **Exec**：`exec(rootUri, segments, command, args?, timeoutMs?)`
- **SQLite 只读查询**：`sqliteQuery(rootUri, segments, sql, params?)`（`SQLITE_OPEN_READ_ONLY` + `query_only = true`）
- **流式能力（`StreamEvent` / `StreamInput` 帧多路复用）**：
  - `watch(rootUri, segments, recursive, onEvent)`：基于 `notify` 的目录/文件变更推送流，通过 `Cancel` 帧关闭。
  - `openPty(rootUri, segments, options, onEvent)`：基于 `portable-pty` 的交互式 PTY 终端流，支持实时 `write`、`resize` 与 `exit` 事件。
