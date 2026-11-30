---
parent: ../..
references:
  - ../../../apps/todo-web/SPEC.md
  - ../../../apps/todo-web/server/HTTP.md
  - ../../../apps/kb-web/SPEC.md
  - ../../../apps/agy-web/SPEC.md
  - ../../../apps/pi-web/SPEC.md
  - ../../../packages/workspace-shell/MODULE-CONTRACT.md
---

# 任务路由：todo 任务单经 Router Agent 丰富后派发执行

todo-web 看板里的任务单往往只有一句话，项目、岗位、运维设备各不相同。任务路由解决的是：人把一条简短任务单交给 Router Agent，它从知识库（kb-web）提取相关知识、识别意图，把任务单丰富为上下文清晰的任务单，再经 prompt 接口转交给指定 Agent（agy / pi 的无头一次性任务）执行，执行结果与任务状态在 todo 闭环。人始终从看板观察进度，机器替代的只是「翻知识、写清任务、找对人」这一段。

## 定位：Router 是 agent 角色，不是服务

Router = 三件东西，零新增进程、零新增存储、零新增端口：

1. **一份 agent 定义**（instruct 模板 + kb 检索协议 + 输出 schema + 完成契约），装进 pi / agy home 的 agents 清单，仓库交付定义内容与安装说明。
2. **todo-web 前端的一段编排纯函数**（两跳派发 + 回写），与 kb-web 划线返工走 `host.prompt` 是同一模式：发起方前端持有编排逻辑。
3. **组合根一条注入边**：`host.routePrompt` 接到 agy（及后续 pi）的 `commands.prompt`。

这个形态是被事实决定的：

- kb-web 的 `/api/catalog` 与 `/api/docs` 在规格里本就写明「供 Router Agent 调用」，消费者是进程外的 agent，agent 用自身工具直调 HTTP 即可，编排壳不代理、不预检索。
- 路由过程没有任何需要自己持有的状态：任务事实归 todo（SQLite），知识归 kb（Git HEAD），会话与任务记录归 agy / pi（各自 home）。路由过程记录写进任务自身的 `log` 字段，executor 会话引用写进 `artifacts`。没有第二份任务副本，没有新表。
- 「知识够不够、能不能路由」是模型判断，天然属于 agent；看板只负责触发、传值、回写与展示。

被排除的形态与理由：

- **独立 app（router-web）**：路由过程零持久状态，为一段编排建进程违反「基座是契约不是服务」。
- **todo-web Rust 服务端编排**：让数据模块去调知识库 HTTP 再调 agent prompt，把跨模块流程塞进数据归属方；服务端间 HTTP 互调在本仓库只有 tmux→fs 查设备清单一个先例。
- **一跳方案（把「先查知识库」写进 executor 的 instruct）**：两跳让 router 用轻快模型、以 `jsonSchema` 拿结构化判定（可否路由、选哪个 executor、引用了哪些知识），知识检索不挤占 executor 的执行上下文，且看板能在派发前把不可路由的任务拦成 blocked。
- **Flow 管线**：per-task、人工触发的小管线套 Flow（选包、变量、运行记录）是过度设计。未来若要定时自动派发，`prompt(agentName, instruct)` 执行器契约与 Flow 引擎是现成载体，届时另议。

## 数据归属

| 归属 | 内容 |
| --- | --- |
| todo-web（SQLite，`todo-core` 唯一定义实体） | 任务事实、路由过程记录（`log` 的「## 路由」段）、executor 会话引用（`artifacts` 存 `agy:<sessionId>` / `pi:<sessionId>`）、状态推进。零 schema 变更，只有写入语义约定 |
| kb-web（Git HEAD） | 知识，只读。接口已有，不改 |
| agy-web / pi-web | router 第一跳与 executor 第二跳的会话与任务记录，归属各自 home 与 task 注册表 |
| pi / agy home 的 agents 清单 | router agent 定义文件（用户数据，仓库只交付定义内容） |
| todo-web 前端 `route/` 目录 | 两跳编排纯函数与 host 函数形状声明 |

`todo-core` 实体不动；服务端只补一个与 `result/append` 对称的追加接口（见下文契约清单）。

## 流转链路

```text
人点「route」（任务详情，pending 状态）
  │
  ├─ 第一跳：router agent（经 agy --print + jsonSchema，wait: true）
  │    输入：任务原文 + tags + 项目位置 URI + kb 检索协议
  │    agent 调 /api/catalog（按 project:/role:/device: 标签）与 /api/docs（按 path#章节 切片）
  │    输出：{ executable, reason?, enrichedInstruct, refs[], executor: { target, cwd, agentName? } }
  │
  ├─ executable=false ──→ 回写 blocked + blocked_reason + log「## 路由」段（含 refs），结束
  │
  └─ executable=true
       ├─ PUT 任务：状态 in_progress（assignee 由状态机记执行者）
       ├─ POST log/append：追加「## 路由」段（refs、executor 目标）
       ├─ 第二跳：executor agent（wait: false，后台运行）
       │    instruct = enrichedInstruct + 完成契约（taskId + todo HTTP 用法）
       │    cwd = 项目位置 URI 解析出的本机目录
       │    成功：artifacts 追加 agy:<sessionId> / pi:<sessionId>，log 追加派发记录
       │    失败（服务不在、校验不过）：回写 blocked，结束
       │
       └─ executor 完成后按完成契约自调 result/append 并迁移 done
            看板完成提醒（提示音 + 刷新）告知人；agent-web 出现执行会话卡片
```

失败与兜底语义全部复用 todo 状态机，不新增机制：

