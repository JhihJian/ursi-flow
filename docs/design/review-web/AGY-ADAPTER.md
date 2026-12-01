# review-web 多 Agent 通用会话模型与 Agy 适配设计

## 设计原则

`review-web` 的定位是**多 Agent 会话回看与审计台**（未来需统一承接 `pi`、`agy`、Claude Code、Codex 等不同 Agent 的会话）。因此：

1. **不被单一 Agent 格式绑架**：不将 `agy` 字段强行映射到 `pi` 私有字段（如 `piVersion`、`skillsListed`、`parentSession` 文件路径、`pi` 行格式），而是提炼对齐 **Agent 技术本质** 的通用中间模型（Canonical Session IR）。
2. **性能优先，敢于做减法**：回看场景的核心是「快速按日定位 → 判断体量与成本 → 审计问答与关键轨迹」。对非通用或高解析成本的字段（如重放 `system.sections` 提取 `skillsListed`、逐行构建完整嵌套对象）从核心热路径剥离或设为可选，保证全库扫描与单日提取维持毫秒级。
3. **职责边界清晰**：历史会话索引与轨迹读取统一归属 `review-web`（Rust），`agy-web` 只负责 `agy` 运行时行为（活跃探活、TUI、无头任务、额度）。

---

## 1. 通用会话模型（Canonical Session IR）

对齐 Agent 运行的五个本质维度，所有 Agent 适配器（`PiAdapter`、`AgyAdapter` 等）统一产出以下精简结构：

### 1.1 会话摘要（`SessionSummary`）

| 字段 | 类型 | 本质语义 | 说明 / 性能取舍 |
| --- | --- | --- | --- |
| `id` | `string` | 会话唯一标识 | UUID 或文件级唯一 ID |
| `agent` | `string` | Agent 类型 | `"pi"` \| `"agy"` \| 未来扩展 |
| `workspace` | `string` | 所属工作区 | 对齐仓库位置契约 URI（如 `file:///...`、`ssh://...`）或归一化路径，作为列表分组主键 |
| `parentId` | `string \| null` | 衍生谱系 | 父会话 ID（统一表达 fork / subagent 关系，取代 `pi` 的文件路径 `parentSession`） |
| `title` | `string \| null` | 会话标题 | 优先取显式标题（`session_info.name` / `title`），无则为 `null` |
| `startedAt` | `number \| null` | 首次活动时间 | epoch 毫秒 |
| `lastActivityAt` | `number \| null` | 末次活动时间 | epoch 毫秒（按日筛选与排序主依据） |
| `firstPrompt` | `string \| null` | 首条用户意图 | 空白压成单空格，截断到 200 字符 |
| `turnCount` | `number` | 用户轮数 | `user` / `USER_INPUT` 次数 |
| `replyCount` | `number` | 模型回复轮数 | `assistant` / `PLANNER_RESPONSE` 次数 |
| `contentChars` | `number` | 正文规模 | `prompts` + `replies` 字符总数，判断「是否值得点开」 |
| `llm` | `LlmTelemetry` | 模型遥测 | 通用汇总指标，见下表 |

### 1.2 通用模型遥测（`LlmTelemetry`）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `requests` | `number` | LLM 请求总次数 |
| `sampled` | `number` | 含有效 token 统计的请求数 |
| `avgContextTokens` | `number \| null` | 平均上下文水位（`input + cacheRead + cacheWrite`），无采样时 `null` |
| `totalTokens` | `number \| null` | 总 Token 消耗；无任何采样时为 `null`（区分「未知」与「0」） |
| `avgDurationMs` | `number \| null` | 单次请求平均耗时；Agent 未记录时为 `null` |
| `totalCostUsd` | `number \| null` | 总成本（USD）；Agent 未记录价格时为 `null` |

### 1.3 会话详情（`SessionDetail`）

在 `SessionSummary` 基础上仅增加正文载荷（支持 `?only=user` 裁剪）：

- `prompts: string[]`：用户输入原文列表
- `replies: string[]`：模型文本回复列表（`only=user` 时为空，计数仍保留）
- **精简与移除**：从通用核心结构中移除 `piVersion`、`skillsListed`、`skillsRead`（这些属于特定 Agent 的扩展诊断，不再强制所有适配器实现，也不再拖慢 `extract` 热路径）。

