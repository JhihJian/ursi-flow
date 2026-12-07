# Agy 会话心跳插件 (`agy-session-heartbeat`)

把 Antigravity CLI (`agy`) 会话的实时生命周期阶段（`phase`）、工具执行明细（`toolName` / `toolDetail`）与累计 Token 水位写进 `<agy home>/state/running-sessions/<conversationId>.json`，与 `apps/pi-web/extension/pi-session-heartbeat.ts` 的 v2 格式完全一致。

## 目录结构

```text
agy-session-heartbeat/
├── plugin.json       # Antigravity 插件清单
├── hooks.json        # 生命周期钩子配置 (SessionStart / PreInvocation / PreToolUse / PostToolUse / PostInvocation / Stop)
├── heartbeat.mjs     # 零依赖 Node 心跳落盘脚本
└── README.md
```

## 安装

### 方式一：安装到全局配置目录（推荐，对本机所有工作区生效）

```bash
mkdir -p ~/.gemini/config/plugins
cp -r /data/dev/ursi-flow/apps/agy-web/plugin/agy-session-heartbeat \
  ~/.gemini/config/plugins/agy-session-heartbeat
```

或者通过 `agy-web` 服务端接口一键安装：

```bash
curl -X POST http://127.0.0.1:8096/api/plugin/install
```

### 方式二：安装到单个项目工作区

复制到目标仓库的 `.agents/plugins/agy-session-heartbeat/` 下。

## 读写约定与事件映射

每个活跃会话对应一个 JSON 文件：

```text
~/.gemini/antigravity-cli/state/running-sessions/<conversationId>.json
```

| Antigravity Hook 事件 | 产出的 `status` | 产出的 `phase` |
| --- | --- | --- |
| `SessionStart` | `idle` | `wait` / `wait_user` (`interactionKind: 'idle'`)，并清扫同机已退出进程的残留文件 |
| `PreInvocation` | `running` | `wait` / `wait_llm`（等待模型响应） |
| `PreToolUse` | `running` | `wait` / `wait_tool`（附带 `toolName` 与参数摘要 `toolDetail`；若工具为 `ask_question` 则标记为 `wait_user`） |
| `PostToolUse` | `running` | `wait` / `wait_llm`（工具执行完毕，等待下一轮模型推理） |
| `PostInvocation` | `running` | `output` / `talking`（从 `transcript.jsonl` 刷新最新 Token 水位与 `outputTps`） |
| `Stop` | `idle` | `wait` / `wait_user` (`interactionKind: 'idle'`) |

写入采用同目录 `.tmp` 临时文件 + `rename` 原子替换（权限 `0600`）。任何读写异常均被静默吞掉（仅在 `AGY_SESSION_HEARTBEAT_DEBUG=1` 时向 `stderr` 打印一行日志），`PreToolUse` 始终向 `stdout` 返回 `{"decision": "allow"}`，绝不阻塞 Agent 正常执行。
