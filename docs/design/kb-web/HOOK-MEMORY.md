# kb-hook 实现与鲁棒性方案（Antigravity + kb-server）

本文档是 [`apps/kb-web/hook/SPEC.md`](../../../apps/kb-web/hook/SPEC.md) 的次级实现设计，记录如何参考 `memorax-code`（尤其是 `memorax-code-antigravity-adapter`）在 Antigravity（`agy`）上挂载生命周期 Hook，并依托常驻 `kb-server` 实现非阻塞、防重入、可演进的知识卡持续沉淀机制。

---

## 1. 架构取舍：为什么选择“极薄 Hook + kb-server 异步队列”

Antigravity 的 `hooks.json` 目前仅支持同步阻塞的 `type: "command"` 执行，而知识提炼需要阅读交互记录、检索查重、构造卡片与执行规则校验，耗时通常在数秒到数十秒。因此采用前后台彻底解耦的两段式结构：

```mermaid
flowchart LR
    subgraph Agy["Antigravity (agy)"]
        H["hooks.json<br/>(SessionStart / PreInvocation / Stop)"]
        Script["kb-hook.mjs<br/>极薄桥接脚本（短超时）"]
    end

    subgraph Server["kb-server (常驻进程)"]
        API["/api/hooks/turn-start<br/>/api/hooks/turn-stop"]
        Queue["串行异步提炼队列"]
        Worker["提炼 Worker<br/>(KB_HOOK_WORKER=1)"]
        Engine["kb-engine<br/>search / commit(dryRun)"]
    end

    H -- "stdin JSON" --> Script
    Script -- "HTTP POST (500ms-1s fail-open)" --> API
    API -- "202 Accepted" --> Script
    API --> Queue --> Worker --> Engine
```

- **Hook 脚本职责极小化**：只读 `stdin`、读取 `transcript.jsonl` 定位最新用户步骤、向本机 `kb-server` 发一次短超时 HTTP 请求，立即返回结果。
- **状态与提炼收口给 `kb-server`**：直接复用 `kb-server` 当前绑定的 `KbEngine`（随 Web 界面切换目录自动同步）与进程常驻能力，避免每次 Hook 启动自建数据库或拉起守护进程。

---

## 2. Antigravity Hook 协议对接

### 2.1 `hooks.json` 配置形态

可安装在 `~/.gemini/config/hooks.json`（全局）或项目 `.agents/hooks.json`：

```json
{
  "kb-memory": {
    "SessionStart": [
      { "type": "command", "command": "node /path/to/kb-hook.mjs", "timeout": 3 }
    ],
    "PreInvocation": [
      { "type": "command", "command": "node /path/to/kb-hook.mjs", "timeout": 3 }
    ],
    "Stop": [
      { "type": "command", "command": "node /path/to/kb-hook.mjs", "timeout": 3 }
    ]
  }
}
```

### 2.2 三个事件的精确处理

1. **`SessionStart`**：
   - 可选向 `kb-server` 请求 `/api/health` 确认基线可达（超时即忽略，不阻断会话启动），输出 `{}`。
2. **`PreInvocation`**：
   - 从 `transcriptPath` 解析最后一个满足 `type === "USER_INPUT" && source === "USER_EXPLICIT" && status === "DONE"` 的记录，获取 `step_index` 与 `prompt`。
   - 忽略空输入及 `/compact`（若为 `/compact`，仅向 `kb-server` 标记该会话需要重新注入一次检索提醒）。
   - 向 `POST /api/hooks/turn-start` 发送 `{ conversationId, transcriptPath, stepIndex, promptDigest, cwd }`：
     - 若服务返回 `injectReminder: true`，Hook 向 stdout 输出 `injectSteps`（单条轻量 `systemMessage`，引导先调 `kb_search` / `kb search`）；否则输出 `{}`。
3. **`Stop`**：
   - 仅当 `terminationReason === "NO_TOOL_CALL"` 且 `continuationActive !== true` 时继续，否则直接返回 `{"decision": "stop"}`。
   - 向 `POST /api/hooks/turn-stop` 发送 `{ conversationId, transcriptPath, cwd, lastUserInputDigest }`，收到 `202 Accepted`（或超时 fail-open）后立即返回 `{"decision": "stop"}`。

---

## 3. 鲁棒性设计（借鉴 `memorax-code` 核心与取舍边界）

### 3.1 v1 必须落地的鲁棒性机制

