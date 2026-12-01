---
parent: ../../SPEC.md
depends-on:
  - ../../packages/workspace-shell/MODULE-CONTRACT.md
references:
  - server/HTTP.md
---

# router-web 人机协同任务把关与派发台

## 功能意图

`router-web` 是一个独立的**人机协同任务把关与派发台（Human-in-the-Loop Dispatch & Review）**。它只解决一件事：**在保护人类注意力预算的前提下，将简短的任务意图（`title` + `brief`）转化为清晰可审阅的执行方案（Plan），派发给抽象执行器运行后，对产出结果（Output / Diff）进行行内批注把关与返工闭环，最终给出明确的交付结论。**

## 设计原则

- **领域纯粹，零外部系统耦合**：工单模型、状态机与界面不携带任何外部系统的专有字段（如外部任务 ID、特定产品名称、特定目录协议等），也不反向控制任何外部系统。
- **极简输入契约**：发起一张工单只需要 `title` 与 `brief` 两个必填字段；`tags`、`source` 均为可选。参考资料（References）**不是**工单的输入前提，仅在审阅阶段按需补充。
- **仅依赖两个可选抽象端口**：
  1. **`ContextProvider`（可选）**：`(query: string) => ContextReference[]`，用于在审阅阶段按需检索参考上下文；
  2. **`Executor`（可选）**：`(instruction: string, options?) => Promise<{ output: string; diff?: string; runId?: string }>`，用于自动执行定稿后的方案或返工指令。
  - **独立可用（Standalone-First）**：未注入任何外部端口时，不依赖伪造的模拟数据，而是通过人工编写/导入导出完整走通闭环（支持一键复制编译后的执行指令与返工 Prompt，以及手动贴入产出结果与 Diff）。
- **单向提交，事件对外**：外部通过唯一入口 `commands.submit`（或 HTTP `POST /api/tickets`）提交工单；工单到达终态后通过事件（`onTicketClosed`）或 HTTP 查询对外暴露结果，由调用方自行消费。

## 生命周期（4 态模型）

- `plan_review`（**事前把关**）：工单创建后的默认初始状态。人可以审阅或编辑 Plan 正文、按需补充参考资料、在 Plan 上**框选划线（`DELETION`）或添加行内批注（`COMMENT`）**驱动修订，并选定路由执行器后派发或导出执行指令。
- `running`（**执行中**）：已派发给选定执行器，记录 `executorId`、`runId` 与开始时间，等待产出返回。
- `result_review`（**事后把关**）：执行器返回（或人工贴入）产出报告 `output` 与变更 `diff`。人在同一张工单上对照 Plan，在报告或 Diff 上直接框选添加 `DELETION` / `COMMENT` 批注：
  - 存在未处理批注时，主按钮切换为 **`Send Feedback & Revise`**，将批注编译为结构化返工指令重跑（或复制指令手动重跑），并递增修订轮次 `revisionCount`；
  - 验收无误时，点击 **`Approve & Deliver`**，工单进入 `closed`（结论 `delivered`）；
  - 无法推进或不符合要求时，点击 **`Reject & Close`**，工单进入 `closed`（结论 `rejected` 并记录原因）。
- `closed`（**已闭环**）：工单终态，包含 `resolution: 'delivered' | 'rejected'` 与最终产出归档。

## 关键功能与验收

### 1. 注意力预算分组侧边栏与极简建单

#### 验收

- 侧边栏按人类注意力预算划分为三个分组：
  1. `待我把关 (Needs Attention)`：聚合 `plan_review` 与 `result_review` 工单，展示高亮角标；
  2. `执行中 (Running)`：聚合 `running` 工单；
  3. `已闭环 (Closed)`：聚合 `closed` 工单。
- 侧边栏顶部提供关键词搜索、分组过滤、`+ 新建工单`（仅需填写 `title` 与 `brief` 即可创建）与 `⚙ 路由规则` 入口。

### 2. Plan 事前把关与可选上下文补充

#### 验收

- 工单创建时仅接收 `{ title, brief, tags?, source? }`，自动生成初始结构化 Plan 并进入 `plan_review`。
- 在 `Plan Review` 视图中：
  - 若注入了 `ContextProvider`，支持输入关键词检索并勾选参考片段融入 Plan；未注入时支持手动添加参考备注或直接编辑 Plan；
  - 支持在 Plan 渲染视图上直接鼠标框选标记 `DELETION`（划掉）与 `COMMENT`（批注），生成修订指令或原地更新 Plan；
  - 支持根据 `rules` 预设规则自动推荐执行器与参数（路由规则由宿主配置或本地规则定义，不硬编码特定外部执行器名称）；
  - 点击 **`Approve & Dispatch`** 调用 `Executor` 派发执行并进入 `running`；未配置 `Executor` 时提供 **`Copy Instruction`** 一键复制完整指令并允许手动标记进入 `running` 或直接录入产出。

### 3. Result & Diff 事后批注与返工闭环

#### 验收

- 在 `Result Review` 视图中：
  - 支持对执行结果 Markdown（`output`）与变更 Unified Diff（`diff`）直接鼠标框选文字或代码行添加 `DELETION` 与 `COMMENT` 批注；
  - 底部批注托盘（Annotation Tray）汇总所有待处理批注，点击 **`Send Feedback & Revise`** 将批注编译为结构化返工指令并重新派发（或一键复制返工指令），刷新 `output` / `diff` 与 `revisionCount`；
  - 点击 **`Approve & Deliver`** 或 **`Reject & Close`** 将工单置为 `closed`，记录 `resolution` 并触发 `onTicketClosed` 通知。

### 4. 工作区外壳集成与双模持久化

#### 验收

- 模块 `id` 为 `'router'`，标题为 `'Router'`，`context.kind` 为 `'router.ticket'`；所有样式严格包裹在 `.router-module` 容器作用域内。
- 模块工厂 `createRouterModule` 导出极简 `commands`：`submit`、`openTicket`。
- `apps/router-web/server`（`@ursi/router-web-server`）默认监听 `0.0.0.0:8099`，将工单与路由规则持久化到 `$URSI_HOME/router-web/tickets.json`；前端支持「服务端优先 + 本地 `localStorage` 自动回退」，无后端时亦可独立完整运行。
