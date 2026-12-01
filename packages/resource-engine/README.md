# `@ursi/resource-engine`

独立、性能敏感的 Rust 资源管理库，通过本机系统调用与 SSH 多路复用二进制通道提供统一的目录、文件、Git 与命令执行能力。

## 目录结构

- `core/`（`ursi-resource-core`）：协议帧、多路复用器（`MuxClient` / `serve_stdio`）、路径安全校验、`LocalBackend`、`SshHub` 与统一 `ResourceEngine`
- `agent/`（`ursi-agent`）：远端无状态 stdio 代理二进制（`--version` / `--stdio`）
- `napi/`（`ursi-resource-napi`）：`napi-rs` 原生绑定，编译为 `native/ursi-resource.<platform>.node`
- `ts/index.ts`：TypeScript 封装与 `@ursi/location` 适配层
- `scripts/build.sh`：构建 `.node` 扩展与当前平台 `ursi-agent`，并按需从 Release 下载缺失的跨平台 `ursi-agent` 产物（可通过 `URSI_AGENT_AUTO_DOWNLOAD=0` 关闭、`URSI_AGENT_RELEASE_BASE_URL` 覆盖地址）

## 构建与测试

```sh
cd packages/resource-engine
cargo test --workspace
bash scripts/build.sh
```