---

## 2. 通用轨迹模型（Canonical Trajectory）

当前 `review-web` 前端将原始字节直接喂给 `pi-agent-trajectory-viewer`，导致轨迹解析被 `pi` 的私有 JSONL 格式绑死。多 Agent 架构下，轨迹层改为 **「按 Turn 尾端切片 + 通用 Step 投影」**：

1. **统一索引（`TrajectoryIndex`）**：
   - 服务端只产出文件字节长度 `len`、`turns[]`（每个 turn 的起止字节 `[start, end)` 与时间戳 `at`）以及 `agent` 类型，不再向前端暴露 `pi` 专属的 `onBranch` / `compaction` 等行内细节。
2. **通用 Step（`CanonicalStep`）**：
   - 前端或服务端按 `[start, end)` 切片懒加载时，各适配器将原生行投影为 4 种通用本质事件：
     - `user`：`{ kind: 'user', at, text }`
     - `assistant`：`{ kind: 'assistant', at, model?, thinking?, text?, toolCalls?: Array<{ name, argsSummary? }>, usage? }`
     - `tool_result`：`{ kind: 'tool_result', at, toolName?, isError?, preview }`（超大输出默认只保留预览，避免阻塞主线程）
     - `system` / `error`：`{ kind: 'system' | 'error', at, text }`
   - 各 Agent 适配器在切片解析阶段各自完成原生格式 → `CanonicalStep` 的映射，UI 层只面向 `CanonicalStep` 渲染，彻底解除对特定 Agent 行格式的依赖。

---

## 3. 各 Agent 适配器实现策略

### 3.1 `PiAdapter`（保留既有零拷贝高性能实现）

- 继续沿用 `review_catalog::scan_root` 与 `review_core` 的 mmap + `Cow<str>` 零拷贝提取和 `toolResult` 跳过优化，确保 `cargo gate` 性能基线不受影响。
- 输出时直接映射为通用 `SessionSummary` / `SessionDetail`（`agent: "pi"`，`parentId` 取自 `parentSession` 的会话 ID，`workspace` 转为 `file://<cwd>`）。

### 3.2 `AgyAdapter`（直读 `AGY_HOME`，性能优先）

- **数据源**：`AGY_HOME`（默认 `~/.gemini/antigravity-cli`，不存在时静默跳过）。
- **按日索引（毫秒级）**：
  - 只读查询 `conversation_summaries.db`（`WHERE killed = 0`）直接获取 `conversation_id`、`title`、`workspace_uris`、`last_modified_time`、`last_user_input_time`、`parent_conversation_id`。
  - 对 `brain/<id>/.system_generated/logs/transcript.jsonl` 仅读头 4KB 提取首条 `created_at` 作为 `startedAt`（并按 `(size, mtime_ns)` 内存缓存，空文件回退 `last_user_input_time`）。
  - 按 `startedAt < day_end && lastActivityAt >= day_start` 过滤。
- **正文提取（`review_core::agy`）**：
  - 仅对命中的当天会话 mmap `transcript.jsonl`，单次线性扫描：跳过大体积 `GENERIC` 行正文解码，仅解析 `USER_INPUT`（剥离 `<USER_REQUEST>` 包装）与 `PLANNER_RESPONSE`（提取 `content`、`input_tokens`、`output_tokens`、`cache_read_tokens`）。
  - `avgDurationMs = null`、`totalCostUsd = null`、`avgContextTokens = avg(input_tokens + cache_read_tokens)`。

---

## 4. 演进路线（分步落地）

1. **Phase 1（后端 IR 抽象与 `AgyAdapter`）**：在 `review-core` / `review-web-server` 定义通用 `SessionSummary` / `SessionDetail` / `LlmTelemetry`，实现 `PiAdapter` 与 `AgyAdapter` 双源聚合，保持 `cargo gate` 全绿。
2. **Phase 2（前端通用字段与 UI 适配）**：`review-web/web` 切换到通用字段（展示 `agent` 徽标、`null` 指标显示 `-`、`workspace` 兼容 URI）。
3. **Phase 3（通用轨迹视图）**：解耦 `pi-agent-trajectory-viewer` 的强格式绑定，以 `CanonicalStep` 统一渲染 `pi`、`agy` 及后续新接入 Agent 的完整轨迹。
