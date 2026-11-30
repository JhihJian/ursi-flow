---
parent: ../../SPEC.md
depends-on:
  - ../../packages/location/SPEC.md
  - ../../packages/workspace-shell/MODULE-CONTRACT.md
references:
  - server/HTTP.md
---

# router-web AI 任务路由、知识丰富与 Plannotator 批注把关台

## 功能意图

将简短原始任务单（来自 `todo-web`、`trigger-web` 或人工新建）铸造为可全程审阅、可批注返工的 **`RouterTicket`（路由工单）**，只解决一件事：**在保护人类注意力预算的前提下，用 `kb-web` 的单一检索抽象将一句话任务单丰富为上下文清晰的 Mandate（事前 Plannotator Plan Review），经 `agent-web` 派发给指定 Agent 执行后，对执行报告与代码变更 Diff 执行事后 Plannotator Audit（框选划线 Redline / 行内批注 Comment 驱动 Agent 返工），最终验收闭环并回写 `todo-web`。**

遵循「基座是契约不是服务、跨模块能力由组合根注入」原则：

- **注意力预算驱动的 Ticket & Mandate 生命周期**：
  - `'evaluating'`：正在调用 `kb-web` 唯一检索抽象并由 Router 识别意图、合成结构化 Mandate；
  - `'awaiting_mandate'`（**事前门禁 / Plannotator Plan Review**）：已召回知识切片（`kbSnippets`）并生成结构化 **Mandate（意图背景、命中知识与规程引用、执行边界与禁止项、验收标准、推荐 Executor 与 cwd）**。默认半自动模式或涉及远程设备/高风险操作时停在此阶段等待人工把关：人可在 Mandate 正文上**直接鼠标框选文字标记「划掉 Redline（DELETION）」或「行内批注（COMMENT）」**驱动 Router 重新丰富，也可切换源码直编或点击 **`Approve & Dispatch（批准并派发 Agent）`**；配置 `autoDispatch` 且满足准入时自动跳入派发；
  - `'executing'`：已通过 `host.dispatchAgent`（接 `agent-web` 的 `commands.dispatch`）派发给 `agy` 或 `pi` 执行，记录 `executor: { target, agentName?, model?, effort?, cwd, sessionId }`；
  - `'awaiting_audit'`（**事后把关 / Plannotator Result & Diff Review**）：Agent 执行返回结果（或人工/Agent 提交执行报告 `outputReport` 与代码/配置变更 `outputDiff`）。人在同一张 Ticket 上对照 Mandate，在「执行报告 Markdown」或「变更 Unified Diff」上**直接框选文字/代码行添加「划掉 Redline（DELETION）」或「行内批注（COMMENT）」**：
    - 有待处理批注时，主决策按钮自适应切换为 **`Send Feedback & Revise (N 条批注)`**，将批注编译为结构化返工指令再次调用 `host.dispatchAgent` 驱动 Agent 返工并刷新结果；
    - 审阅满意无误时，点击 **`Approve & Deliver（验收通过并回写闭环）`**，触发 `host.syncTodoOutcome` 将最终结果与过程回写给 `todo-web`（状态置为 `done`），Ticket 进入 `'completed'`；
  - `'blocked'`：知识不足、越权或被人工驳回阻塞（同步回写 `todo-web` 的 `blocked` 与原因）；
  - `'completed'`：已验收闭环。
- **去除固定三维分类器，与 `kb-web` 极简单一检索接口对接**：
  - 不硬编码 `project / role / device` 固定三维标签；工单仅携带自由语义（`rawTitle`、`rawLog`、自由 `tags: string[]`、`projectName?`、`locationUri?`）。
  - 与 `kb-web` 的对接**只通过唯一的一个检索函数抽象** `host.searchKnowledge({ query, limit })`（未注入时回退请求 `/api/kb-web/search?q=...`）。
  - Router 从标题、日志、标签和位置 URI 自动提炼自然检索词（支持人工在界面输入自定义 query 追加补检），一次调用拿回词条全文或体系长文 `#章节` 切片（`RouterKbSnippet`）。