| 机制 | 解决什么问题 | 具体实现 |
| :--- | :--- | :--- |
| **Worker Guard（防递归自激）** | 后台提炼若调用无头 Agent（如 `agy -p`）会再次触发 `Stop` Hook，导致死循环 | 提炼 Worker 子进程强制注入环境变量 `KB_HOOK_WORKER=1`；`kb-hook.mjs` 入口检测到 `KB_HOOK_WORKER === "1"` 时立即返回空对象 / `{"decision":"stop"}`。 |
| **`stepIndex` 游标去重** | 一次提问包含多次工具调用时，Antigravity 会多次触发 `PreInvocation` | `kb-server` 按 `conversationId` 维护 `lastHandledStepIndex`；仅当 `stepIndex > lastHandledStepIndex` 时才登记新 Turn 并判断提醒注入。 |
| **`activeTurn` 锚定防串台** | Antigravity 的 `Stop` 载荷无原生 `turnId`，用户打断旧提问并发起新提问时可能把旧 Turn 当新 Turn 提交 | `PreInvocation` 用 `(stepIndex, promptDigest)` 生成 `turnId` 记入 `activeTurn`；`Stop` 时校验 `transcriptPath`、`cwd` 与 `lastUserInputDigest` 一致后才消费并清除 `activeTurn`。 |
| **Fail-open 短超时** | `kb-server` 未启动、重启或繁忙时绝不能卡住用户日常编码 | Hook HTTP 请求设置 `500ms–1000ms` 超时；任何网络异常或非 2xx 响应均静默放行，不向 `agy` 报错。 |
| **串行异步队列 + 幂等键** | 多会话或连续回合同时结束时，防止并发写入争抢 Git 写锁或重复提炼同一回合 | `kb-server` 内部用单消费通道（`mpsc`）串行处理提炼任务；以 `(conversationId, turnId)` 作为 `idempotencyKey` 去重。 |
| **前置噪音过滤** | 纯寒暄、单次 `read_file` 或无实质结论的短对话不应消耗提炼调用 | Worker 读取 `transcript.jsonl` 中 `[startStep..]` 增量后，先检查是否包含有效工具调用或足够信息密度；不达标直接跳过并记录日志。 |
| **门禁提交** | 防止生成不合规、断链或重复卡片污染不可变基线 | 提炼流程必须执行：`kb_search` 查重择关系 → `kb_submit(dryRun: true)` 校验 → 零 `error` 后 `dryRun: false` 正式提交（`author: "agent:hook"`）。 |

### 3.2 v1 明确延后（v2+ 按需演进）

以下机制来自 `memorax-code` 的多端商业化工程经验，单机自用 v1 阶段**刻意不做**以保持架构极简：

- **Hook 主动拉起 `kb-server`（`ensureBackend`）**：`ursi-flow` 由 `systemd` / `launchd` 托管常驻服务，Hook 不承担进程守护职责。
- **跨平台文件锁与防篡改摘要校验**：状态由单进程 `kb-server` 内存持有（重启丢弃未完结 Turn 属可接受降级），不需要 `withJsonFileLockAsync`、`lstat` symlink 校验与包 `sha256` 校验。
- **`transcript_full.jsonl` 截断回查**：后台提炼直接消费紧凑版 `transcript.jsonl` 反而更省 token、噪声更少。
- **多客户端抽象框架**：v1 仅面向 `agy`，不引入通用适配器抽象层。
- **前端待审草稿箱 UI / 多轮防抖合并**：v1 先以独立回合提炼并记录结构化日志；待观察实际信噪比后，再决定是否增加 `$URSI_HOME/kb-web/drafts/` 草稿审核流程。

---

## 4. 后台提炼 Worker 与配置

`kb-server` 后台 Worker 支持通过环境变量配置提炼执行方式（默认可关闭或指向内置包装脚本 `apps/kb-web/hook/kb-extract.mjs`）：

- `KB_HOOK_EXTRACT_CMD`：提炼执行命令（例如 `node /path/to/ursi-flow/apps/kb-web/hook/kb-extract.mjs`，其内部默认调用 `agy -p` 或 `KB_HOOK_AGENT_CMD` 并挂载 `kb-mcp` / `kb` CLI），运行时由 `kb-server` 注入 `KB_HOOK_WORKER=1` 与本回合增量上下文。
- `KB_HOOK_EXTRACT_TIMEOUT_MS`：单次提炼命令超时（默认 `90000` ms），超时后强制终止子进程，防止单个异常任务阻塞串行 `mpsc` 队列。
- `repoUri` / `KB_HOOK_STRICT_CWD`：Hook 侧可通过 `KB_REPO_URI` 传入 `repoUri` 覆盖目标仓库；未传入时复用 `kb-server` 当前绑定仓库（若开启 `KB_HOOK_STRICT_CWD=1`，则要求 `cwd` 与当前绑定仓库目录匹配）。
- 提炼结果统一输出单行结构化日志（`skipped_noise` / `skipped_duplicate` / `committed: <ids>` / `failed: <reason>`），供后续调优过滤阈值与提示词。

---

## 5. 测试映射（对应 `SPEC.md` 验收条款）

| SPEC 验收条款 | 落地测试要点 |
| :--- | :--- |
| 新会话首个有效回合注入检索提示；同回合后续调用不重复注入 | 连续两次调用 `POST /api/hooks/turn-start`（相同 `stepIndex` 或同会话后续普通回合），验证仅首次返回 `injectReminder: true`。 |
| 正常完结立即放行；中断/取消或 `KB_HOOK_WORKER=1` 不触发沉淀 | 测试 `KB_HOOK_WORKER=1` 时 `kb-hook` 跳过请求；测试 `terminationReason !== "NO_TOOL_CALL"` 或 `continuationActive: true` 时不入队；正常 `Stop` 返回 `202 Accepted`。 |
| `activeTurn` 不匹配时不串台 | 构造 `PreInvocation` 与 `Stop` 的 `lastUserInputDigest` 或 `cwd` 不一致，验证 `turn-stop` 拒绝入队。 |
| 原子知识门禁入盒 | 模拟含排障结论的增量记录经 Worker 触发 `kb_search` + `kb_submit(dryRun)` + `kb_submit` 入库；模拟校验失败（如断链）时拦截且不污染基线。 |
