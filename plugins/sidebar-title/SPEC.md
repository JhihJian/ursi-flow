---
parent: ../../SPEC.md
references:
  - ../../apps/pane-web/SPEC.md
---

# 侧边栏标题与状态插件（sidebar-title）

## 功能意图

`pane-web` 通过读取 `tmux` 原生会话属性展示侧边栏列表，不直接解析各 Agent 的私有日志或数据库。`sidebar-title` 规定了任意交互式终端或 CLI Agent 向 `pane-web` 暴露**会话标题**与**运行状态**的通用协议，并提供 `agy` 与 `pi` 的开箱即用实现。

## 协议约定

只要当前进程运行在 `tmux` 窗格内（环境变量 `TMUX_PANE` 非空），Agent 的生命周期插件或扩展只需向当前窗格所属会话写入两个 `tmux` 用户选项：

| 选项 | 允许值 | 语义 | 触发时机 |
| --- | --- | --- | --- |
| `@status` | `running` / `idle` | 指示侧边栏绿点（忙碌）或灰点（等待输入） | 开始思考/调用工具时写 `running`；会话启动或回合结束时写 `idle` |
| `@title` | 单行纯文本（建议不超过 120 字） | 指示侧边栏显示的会话标题 | 收到用户输入或会话主题确定时写入（剥离包装标签与多余换行） |

### 验收

- 未处于 `tmux` 环境（`TMUX_PANE` 缺失）或 `tmux` 写入失败时静默忽略，绝不阻断 Agent 主循环。
- 任何需要拦截确认的钩子（如 `PreToolUse`）必须始终放行，不改变原有工具执行决策。

## Agent 适配清单

1. **Antigravity CLI（`agy/`）**：以 v2 插件形式（`plugin.json`、`hooks.json`、`hook.mjs`）部署到 `~/.gemini/config/plugins/sidebar-title`（或工作区 `.agents/plugins/sidebar-title`），监听 `SessionStart`、`PreInvocation`、`PreToolUse`、`PostToolUse`、`PostInvocation`、`Stop` 写入 `@status` 与 `@title`。
2. **Pi Coding Agent（`pi/`）**：以 Pi 扩展（`extension.ts`）形式通过 `-e` 参数注入或放入 `~/.pi/agent/extensions/`，监听 `session_start`、`agent_start`、`agent_end` 与 `input` 写入 `@status` 与 `@title`。

## 归属

- 父级：[ursi-flow](../../SPEC.md)。
- 服务对象：[pane-web](../../apps/pane-web/SPEC.md)。
