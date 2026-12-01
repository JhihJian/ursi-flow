# Pi Agent 与 Agy 会话格式对比与知识沉淀

本文整理 `pi`（Pi Coding Agent）与 `agy`（Antigravity CLI）两套持久化会话存储格式，作为 `review-web` 后续设计多源适配层的事实依据。

> **文档边界说明**：用户提供的 [`docs.pi.dev/latest/json`](https://docs.pi.dev/latest/json) 是 Pi 的**实时 JSON 事件流**协议（`pi --mode json` / RPC）；Pi 的**持久化会话文件格式**规范见 [`docs.pi.dev/latest/session-format`](https://docs.pi.dev/latest/session-format)。下文持久化格式以 `session-format` 与本仓 `apps/review-web` 实测语料为准；`agy` 格式以本机 `~/.gemini/antigravity-cli` 落盘结构及 `apps/agy-web/server/src/live-sessions.ts` 解析实现为准。

---

## 1. Pi Agent 会话格式

### 1.1 存储位置与命名

- 根目录：`~/.pi/agent/sessions/`（`review-web` 可通过 `REVIEW_SESSIONS` 覆盖）
- 路径规则：`~/.pi/agent/sessions/--<path>--/<timestamp>_<session-id>.jsonl`
  - `<path>` 为项目路径去掉前导分隔符后将 `/`、`\`、`:` 替换为 `-`
  - `<timestamp>` 为 UTC 创建时刻；`<session-id>` 默认为 UUID
  - 子代理目录 `subagents/` 在 `review-web` 扫描时跳过

### 1.2 文件结构与版本

单文件 JSONL，每行一个带 `type` 字段的 JSON 对象，**文件本身即自包含的会话事实**。

- **Version 1**：线性条目序列（旧版，加载时自动迁移）
- **Version 2**：通过 `id` / `parentId` 构成树状结构，支持同文件内 `/tree`、`/fork` 原地分叉
- **Version 3**（当前）：将 `hookMessage` 角色统一为 `custom`

除首行 `SessionHeader` 外，其余条目均继承 `SessionEntryBase`：

```ts
interface SessionEntryBase {
  type: string;
  id: string;              // 通常为 8 位 hex，回退时为完整 UUID
  parentId: string | null; // 父条目 id，根节点为 null
  timestamp: string;       // ISO 8601 字符串
}
```

### 1.3 条目类型（Entry Types）

| `type` | 语义与关键字段 |
| --- | --- |
| `session` | **首行头信息**（无 `id`/`parentId`）：`version`、`id`、`timestamp`、`cwd`，fork 会话另带 `parentSession`（指向原会话文件） |
| `message` | **对话消息**：`message` 内含 `role` 与毫秒级 `timestamp`：<br>- `user`：`content`（字符串或 `[{ type: "text", text }]` 块数组）<br>- `assistant`：`content`（`text` / `thinking` / `toolCall` 块）、`model`、`provider`、`thinkingLevel`、`stopReason`、`durationMs`、`usage`（`input`、`cacheRead`、`cacheWrite`、`totalTokens`、`cost.total`）<br>- `toolResult`：`toolCallId`、`toolName`、`content`、`details`、`durationMs`、`isError`<br>- `system`：`sections`（如 `skills`、`preamble`、`tools`、`cwd`，后续系统消息以 patch 语义更新）、`toolsAdded` / `toolsRemoved`<br>- `custom`：扩展注入的自定义消息 |
| `model_change` | 模型切换：`provider`、`modelId` |
| `thinking_level_change` | 思考深度切换：`thinkingLevel` |
| `compaction` | 上下文压缩快照：`summary`、`firstKeptEntryId`、`tokensBefore`、`details`、`fromHook` |
| `context_edit` | 上下文编辑：`targetId`、`replacement` |
| `branch_summary` | 分支切换摘要：`fromId`、`summary` |
| `session_info` | 会话元信息更新（如 `name` 会话标题） |
| `label` | 条目标签 |
| `custom` / `custom_message` | 扩展持久化状态与自定义消息 |

### 1.4 主线选择规则

由于同文件支持分支，读取主线时以最后一个非 `label` 的带 `id` 条目为叶子，沿 `parentId` 回溯到根（带环检测），不在主线上的分支条目丢弃。

---

## 2. Agy（Antigravity CLI）会话格式

### 2.1 存储位置与多文件分工

根目录为 `AGY_HOME`（默认 `~/.gemini/antigravity-cli`），会话事实分散在以下几类文件中：

1. **元数据索引库**：`conversation_summaries.db`（SQLite）
   - 核心表 `conversation_summaries`：按 `conversation_id` 主键记录会话元数据。
   - 辅助表：`conversation_parents`（`conversation_id` -> `parent_id`）、`conversations_fts`（FTS5 全文索引）。
2. **对话轨迹日志**：`brain/<conversationId>/.system_generated/logs/transcript.jsonl`
   - 另有全量版 `transcript_full.jsonl`（当字段被截断时完整内容在此）。
3. **运行时状态（仅活跃会话）**：`presence/<conversationId>.lock`（进程锁）、`state/running-sessions/<conversationId>.json`（心跳插件）。

### 2.2 `conversation_summaries.db` 关键字段

`agy-web`（`apps/agy-web/server/src/live-sessions.ts`）直接只读查询 `conversation_summaries` 表：

| 字段 | 类型 / 说明 |
| --- | --- |
| `conversation_id` | 主键，会话 UUID |
| `title` / `preview` | 会话标题与预览文本 |
| `workspace_uris` | JSON 数组字符串，符合仓库位置契约 URI（如 `["file:///data/dev/ursi-flow"]`） |
| `last_modified_time` | 最近修改时间（ISO / datetime） |
| `last_user_input_time` | 最近一次用户输入时间 |
| `step_count` | 步数统计 |
| `status` | 运行状态（如 `CASCADE_RUN_STATUS_RUNNING`） |
| `agent_name` / `project_id` | Agent 名称与项目 ID |
| `parent_conversation_id` / `nesting_depth` | 父会话 ID 与嵌套深度（用于子 Agent） |
| `killed` / `not_fully_idle` | 终止标记与空闲状态 |

### 2.3 `transcript.jsonl` 行结构与 Step Types

`transcript.jsonl` 是按 `step_index` 递增的**线性** JSONL 文件，每行通用字段：

- `type`：步骤类型
- `step_index`：整数序号
- `created_at`：ISO 8601 时间戳
- `source`：来源标识
- `status`：步骤状态（如 `DONE`）
- `truncated_fields`（可选）：被截断字段列表（大文本/大工具输出会截断，完整内容位于 `transcript_full.jsonl`）

常见 `type` 及特有字段（基于实盘样本与 `live-sessions.ts` 解析）：

| `type` | 特有字段与说明 |
| --- | --- |
| `USER_INPUT` | `content`：用户输入文本（CLI 场景常带有 `<USER_REQUEST>...</USER_REQUEST>` 等包装标签，展示时需剥离） |
| `PLANNER_RESPONSE` | `content`（回复文本）、`thinking`（思考过程）、`tool_calls`（`Array<{ name: string, args: Record<string, unknown> }>`）、`model`、`input_tokens`、`output_tokens`、`cache_read_tokens` |
| `GENERIC` | `content`、`error`、`truncated_fields`：承载工具执行结果或通用步骤输出 |
| `SYSTEM_MESSAGE` | `content`、`truncated_fields`：系统注入消息 |
| `ERROR_MESSAGE` | `error`：错误信息 |

---

## 3. 核心差异对比（面向 `review-web` 接入）

| 对比维度 | Pi Agent | Agy（Antigravity CLI） | 对 `review-web` 接入的影响 |
| --- | --- | --- | --- |
| **存储拓扑** | 单目录单 `.jsonl` 文件自包含 | SQLite（`conversation_summaries.db`）+ 目录（`brain/<id>/.../transcript.jsonl`） | `agy` 无法仅靠遍历 `.jsonl` 首尾窗口获取 `cwd`/`title`/父子关系，必须读 SQLite 或由 `agy-web` 提供查询 |
| **会话拓扑** | 同文件内 `id`/`parentId` 树 + `parentSession` 跨文件 fork | 文件内线性 `step_index` + 跨会话 `parent_conversation_id` | `agy` 不需要文件内 `branch.rs` 分支回溯；子 Agent 树需按 `parent_conversation_id` 组装 |
| **工作目录表示** | `cwd`（裸路径字符串） | `workspace_uris`（URI 数组，如 `file:///...`） | 需统一映射为仓库位置契约 URI 或提取分组键（且 `agy` 允许单会话多工作区 URI） |
| **工具与结果形态** | `assistant` 含 `toolCall` 块，结果独立为 `message(role="toolResult")` 行 | `PLANNER_RESPONSE` 含 `tool_calls` 数组，结果在 `GENERIC` 等后续步骤 | `review-web` 依赖「跳过 `toolResult` 行」做性能优化；`agy` 则可跳过大 `GENERIC` 行，但需注意 `truncated_fields` |
| **Skills 口径** | `system` 行 `sections.skills` + `read` 工具读 `SKILL.md` | 无 `sections.skills` 声明段；仅有 `tool_calls`（如 `read_file`） | `agy` 若提取 `skillsRead` 需适配工具名（`read_file` 等）与参数键（`Path`），`skillsListed` 缺失 |
| **Token / 成本 / 延迟** | 每次请求有 `input`、`cacheRead`、`cacheWrite`、`totalTokens`、`cost.total`、`durationMs` | 仅有 `input_tokens`、`output_tokens`、`cache_read_tokens` | `agy` 缺少 `cacheWrite`、`cost.total` 和单次 `durationMs`（延迟与成本栏需显示 `-` 或按时间戳估算） |
| **大字段截断** | 原文全量落盘（`toolResult` 占约 79% 字节） | `transcript.jsonl` 自动截断大字段，完整版在 `transcript_full.jsonl` | `agy` 常规回看读 `transcript.jsonl` 天然轻量；若需完整工具输出再按需读 `transcript_full.jsonl` |
| **首行格式识别** | 首行固定 `{"type":"session",...}` | 首行即为普通 step（通常是 `USER_INPUT` 或 `SYSTEM_MESSAGE`） | 不能复用 `starts_with("{\"type\":\"session\"")` 识别，需按数据源目录/适配器区分 |

---

## 4. 下一步设计待决问题

基于上述差异，在设计 `review-web` 多源适配层前需明确以下取舍：

1. **架构边界**：由 `review-web`（Rust）直接读 `AGY_HOME`（新增 `rusqlite` / `SessionSource` 适配层），还是遵循「数据归属各自模块」由 `agy-web`（Node）暴露按日历史查询与轨迹切片接口、由 `review-web` 聚合？
2. **字段降级口径**：`agy` 缺失 `cost.total`、`durationMs`、`cacheWrite` 与 `skillsListed` 时，在摘要表和当日汇总中的展示与加权规则。
3. **按日筛选时间基准**：`pi` 用 `created < day_end && modified >= day_start`（文件头 `timestamp` 与尾窗口末条消息时间）；`agy` 是用 `conversation_summaries.db` 的 `last_modified_time` + `transcript.jsonl` 首行 `created_at`，还是全量扫描 `transcript.jsonl` 首尾行。
