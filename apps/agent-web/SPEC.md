---
parent: ../../SPEC.md
references:
  - ../../packages/workspace-shell/MODULE-CONTRACT.md
  - ../../packages/location/SPEC.md
  - ../pi-web/SPEC.md
---

# agent-web（Agent 活跃会话观察台）

## 功能意图

在工作区主区域以卡片列表平铺展示当前所有活跃的 Agent 会话（如 `pi`、`agy` 等），帮助用户一眼看清全局 Agent 的执行意图、所在项目、对话轮次、Token 消耗与实时输出/等待状态。

遵循「基座是契约不是服务」原则：本模块不持有自己的后端服务或数据库，也不复制会话事实。各 Agent 的活跃会话事实留在其归属模块（已接入 `pi-web` 与 `agy-web` 的 `/api/sessions` 与 `/api/sessions/events` 集合流），跨模块跳转（在 `pi` 打开对话、在 `agy` 打开 TUI 会话、在 `fs-web` 定位项目目录、在 `tmux-web` 打开终端）全部由组合根 `shell-web/src/registry.tsx` 注入。

## 关键功能与验收

### 活跃会话卡片契约

每张活跃会话卡片（`AgentSessionCardModel`）包含以下四个核心维度：

1. **Agent 类型与载体**：
   - `agentType`：`'pi' | 'agy' | string`（标识执行的 Agent 类型，首期接入 `'pi'`）。
   - `carrier`：`'web' | 'cli' | 'task' | 'subagent'`（区分界面发起、终端 CLI、一次性任务或子会话），并附带当前模型名（`model`）与可选 `tmuxPane`。
2. **会话标题与意图描述**：
   - `title`：显式会话名（`name`），未命名时取首条用户提问的紧凑摘要。
   - `intentSummary`：最近一轮用户指令缩写（`latestMessage`，最多 120 字），与 `firstMessage` 配合展示用户初始意图与当前轮次的演进。
3. **会话累计状态**：
   - `locationUri`：遵循 `@ursi/location` 的位置契约 URI（如 `file:///abs/path`），卡片展示项目目录末级名与路径。
   - `startedAt`：会话开始时间戳，展示相对运行时长与起始时刻。
   - `completedTurns`：已完成的对话回合数。
   - `tokens`：累计 Token 消耗（`total`、`input`、`output`、`cacheRead`、`cacheWrite`）与当前上下文水位（`contextTokens`）。
4. **会话当前细粒度状态与 I/O TPS**：
   - **output 状态**（`thinking` | `talking` | `tool_calling`）：高亮展示当前输出子状态，并显示 `In: <inputTokens> tok | Out: <outputTps> t/s` 实时速率条。
   - **wait 状态**（`wait_tool` | `wait_user` | `wait_llm`）：展示等待子状态、正在执行的工具名与参数摘要（`wait_tool`）、交互确认类型（`wait_user`）及等待持续时间。

### 页面与外壳接入

#### 验收

- 导出 `@ursi/agent-web/module` 与 `@ursi/agent-web/module.css`，模块 `id` 为 `'agent-web'`，选中类型 `context.kind` 为 `'agent.session'`。
- 侧边栏（`AgentSidebar`）：按当前设计要求主体留空，仅通过 `SidebarFrame` 在折叠窄条上提供活跃会话数与输出中数量摘要。
- 主工作区（`AgentWorkspace`）：顶栏提供总活跃数、输出中（Output）、等待中（Wait）、累计 Token 汇总及状态筛选（全部 / 输出中 / 等待中）与关键词搜索；主体以响应式 CSS Grid 平铺展示活跃会话卡片，卡片列表按会话启动时间（`startedAt`）降序排列，保持卡片位置固定、不随运行状态切换而跳动。
- 点击卡片选中会话并发布到外壳全局选中（`agent.session`）；双击卡片或点卡片上的「打开会话」通过组合根注入的 `host.openPiSession` / `host.openAgySession` 跳转到 `pi` 或 `agy` 模块对应会话；点项目目录或右侧控制面板动作可通过 `host.openInFiles` / `host.openTerminal` 联动文件管理器与终端。
- 模块工厂 `createAgentModule` 接收 `host.promptAgy` 与 `host.promptPi`，对外导出统一的 `commands.dispatch(req)` 与 `commands.openSession(target)`，承接 `Assignment & Executor` 统一执行派发契约。
- 样式全部包裹在 `.agent-module` 容器作用域下，沿用工作区纯灰度、直角、衬线标题 + 等宽数据的视觉契约。