- **不可路由**（意图不明、知识不足、远程项目）：第一跳即 blocked，`blocked_reason` 说明原因与已检索的 refs，人改写任务或补知识后重试。
- **executor 超时 / 出错 / 忘了回写**：任务停留 in_progress，人从 agent-web 卡片或看板发现，在详情面板人工补结果、推进状态。人工兜底是正式失败路径，不是异常。重试就是人再点一次「route」。
- **防重入**：动作仅对 pending 任务可用；第一跳运行期间按钮禁用。
- **远程项目**：项目位置是 `ssh://` 时动作直接给出禁用原因「远程目录任务暂不支持派发」。无头 agy / pi 都在本机 cwd 运行，远程执行通道等真实需求出现再设计。
- 第二跳用 `wait: false` 是有意的：agy / pi 服务端子进程独立运行，前端关页不断执行；断掉的只有回写，由完成契约或人兜底。

## Router agent 定义要点

定义内容随本设计维护，安装到 home 后即生效。instruct 骨架：

1. **输入**：任务原文、tags、项目位置 URI。
2. **kb 检索协议**：先 `/api/catalog?tag=project:<x>`、`tag=device:<y>` 确定检索（任务 tags 直接映射 kb 三维标签词表，词表命中是确定性检索，意图补全交给模型），再 `/api/docs?paths=<path>#<章节>` 精确切片，禁止整篇长文进上下文。
3. **判定与输出**：按 jsonSchema 返回。`enrichedInstruct` 必须自含上下文（背景、约束、验收口径、refs 出处），不得依赖 router 自己的会话记忆；`executor.cwd` 只允许 `file:///`（本机），`target` 按任务性质在 agy / pi 中选择。
4. **纪律**：router 只读不写——不写 todo、不写知识库工作区，只产出判定。

完成契约（附在第二跳 instruct 末尾）：告知 executor 任务的 taskId、todo 服务地址与 `result/append`、状态迁移的用法，要求完成后自写结果并迁移 done；无法完成时写原因迁移 blocked。

## 契约与接线清单

前置缺口（均为小改，不引入新概念）：

- **todo 服务端新增 `POST /api/tasks/{id}/log/append`**：与 `result/append` 完全对称（空文本 400、404、不触发状态机）。编排壳与 agent 都追加 log 时避免 PUT 整字段覆盖人工编辑的竞争。
- **todo `PUT /api/tasks/{id}` 放开 `artifacts` 写入**：派发后要记 executor 会话引用；`assignee` 维持现状（由状态机在迁移时管理），`content` / `due` 仍不开放。
- **pi-web 导出 `commands.prompt`**（fetch 封装 `POST /api/pi/api/session-tasks`，服务端已有）：否则「指定 agent」只剩 agy 可选。pi 的 session-tasks 无 `jsonSchema`，所以第一跳固定经 agy；pi 只作 executor 通道。契约形状不锁死绑定，未来 pi 补 schema 后可放开。

接线（全部走 MODULE-CONTRACT 第 8 节，无新边型）：

- `apps/todo-web/web/src/route/`：路由输出 schema 与 TS 类型、两跳编排纯函数（单测覆盖可路由 / 不可路由 / 派发失败三条路径）。
- `apps/todo-web/web/src/module.tsx`：工厂 options 增 `host.routePrompt(req)`（形状同 agy 的 prompt 返回 `{ sessionId, answer, structured }`）；任务详情工具条加「route」动作，注册成控制面板 action 的确认文案带出目标 executor 与 cwd。
- `apps/shell-web/src/registry.tsx`：`createTodoModule` 注入 `routePrompt`（内部按 `executor.target` 分派到 `agyModule.commands.prompt`，pi 通道就绪后加分支）；WIRES 登记 `todo → agy`、`todo → pi`。
- 未注入 `routePrompt`（独立入口）时「route」禁用并注明原因。

## 分阶段交付与验收

**阶段 1：契约、agent 定义与第一跳（丰富与判定）**
- 交付：`log/append` 接口、`artifacts` 写入放开、todo 的 host 形状与编排函数、「route」动作（仅第一跳：回写 blocked 或 in_progress + log 路由段）、router agent 定义装进 home、本文档与各 SPEC 同步。
- 验收：kb 存在带 `project:` / `device:` 标签文档时，对本机项目 pending 任务点「route」，任务变 in_progress、log 出现「## 路由」段含 refs 与丰富后任务单；ssh 项目与知识不足任务变 blocked 且原因可读；无注入时动作禁用带原因；`log/append` 空文本 400、404、不触发状态机。

**阶段 2：第二跳派发与执行闭环（agy 执行）**
- 交付：编排壳自动派发第二跳、完成契约、artifacts 记 sessionId。
- 验收：端到端一单：pending → route → in_progress（log 含派发记录、artifacts 含 `agy:<id>`）→ agent-web 出现执行卡片 → agent 完成后任务自动 done、result 非空、完成提醒触发；agy 服务停止时派发失败任务回 blocked；executor 超时不回写 → 任务停 in_progress，人工补结果可行。

**阶段 3：pi 执行通道**
- 交付：pi-web `commands.prompt` 导出、组合根分派 pi 分支。
- 验收：router 输出 `target: 'pi'` 的任务派给 pi 执行，pi 会话卡片出现在 agent-web，回写闭环同阶段 2；agy / pi 均未启用时动作禁用带原因。

## 边界与不做的事

- 不建 router 服务、守护进程、任务队列、事件总线；不做向量检索（kb-web 明确不建，catalog 关键词 + 标签词表够用）。
- 不做自动轮询待办库派发、多 agent DAG 编排、Flow 化。
- router agent 定义随仓库版本化的自动分发（home 配置管理）是另一个问题，本轮不做。
- agent 身份与鉴权不做（可信内网，仓库明文豁免）。
