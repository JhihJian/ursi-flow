---
parent: ../../SPEC.md
depends-on:
  - ../../packages/location/SPEC.md
  - ../../packages/workspace-shell/MODULE-CONTRACT.md
---

# trigger-web 外部平台工单接入台

## 功能意图

作为 `ursi-flow` 的 **Source & Trigger（外部触发源与工单接入层）**，负责对接 **GitHub Issues / PR Reviews** 外部工作单，在**入列前完成人工校准（自由标签、优先级、关联项目与位置契约 URI `file://` / `ssh://`）**，随后按需**一键加入 `todo-web` 跟踪**或**转交 `router-web` 富化并派发执行**。

遵循「基座是契约不是服务、一个模块只做一件事」原则：

- **只管外部源接入与入列前校准，不替代 Todo 也不越权派发 Agent**：
  - `trigger-web` 维护外部平台适配器配置与外部工单缓冲区（`pending` / `queued_todo` / `routed` / `ignored`）；
  - 待办任务的生命周期管理归 `todo-web`（通过组合根注入的 `host.enqueueTodoTask` 与 `host.openTodoTask` 协作）；
  - 知识库检索丰富、Mandate 授权把关与 Agent 执行归 `router-web`（通过组合根注入的 `host.routeTrigger` 协作）；
  - 本机与远程 SSH 设备目录选择归 `fs-web`（通过组合根注入的 `host.listDir`、`host.createDir`、`host.devices` 驱动 `@ursi/directory-picker` 的 `DirCompleter`）。
- **位置契约优先**：每张外部工作单携带遵循 `@ursi/location` 规范的 `locationUri`（如 `file:///data/dev/ursi-flow` 或 `ssh://nm105/etc/dae`），跨模块流转只传位置契约 URI，不传裸路径。
- **自由标签（Free-form Tags）**：工单标签采用自由字符串数组（如 `['nm105', 'dae', 'netops', 'dns']`），不绑定死板固定维度，便于下游 `router-web` 与 `kb-web` 灵活检索匹配。

## 关键功能与验收

### 1. GitHub Issues 直连与适配器同步

仅保留 **GitHub Issues / PR Reviews (`github`)** 接入，支持直连 GitHub REST API 或使用内置示例池：

1. **直连 GitHub Issues**：在「+ 连接 GitHub Issues」弹窗输入 `owner/repo`、`owner/repo#123` 或完整 GitHub Issue URL（可选填 GitHub Token），直接拉取开放 Issues 或单条 Issue 并保留 `externalUrl` 直达链接。
2. **适配器配置与同步**：在「⚙ 适配器配置」弹窗中为适配器配置 `repo` (`owner/repo`) 与可选 `token`，点击侧边栏「↻」或单适配器「立即拉取」即可同步拉取并按 `externalId` 去重。

#### 验收

- 点击侧边栏「同步拉取（↻）」或单个适配器的同步按钮时，已配置 `repo` 的适配器直连 GitHub API 拉取，未配置 `repo` 的适配器从内置增量池拉取（按 `externalId` 去重，不覆盖已入列或已忽略的工单状态）。
- 支持通过「+ 连接 GitHub Issues / 录入工单」弹窗直连 GitHub 仓库或 Issue URL、手工录入单条工单或粘贴 JSON 数组批量导入。
- 带有 `externalUrl` 的工单在详情顶栏展示可点击的外部单号直达链接（新标签页打开 GitHub）。

### 2. 入列前校准（Pre-enqueue Calibration）与位置契约绑定

外部工单原始载荷往往标题口语化、缺少准确的执行目录或项目归属。工作区提供对照式「原始载荷 + 入列前校准区」：

#### 验收

- 左侧/上方展示不可篡改的外部平台原始信息（来源适配器、外部单号 `externalId`、发起人 `requester`、时间戳、原始报文 `rawBody`）。
- 校准区支持实时编辑并持久化：
  - 规范化任务标题 `title` 与紧急度 `priority`（`high` / `medium` / `low`）；
  - 关联项目名 `projectName`（入 `todo-web` 时自动匹配同名或同路径项目，不存在时自动创建）；
  - 自由标签列表 `tags`（支持回车/逗号快速增删标签）；
  - 目标执行位置 `locationUri`（支持直接输入 `file:///...` 或 `ssh://<device>/...`，且在注入 `host.listDir` 时可呼出 `DirCompleter` 浏览本机与远程 SSH 设备目录）。

### 3. 跨模块流转：加入 `todo-web` 跟踪与转交 `router-web`

所有跨模块动作严格通过 `MODULE-CONTRACT.md` 第 8 节的 `host` 函数注入与 `commands` 导出完成：

#### 验收

- **加入 Todo 跟踪**：调用 `host.enqueueTodoTask`，将外部单号、来源平台、发起人、位置 URI 与原始报文格式化为结构化 Markdown 写入 Todo 任务的 `log`，工单状态流转为 `queued_todo` 并记录 `linkedTodoTaskId`；界面展示「已在 Todo 中跟踪」标识与一键跳转 `todo-web` 按钮。
- **加入 Todo 并立即转交 Router**：先调用 `host.enqueueTodoTask` 获取 `taskId`，再调用 `host.routeTrigger`（携带 `todoTaskId`、`locationUri`、`tags`、`rawBody` 等）送入 `router-web`，工单状态流转为 `routed` 并同时记录 `linkedTodoTaskId` 与 `linkedRouterTicketId`。
- **批量入列**：侧边栏支持多选 `pending` 状态的工作单，点击「批量加入 Todo（N）」一次性将所选工单全部入列 `todo-web`。
- **右侧控制面板 Actions**：注册 `trigger.enqueue-todo`、`trigger.enqueue-and-route`、`trigger.route-only`、`trigger.open-todo`、`trigger.ignore` 动作；当组合根未注入对应 `host` 能力或目标模块未在当前 profile 启用（`!shell.enabled('todo')` / `!shell.enabled('router')`）时，`disabledReason` 明确给出禁用原因。
- **导出 Commands**：`createTriggerModule` 返回 `{ ...module, commands: { ingestExternalItem, openItem } }`，供外部模块或自动化测试直接注入新工单并定位。
