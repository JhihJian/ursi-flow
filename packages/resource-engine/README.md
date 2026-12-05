# `@ursi/resource-engine`

独立、性能敏感的 Rust 资源管理库，通过本机系统调用与 SSH 多路复用二进制通道提供统一的目录、文件、命令执行、终端与目录监听能力。只对接操作系统；Git、SQLite 查询等应用能力在 `packages/git`、`packages/sqlite-query`，经本库的 `exec` 实现。

## 目录结构

- `core/`（`ursi-resource-core`）：协议帧、多路复用器（`MuxClient` / `serve_stdio`）、路径安全校验、本机实现（`local`）、SSH 会话（`SshHub`）与统一 `ResourceEngine`
- `agent/`（`ursi-agent`）：远端无状态 stdio 代理二进制（`--version` / `--stdio`），复用 `core` 的本机实现
- `napi/`（`ursi-resource-napi`）：`napi-rs` 原生绑定，编译为 `native/ursi-resource.<platform>.node`
- `ts/index.ts`：TypeScript 封装与 `@ursi/location` 适配层，所有方法以位置 URI 为入口
- `test/`：TS 封装层的契约测试与可选设备 PTY E2E 测试
- `bench/bench.ts`：性能基准（本机位置），改动前后对照用
- `scripts/build.sh`：构建 `.node` 扩展与当前平台 `ursi-agent`，并按需从 Release 下载缺失的跨平台 `ursi-agent` 产物（可通过 `URSI_AGENT_AUTO_DOWNLOAD=0` 关闭、`URSI_AGENT_RELEASE_BASE_URL` 覆盖地址）

## 一个能力只写一次

每个能力在三层各出现一次，没有逐层转换的样板：

1. `core/src/protocol.rs` 的 `Request` 变体定义它的参数
2. `core/src/local.rs` 的 `dispatch_sync` / `dispatch` 把变体分派到本机实现
3. `napi/src/lib.rs` 的 `build_request` 把 JS 传来的 `{ op, ...args }` 装成变体

DTO（`core/src/types.rs`）同时是 bincode 帧的编码形状与 N-API 返回给 JS 的 JSON 形状，`camelCase` 由 serde 决定。新增一个能力只需在这三处各加一行。

## 构建与测试

```sh
cd packages/resource-engine
cargo test --workspace   # Rust 侧
npm test                  # TS 封装层
npm run test:e2e:device   # 可选：当前设备本机资源 E2E
node --experimental-strip-types bench/bench.ts   # 性能基准
bash scripts/build.sh     # .node 扩展与各平台 ursi-agent
```

本机 E2E 不会被 `npm test` 自动执行。设备 E2E 只使用真实原生模块，验证本机或 SSH agent 上 PTY 的输入、输出、resize、退出和进程清理。文件、命令与目录监听能力由普通契约测试覆盖。配置 `URSI_E2E_REMOTE_DEVICE` 后会额外执行真实 SSH E2E；`URSI_E2E_REMOTE_SSH_ARGS` 是 JSON 字符串数组，需包含目标主机名，例如：

```sh
URSI_E2E_REMOTE_DEVICE=localhost \
URSI_E2E_REMOTE_SSH_ARGS='["localhost","-o","BatchMode=yes"]' \
npm run test:e2e:device
```

改协议（`core/src/protocol.rs`）后必须重跑 `build.sh` 并重新发布各平台 `ursi-agent`：对端 agent 与本机 `.node` 的指纹不一致时，引擎会自动上传替换，但 `native/` 里得先有对应平台的产物。

指纹由 `core/build.rs` 对「进 agent 产物的源码」按「相对 `core/` 的路径加内容」算出，同一份源码在任何目录下构建都得到同一个值。指纹同时编进 `ursi-agent` 与 `.node`，两者必须出自同一次 `build.sh`。`ursi-agent` 必须是 musl 静态版（`build.sh` 已按此产出）：对端 glibc 可能低于本机，动态链接版在对端起不来。
