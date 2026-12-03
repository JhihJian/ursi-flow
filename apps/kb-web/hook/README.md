# kb-hook 使用说明

`kb-hook` 通过 Antigravity 生命周期 Hook（`SessionStart` / `PreInvocation` / `Stop`）对接 `kb-server` 的异步提炼队列，实现“执行前召回提示 + 回合后异步沉淀”。

## 1. 挂载到 Antigravity

将 [hooks.example.json](hooks.example.json) 中的配置合并到 `~/.gemini/config/hooks.json`（全局生效）或项目 `.agents/hooks.json`，并将命令路径替换为本机仓库的绝对路径。

环境变量（可选）：
- `KB_WEB_API_URL`：默认 `http://127.0.0.1:8098/api`（若通过网关反代可设为 `http://127.0.0.1:<port>/api/kb-web`）。
- `KB_HOOK_TIMEOUT_MS`：默认 `800` ms（超时即 fail-open 放行，不阻塞对话）。
- `KB_REPO_URI`：可选指定目标卡片盒 URI（如 `file:///abs/path/to/repo/.kb`），透传给 `kb-server` 以在多工作区下精准写入对应仓库；未设置时使用 `kb-server` 当前绑定的仓库。

## 2. 配置后台提炼命令（`kb-server` 侧）

仓库已内置开箱即用的提炼包装脚本 [kb-extract.mjs](kb-extract.mjs)，在启动 `kb-web-server` 的环境中配置：

```bash
export KB_HOOK_EXTRACT_CMD="node /path/to/ursi-flow/apps/kb-web/hook/kb-extract.mjs"
```

相关环境变量：
- `KB_HOOK_AGENT_CMD`：可选，指定无头 Agent 命令（默认 `agy -p`，也可设为 `pi -p` 等从 `stdin` 接收 Prompt 的命令）。
- `KB_HOOK_EXTRACT_TIMEOUT_MS`：可选，单次提炼子进程超时（默认 `90000` ms），超时即强杀子进程并返回错误，防止阻塞串行队列。
- `KB_HOOK_STRICT_CWD`：设为 `1` 时，若请求未显式指定 `repoUri` 且 `cwd` 与当前绑定仓库目录不匹配，则跳过写入（`skipped_cwd_mismatch`）。
- `kb-server` 执行 `KB_HOOK_EXTRACT_CMD` 时会自动注入 `KB_HOOK_WORKER=1`、`KB_REPO_URI`、`KB_HOOK_CONVERSATION_ID`、`KB_HOOK_TURN_ID` 与 `KB_HOOK_CWD`。
- 任何带 `KB_HOOK_WORKER=1` 的子进程触发 Hook 时都会直接静默放行，不会形成递归死循环。
