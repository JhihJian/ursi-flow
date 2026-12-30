# worklog-web 设计方案与实现映射（v0.1.0）

## 1. 背景与取舍

原 `todo-web` 采用 SQLite、`ursi-id` 关系树与多步 JSON 事务命令，记录一次日常工作需要检索、判断父子关系、预演与提交，操作繁琐导致停用。

`worklog-web` 的设计取舍：

- **纯目录 + Markdown 代替数据库**：Agent 直接用文件编辑工具写文档，天然兼容 Git 与任何编辑器。
- **单主题单目录**：目录名自带起止日期、可选项目与主题，不依赖额外索引库就能按时间与项目浏览。
- **固定 `OUTLINE.md` 结构**：总结置顶，阅读成本最低；元信息展示状态，便于快速筛查进行中/已完成事项。
- **递归可达校验代替手工维护目录树**：参考 `ursi-agent/scripts/check_docs.py` 的思路，从 `OUTLINE.md` 做 BFS，自动发现断链、越界与孤立 `.md` 文件。

## 2. 模块结构

```text
apps/worklog-web/
├── SPEC.md                    # 顶级验收契约
├── server/
│   ├── package.json           # @ursi/worklog-web-server
│   ├── tsconfig.json
│   ├── src/
│   │   ├── core/
│   │   │   ├── types.ts       # 领域类型
│   │   │   ├── parse.ts       # 目录名解析、frontmatter 与固定章节解析
│   │   │   ├── check.ts       # 链接提取与 BFS 递归索引校验
│   │   │   └── store.ts       # 工作目录扫描、安全读取、创建与完结
│   │   ├── cli.ts             # Agent / 人工极简命令行 (new/check/finish/list)
│   │   └── server.ts          # 基于 @ursi/http-server 的 HTTP 服务
│   └── test/
│       └── core.test.ts       # 核心解析、递归校验与 API 单测
└── web/
    ├── package.json           # @ursi/worklog-web
    ├── tsconfig.json
    ├── vite.config.ts
    ├── index.html
    └── src/
        ├── api.ts             # API 客户端（兼容相对前缀）
        ├── types.ts           # 前端类型
        ├── markdown.tsx       # 零依赖轻量安全 Markdown 渲染器
        ├── store.tsx          # React Context 状态管理
        ├── sidebar.tsx        # 接入 SidebarFrame 的侧边栏
        ├── workspace.tsx      # 日报/列表/校验视图与详情阅读器
        ├── module.tsx         # shell-web 模块导出
        ├── module.css         # 作用域化样式（灰度简洁风格）
        ├── standalone.css     # 独立入口样式
        └── main.tsx           # 独立运行入口
```

## 3. 核心数据与校验规则

### 3.1 目录名解析规则

按 `-` 切分目录名：

1. 首段必须匹配 `^\d{8}$` 且为合法公历日期，作为 `startDate`。
2. 若段数大于 1 且末段匹配 `^\d{8}$` 且为合法公历日期，提取为 `endDate`。
3. 中间剩余段：
   - 若段数 `>= 2` 且首段匹配 `^[a-zA-Z][a-zA-Z0-9_.]*$`，则该段为 `project`，其余段以 `-` 拼接为 `topic`。
   - 否则全部以 `-` 拼接为 `topic`，`project` 为空。

### 3.2 `OUTLINE.md` 模板

```markdown
---
status: active
start: 2026-12-30
end:
project: ursiflow
title: 工作日报web开发
---

## 完结总结

（待完结；当前一句话进展。）

## 意图与目标

- 背景与目标

## 时间线

- 2026-12-30 13:00 启动工作

## 相关文件索引

- 暂无子文档
```

### 3.3 校验错误码

| 代码 | 级别 | 含义 |
| --- | --- | --- |
| `INVALID_DIR_NAME` | error | 目录名不符合命名格式 |
| `MISSING_OUTLINE` | error | 缺少 `OUTLINE.md` |
| `MISSING_STATUS` | error | frontmatter 缺少 `status` |
| `INVALID_STATUS` | error | `status` 不在 `active/done/paused/dropped` 中 |
| `MISSING_SECTION` | error | 缺少某个固定二级章节 |
| `SECTION_ORDER` | warning | 固定章节顺序与约定不一致 |
| `OUTSIDE_DIR` | error | 使用 `file://` 或相对路径逃逸工作目录 |
| `BROKEN_LINK` | error | 相对链接目标文件不存在 |
| `UNREACHABLE` | warning | 目录下存在无法从 `OUTLINE.md` 递归索引到的 `.md` 文件 |

## 4. HTTP API 与部署

- 默认监听：`0.0.0.0:8102`（环境变量 `WORKLOG_WEB_HOST`、`WORKLOG_WEB_PORT`）
- 数据目录：`WORKLOG_DIR`（默认 `$URSI_HOME/worklog` 或 `~/.ursi/worklog`）
- `shell-web` 代理前缀：`/api/worklog` -> `http://127.0.0.1:8102`（去掉前缀）
- 端点：
  - `GET /api/health`
  - `GET /api/worklogs?q=&project=&status=&date=`
  - `GET /api/worklogs/:id`
  - `GET /api/worklogs/:id/file?path=<relPath>`
  - `GET /api/check`

## 5. 测试映射

| 规格条款 | 测试用例（`server/test/core.test.ts`） |
| --- | --- |
| 目录命名解析（含/不含项目、含/不含结束日期、非法名称） | `parseDirName` 多组用例 |
| `OUTLINE.md` 元信息与固定章节顺序 | `parseOutline` 正常/缺章节/乱序/非法状态 |
| 递归索引可达性、断链、越界、跳过代码块 | `checkWorklogDir` 正常嵌套链接/孤立文件/断链/越界/代码块忽略 |
| 创建、完结、列表筛选与路径穿越拦截 | `store` 与 HTTP 端到端测试 |
