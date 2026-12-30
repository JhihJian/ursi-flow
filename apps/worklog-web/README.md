# worklog-web 工作日报（v0.1.0）

以**目录 + 纯文本 Markdown** 存储工作记录，提供极简 CLI（给 Agent 与人用）、递归索引校验器和工作日报 Web 界面。

## 目录与 `OUTLINE.md` 规范

默认数据目录为 `~/.ursi/worklog`（可用 `WORKLOG_DIR` 或 `URSI_HOME` 覆盖）。

每个工作主题对应一个目录：`开始日期[-可选工作项目]-简短工作主题[-结束日期]`

- `20261230-ursiflow-工作日报web开发`
- `20261230-ursiflow-工作日报web开发-20261231`
- `20261230-内网dns排查`

目录下必须存在 `OUTLINE.md`，包含顶部 YAML 元信息（`status: active|done|paused|dropped`）与固定顺序的四个二级章节：

1. `## 完结总结`（置顶）
2. `## 意图与目标`
3. `## 时间线`
4. `## 相关文件索引`

工作目录内其他所有 `.md` 文件必须能从 `OUTLINE.md` 通过相对 Markdown 链接递归到达。

## Agent 极简记录命令

```bash
# 创建工作目录与 OUTLINE.md 骨架
node apps/worklog-web/server/src/cli.ts new 工作日报web开发 --project ursiflow

# 校验目录命名、OUTLINE.md 格式、断链、越界与递归索引
node apps/worklog-web/server/src/cli.ts check

# 列出工作记录与问题数
node apps/worklog-web/server/src/cli.ts list

# 标记完结并补齐目录结束日期
node apps/worklog-web/server/src/cli.ts finish 20261230-ursiflow-工作日报web开发
```

## 启动与验证

```bash
# 服务端（监听 0.0.0.0:8102）
npm run start -w @ursi/worklog-web-server

# 前端独立开发
npm run dev -w @ursi/worklog-web

# 测试、类型检查与构建
npm run test:worklog-web
npm run typecheck -w @ursi/worklog-web-server
npm run build:worklog-web
```

已接入 `shell-web`（默认 `work` profile，代理前缀 `/api/worklog`）与 `deploy/services.json`。

## agy 集成与软链接安装

`apps/worklog-web/agy/` 集中维护 `agy` 的 Skill、Hook 与 plugin 配置，通过软链接安装到本机：

```bash
ln -sfn /Users/jhihjian/data/github/ursi-flow/apps/worklog-web/agy ~/.gemini/config/plugins/worklog
ln -sfn /Users/jhihjian/data/github/ursi-flow/apps/worklog-web/agy/skills/worklog ~/.agents/skills/worklog
```

- `SessionStart`：自动注入当前项目相关的 `active` 工作清单。
- `PostToolUse`（`write_file|edit_file`）：仅在修改 `~/.ursi/worklog/` 下文件时触发 `cli.ts check`，即时提示断链、越界、缺章节或孤立文件。