- **智能双擎丰富（AI 模型 + 零延迟确定性知识合成引擎兜底）**：
  - 内置**零延迟确定性知识合成引擎（Deterministic Knowledge Enricher）**：无论本机是否登录 `agy`/`pi` 或处于离线/快速模式，均能将「原始简短任务单 + 项目/设备位置 URI + 命中的知识库规程/参数切片 + 操作边界与验收口径」即时合成为结构严谨的 Markdown Mandate；
  - 当 `host.dispatchAgent` 可用且开启 AI 深度丰富或针对 Mandate 提交行内批注返工时，可叠加调用 Router Agent 生成或重修 Mandate。

## 关键功能与验收

### 1. 注意力预算分组侧边栏与 Ticket 生命周期流转

#### 验收

- 侧边栏按人类注意力预算划分为三个分组：
  1. `待我把关 (Needs Attention)`：聚合 `awaiting_mandate`（待批 Mandate）与 `awaiting_audit`（待审产出/Diff）工单，展示高亮角标；
  2. `执行与路由中 (Active)`：聚合 `evaluating` 与 `executing` 工单；
  3. `已闭环 / 已阻塞 (Resolved)`：聚合 `completed` 与 `blocked` 工单。
- 侧边栏顶部提供关键词搜索、分组状态过滤、`+ 新建路由任务` 与 `⚙ 路由规则/角色预设` 入口。

### 2. 单一知识检索抽象与 Mandate 事前把关（Eval & Mandate）

#### 验收

- 调用 `commands.ingestTask` 或 `commands.ingestTrigger` 转入简短任务单后，自动提炼查询词调用 `searchKnowledge`，将召回的 `RouterKbSnippet[]` 存入工单并合成为包含「任务背景与意图、命中的知识库规程与参数引用、执行边界与硬性禁区、验收标准、执行器与工作目录」的 Markdown Mandate。
- 用户可在 `Eval & Mandate` 视图：
  - 输入新关键词实时调用 `searchKnowledge` 追加检索，勾选/取消单条知识切片动态同步至 Mandate，或点击切片引用一键触发 `host.openKnowledgeEntry({ path })` 跳往 `kb-web` 阅读原文；
  - 在 Mandate 渲染视图中直接用鼠标框选任意段落标记 **划掉 Redline (`DELETION`)** 或 **行内批注 (`COMMENT`)**，通过 `Revise Mandate` 让确定性合成器或 Agent 按批注原地修订 Mandate；
  - 选择派发目标（`agy` / `pi`、Agent 角色/Profile、模型、推理强度 `effort` 与工作目录 `cwd`），点击 `Approve & Dispatch` 派发执行。

### 3. Plannotator 事后产出 Audit、行内批注返工与 Todo 闭环回写

#### 验收

- 在 `Plannotator Audit` 视图中：
  - 展示执行器会话标识（`agy:<sessionId>` / `pi:<sessionId>`），支持一键触发 `host.openAgentSession` 跳往 `agent-web` / `agy` / `pi` 查看执行终端会话；
  - 支持对「执行结果 Markdown 报告（`outputReport`）」与「变更 Unified Diff（`outputDiff`）」直接鼠标框选文字或代码行添加 `DELETION`（划掉 Redline）与 `COMMENT`（行内批注）；
  - 底部批注托盘（Annotation Tray）汇总所有待返工批注与整体返工说明，点击 **`Send Feedback & Revise`** 将批注编译为结构化返工 Prompt 再次调用 `host.dispatchAgent` 驱动 Agent 返工并更新 `outputReport` 及修订轮次 `revisionCount`；
  - 点击 **`Approve & Deliver`** 将工单置为 `'completed'`，若有 `todoTaskId` 则调用 `host.syncTodoOutcome({ taskId, status: 'done', logAppend, resultAppend })` 完成闭环回写；点击 **`Reject & Block`** 则置为 `'blocked'` 并同步回写 `blockedReason`。

### 4. 接入工作区外壳与双模持久化服务

#### 验收

- 模块 `id` 为 `'router'`，标题为 `'Router'`，`context.kind` 为 `'router.ticket'`；所有样式严格包裹在 `.router-module` 容器作用域内，无全局 `html/body/:root/*` 污染。
- 模块工厂 `createRouterModule` 导出 `commands`：`ingestTask`、`ingestTrigger`、`openTicket`。
- `apps/router-web/server`（`@ursi/router-web-server`）默认监听 `0.0.0.0:8099`，将工单与路由规则持久化到 `$URSI_HOME/router-web/tickets.json`；前端 store 同时支持「服务端优先 + 离线 `localStorage` 自动回退」，无论后端是否启动均可完整运行。
