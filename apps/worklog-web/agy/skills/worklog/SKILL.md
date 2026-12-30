---
name: worklog
description: 用目录与 OUTLINE.md 管理 worklog-web 工作日报。在开始主题级工作、延续历史工作查上下文、补充阶段进展或完结工作时使用。
---

# worklog 工作日报（Agent 操作指南）

所有工作记录存放在 `~/.ursi/worklog`（可用 `WORKLOG_DIR` 覆盖），纯目录 + Markdown，无数据库。

## 何时查、何时写

- **查**：新会话启动或接到可能延续前序工作的任务时，先看轻量列表 `list --status active`，命中后再读对应目录的 `OUTLINE.md`（优先看顶部的「完结总结」和「时间线」）。严禁全量扫描所有目录正文。
- **写**：只记录**主题级 / 意图级**工作，零散问答不记。
  - 开工新主题：创建目录与 `OUTLINE.md` 骨架。
  - 阶段进展、关键决策或新增子文档：直接编辑 `OUTLINE.md`（更新总结、追加时间线、在「相关文件索引」挂接相对链接）。
  - 完结交付：补齐「完结总结」，执行 `finish` 将状态置为 `done` 并补齐目录结束日期，再执行 `check` 确保无断链、无越界、无孤立 `.md`。

## 目录命名与 `OUTLINE.md` 固定格式

目录命名：`<开始日期>[-<工作项目>]-<简短工作主题>[-<结束日期>]`

- 示例：`20261230-ursiflow-工作日报web开发`
- 完结后：`20261230-ursiflow-工作日报web开发-20261231`

`OUTLINE.md` 必须包含顶部 YAML 元信息与固定顺序的四个二级章节：

```markdown
---
status: active
start: 2026-12-30
end:
project: ursiflow
title: 工作日报web开发
---

## 完结总结

（一句话结论或当前最新进展，以及可验收结果。）

## 意图与目标

- 背景与预期达成的结果。

## 时间线

- 2026-12-30 13:00 开始工作。

## 相关文件索引

- [设计方案](./design.md)
```

- `status` 仅允许：`active`、`done`、`paused`、`dropped`。
- 目录下其他所有 `*.md` 文件必须能从 `OUTLINE.md` 通过相对 Markdown 链接递归到达。

## 常用命令

```bash
CLI=/Users/jhihjian/data/github/ursi-flow/apps/worklog-web/server/src/cli.ts

# 查进行中记录
node "$CLI" list --status active

# 建新主题目录与 OUTLINE.md
node "$CLI" new "<简短主题>" --project <项目名>

# 校验单个目录或全部目录
node "$CLI" check [目录名]

# 标记完结并补齐结束日期
node "$CLI" finish <目录名>
```

## 本机软链接安装

- Plugin（含 hooks 与 skills）：`~/.gemini/config/plugins/worklog -> /Users/jhihjian/data/github/ursi-flow/apps/worklog-web/agy`
- Skill：`~/.agents/skills/worklog -> /Users/jhihjian/data/github/ursi-flow/apps/worklog-web/agy/skills/worklog`
