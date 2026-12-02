# kb-hook 使用说明

`kb-hook` 通过 Antigravity 生命周期 Hook（`SessionStart` / `PreInvocation` / `Stop`）对接 `kb-server` 的异步提炼队列，实现“执行前召回提示 + 回合后异步沉淀”。

## 1. 挂载到 Antigravity

将 [hooks.example.json](hooks.example.json) 中的配置合并到 `~/.gemini/config/hooks.json`（全局生效）或项目 `.agents/hooks.json`，并将命令路径替换为本机仓库的绝对路径。

环境变量（可选）：
- `KB_WEB_API_URL`：默认 `http://127.0.0.1:8098/api`（若通过网关反代可设为 `http://127.0.0.1:<port>/api/kb-web`）。
- `KB_HOOK_TIMEOUT_MS`：默认 `800` ms（超时即 fail-open 放行，不阻塞对话）。

## 2. 配置后台提炼命令（`kb-server` 侧）

在启动 `kb-web-server` 的环境中设置 `KB_HOOK_EXTRACT_CMD`，例如调用本地无头 Agent 配合 `kb` / `kb-mcp` 对传入 `stdin` 的回合切片 JSON 进行检索查重并 `kb submit`：

- `kb-server` 执行该命令时会自动注入 `KB_HOOK_WORKER=1`、`KB_REPO_URI`、`KB_HOOK_CONVERSATION_ID`、`KB_HOOK_TURN_ID` 与 `KB_HOOK_CWD`。
- 任何带 `KB_HOOK_WORKER=1` 的子进程触发 Hook 时都会直接静默放行，不会形成递归死循环。
