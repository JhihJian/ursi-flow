---
parent: ../..
references:
  - ../../../apps/router-web/SPEC.md
  - ../../../apps/trigger-web/SPEC.md
  - ../../../apps/todo-web/SPEC.md
  - ../../../apps/kb-web/SPEC.md
  - ../../../apps/agent-web/SPEC.md
  - ../../../packages/workspace-shell/MODULE-CONTRACT.md
---

# 任务路由与把关闭环：Trigger → Todo → Router (Mandate & Plannotator Audit) → Agent Executor

本文档定义 `ursi-flow` 的多源任务接入、知识丰富路由与人类在环批注把关（Human-in-the-Loop Audit）架构。设计融合了 **`dsh-superagent-prototype`** 的两层注意力保护模型（`Source & Trigger` $\rightarrow$ `Eval & Mandate` $\rightarrow$ `Assignment & Executor`）与 **`plannotator`** 的行内框选批注打回表面（`Plan Review` + `Result/Diff Annotate & Revise`）。

## 1. 模块分工与数据归属

遵循「基座是契约不是服务、不跨模块复制事实、跨模块能力由组合根注入」原则：

| 领域层 (`dsh-superagent` / `plannotator`) | 归属模块 | 职责与唯一暴露契约 |
| --- | --- | --- |
| **Source & Trigger**（外部平台工单接入） | [`trigger-web`](../../../apps/trigger-web/SPEC.md) | 对接外部平台适配器（GitHub Issues/PR、飞书值班群、运维设备告警、Webhook），清洗并校准项目位置 URI（`file://` 或 `ssh://`），经组合根注入的 `todo.commands.enqueueTask` 一键加入 `todo-web` 跟踪，或经 `router.commands.ingestTrigger` 直送路由台。 |
| **Task Tracking**（待办看板与状态机） | [`todo-web`](../../../apps/todo-web/SPEC.md) | 持有本机 SQLite 待办库（`todo.db`）。选中任务点「转交 Router 丰富并执行」调用 `router.commands.ingestTask`；对外导出 `commands.enqueueTask` 与 `commands.updateTaskOutcome` 供上下游闭环回写。 |
| **Knowledge Base**（只读真知检索） | [`kb-web`](../../../apps/kb-web/SPEC.md) | 持有本机 Git 知识库（`$URSI_HOME/kb`）。与 `router-web` 之间**只保留唯一的一个检索接口抽象** `kb.commands.search({ query, limit })`（对应 `GET /api/search?q=...`，严格只读 `Git HEAD`，不绑定固定三维标签，自动返回原子词条全文或体系长文 `#章节` 切片）。 |
| **Eval, Mandate & Plannotator Audit**（意图识别、知识丰富与产出把关） | [`router-web`](../../../apps/router-web/SPEC.md) | 持有路由工单（`RouterTicket`）生命周期：<br>1. **Eval & Mandate（事前丰富与把关）**：调用 `kb.commands.search` 提取关联知识，将简短任务单丰富为上下文清晰的 **Mandate**（背景、知识规程引用、边界约束、验收口径、目标 Executor）。支持在 Mandate 上像 Plannotator Plan Review 一样直接框选划线（Redline）或批注（Comment）重写，或一键 `Approve & Dispatch`。<br>2. **Plannotator Audit（事后产出把关与打回返工）**：Agent 执行返回报告或代码/配置 Diff 后，绝不盲信直用；人在同一张 Ticket 的 Audit 视图上对照 Mandate 框选文字或 Diff 行添加 Redline / Comment，点 `Send Feedback & Revise` 打回给 Agent 返工，满意后点 `Approve & Deliver` 回写 `todo-web` 标为 `done`。 |
| **Assignment & Executor**（统一派发与实时会话观察） | [`agent-web`](../../../apps/agent-web/SPEC.md) | 汇聚 `agy-web` 与 `pi-web` 的无头 `prompt()` 通道与活跃会话 SSE 流，对外导出统一的 `agentWeb.commands.dispatch(req)` 与 `agentWeb.commands.openSession(target)`。 |

## 2. 为什么将 `Eval & Mandate` 与 `Plannotator Audit` 合一（方案 A）

1. **审阅产出物（Audit）必须对照当初的授权令（Mandate）**：如果把事前路由（`router-web`）与事后把关（`audit-web`）拆成两个模块，人在审阅 Agent 的执行报告和 Diff 时看不见当初注入了哪些知识库规程与边界约束，而且一条任务要在 4 个模块之间来回跳转。
2. **统一的 Plannotator 批注表面（Annotatable Surface）**：无论是事前审阅 Router 生成的 **Mandate 计划**，还是事后审阅 Executor 产出的 **执行报告 / Unified Diff**，交互完全同构——鼠标框选任意句子或代码行弹出 `划掉 Redline` / `+ 批注 Comment`，底部自适应决策栏（`DecisionBar`）在有批注时切换为 **`Send Feedback & Revise`**，无批注时为 **`Approve & Dispatch` / `Approve & Deliver`**。

## 3. 为什么去掉固定三维标签、与 `kb-web` 只保留单一检索抽象

- 现实中的开发、安全审计与运维任务具有任意维度的上下文（模块名、协议名、主机别名、报错码、CVE 编号等），硬编码 `project / role / device` 固定三维分类器既呆板又容易漏检。
- `kb-web` 提供单一检索契约 `search({ query, limit })`：接收任意自由查询词，在 `Git HEAD` 中同时匹配标题、`when`、自由标签、章节名与正文，自动对长文按最佳命中 `##` 章节切片、对词条返回全文。`router-web` 只依赖这一个函数形状，解耦了知识库内部存储细节。

## 4. 全链路流转图

```text
[外部平台: GitHub / 飞书 / 巡检告警 / Webhook]
       │
       ▼ (Source Adapter 拉取与位置 URI 校准)
  trigger-web (Triggers)
       │
       ├── 1. 加入 Todo 跟踪 (todo.commands.enqueueTask)
       ▼
   todo-web (Todo 看板)
       │
       ├── 2. 转交 Router 丰富并执行 (router.commands.ingestTask)
       ▼
  router-web (Router & Plannotator Audit)
       │
       ├── 3. 极简知识检索 (kb.commands.search → 只读 Git HEAD 词条/长文切片)
       ├── 4. 生成 Mandate（上下文丰富任务单）── [可选：人框选 Redline/Comment 重修 Mandate]
       ├── 5. 批准并派发 (agentWeb.commands.dispatch → agy / pi 无头 prompt)
       ▼
  agent-web (Assignment & Executor: agy-web / pi-web)
       │
       ├── 6. 产出执行报告 & Diff 回到 router-web 进入 awaiting_audit
       ├── 7a. [不满意] 人在报告/Diff 上框选 Redline/Comment → Send Feedback & Revise 打回 Agent 返工
       └── 7b. [满意] 人点 Approve & Deliver → todo.commands.updateTaskOutcome 回写 result 并置 done
```
