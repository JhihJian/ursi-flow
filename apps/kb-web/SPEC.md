---
parent: ../../SPEC.md
depends-on:
  - ../../packages/location/SPEC.md
  - ../../packages/workspace-shell/MODULE-CONTRACT.md
references:
  - server/HTTP.md
---

# kb-web 知识库把关台

## 功能意图

管理一份本机 Git 托管的结构化 Markdown 知识库（默认 `file://<URSI_HOME>/kb`），只解决一件事：**让体系化文章（原理与全局架构）与原子词条（现场参数、规程与实战避坑）在同一套目录树中有序生长，让 Router Agent 既能看全局又能按节/按卡精准检索，让人类以最低成本把关每一条改动。**

遵循「基座是契约不是服务、一个模块只做一件事」原则：

- **单一真源与 Git/GitHub 读写隔离**：知识真源是本机 Git 托管的知识库目录（可绑定/克隆私有 GitHub 仓库），不建业务数据库、不建向量库。对外供 Router Agent 调用的目录检索（`/api/catalog`）与文档读取（`/api/docs`）**永远只读 `Git HEAD`（`main` 已合入态）**。Agent 编写/修改知识时自行拉分支并通过 `gh pr create` 提交 PR（或在本地工作区保留草稿），在人工审阅通过门禁并 `Approve`（Merge PR 或单文件 commit）前绝不进入检索视野。
- **双速双层知识模型（体系长文 + 原子词条 + 专题总纲）**：
  - **专题总纲（`<dir>/INDEX.md`）**：每个专题目录的入口地图，说明顶层原则、整体架构与各篇阅读路由，在目录树与检索结果中自动置顶标识；
  - **体系长文（`kind: article`）**：承载慢变量（原理、架构边界、设计取舍），不限全文总行数，强制用 `##` 二级标题划分逻辑章节；人顺着大纲连贯精读，Router Agent 通过 `/api/catalog` 查看章节骨架并通过 `/api/docs?paths=xxx.md#章节` 按节精确切片读取；
  - **原子词条（`kind: card`，默认）**：承载快变量（设备参数、标准步骤、单点排障避坑），限制单篇 ≤ 150 行，支持按项目/岗位/设备三维标签交叉拼装，并在积累后通过 `Tidy` 归纳升华进体系长文。
- **仓库级 `AGENTS.md` 维护规范**：初始化知识库根目录时自动生成 `AGENTS.md`，明确定义知识结构规则（双体裁模型、Frontmatter 规范、行数门禁）与 GitHub PR 协作方法（禁止直接提交 `main`，应拉分支并用 `gh pr create` 提 PR），供所有主流 Agent 在该目录工作时直接读取遵守；根目录 `AGENTS.md`、`README.md` 与以 `.` 开头的隐藏目录（如 `.github/`）不作为知识条目进入检索、目录树、待审列表或门禁校验。
- **GitHub 仓库引导与 PR 评审工作台**：
  - 支持在配置/初始化弹窗中从已有 GitHub 仓库 `git clone`，或为本地仓库绑定 `origin` 远端并一键 `Pull` 同步；
  - 侧边栏直接展示当前仓库的 **Open PRs**（通过本机 `gh` CLI 获取），支持查看 PR 变更文件、Diff 与门禁校验结果，并对 PR 内容做行内划线批注，通过 `host.dispatchAgent`（支持选择 `pi` / `agy`）派发 Agent 到对应 PR 分支原地返工并 push，最终一键 **Approve & Merge PR**（原子合入 `main` 并同步本地 `HEAD`）；同时保留本地工作区「待审变更」兜底。

## 关键功能与验收

### 双体裁结构与门禁校验

每个知识文档是一个相对根目录的 `.md` 文件（支持任意多级嵌套目录，如 `netops-gateway/INDEX.md`、`netops-gateway/01-architecture.md`、`netops-gateway/runbooks/device-nm105.md`），顶部包含 YAML Frontmatter：

```yaml
---
kind: article                              # 可选：card（默认，原子词条）| article（体系化长文）
title: 网关流量分流原理与链路设计
when: 需要理解网关整体分流逻辑、透明代理原理或评估架构变更影响时必读
tags: [project:ursi-flow, role:netops]
---
```

#### 验收

- 门禁校验器（Linter）对所有待 `Approve` 入库的非删除 `.md` 文件强制执行公共检查与分体裁检查：
  1. **公共检查**：存在合法的 `---` Frontmatter 块；`kind` 若声明只能是 `card` 或 `article`（缺省为 `card`）；`title` 非空单行；`when` 非空；`tags` 至少包含 1 个非空标签；正文非空。
  2. **`card`（原子词条）检查**：整文件总行数不超过 **150 行**（超长报错提示精简拆分，或将体系长文声明为 `kind: article`）。
  3. **`article`（体系长文）检查**：不限制全文总行数，但正文（围栏代码块之外）必须至少包含 **1 个 `## ` 二级标题** 划分逻辑章节，且单个 `## ` 章节行数不超过 **200 行**（防止出现无结构万字泥潭）。
- 任一校验未通过时，界面展示具体错误项，`Approve` 入库按钮禁用，服务端 `POST /api/changes/approve` 返回 `422 lint_failed` 且不生成 Git 提交。
- 路径含 `..`、非 `.md` 后缀、指向 `.git/` 内部或经符号链接逃逸出知识库根目录的读写请求一律返回 `400` / `403`。

### Router Agent 只读检索与章节切片接口（仅读 `Git HEAD`）

#### 验收

- 知识库根目录尚无任何 Git 提交（空仓）时，`GET /api/catalog` 与 `GET /api/search` 返回空数组、`headSha: null`，不报错。
- **极简单一检索接口抽象（`GET /api/search?q=<query>&limit=<n>` 与 `commands.search`）**：供 `router-web` 作为唯一的知识检索契约调用（不强制固定三维标签）。传入任意自由查询词 `q`，服务端仅在 `Git HEAD` 中按标题、触发条件 `when`、标签、路径、章节标题与正文相关性排序；对命中的体系长文（`article`）自动定位最佳匹配的 `##` 章节并返回章节切片（`ref: "path.md#章节名"`），对原子词条（`card`）返回词条正文（`ref: "path.md"`），统一输出 `snippets: [{ ref, path, kind, isIndex, title, when, tags, slicedSection, content, lineCount, score }]`。
- `GET /api/catalog` 仅读取 `Git HEAD` 已提交的 `.md` 文件，按 `HEAD` commit SHA 在进程内存缓存解析结果；支持 `kind=card|article`、`tag`（默认命中任一，`match=all` 要求全部命中）、`prefix`（目录前缀过滤）与 `q`（标题、`when`、标签、章节标题 `sections` 与路径高权重，正文低权重；同分下 `INDEX.md` 优先），每条返回 `{ path, kind, isIndex, title, when, tags, lineCount, sections }`（`sections` 为二级标题目录摘要 `[{ heading, slug, lineCount }]`）。
- `GET /api/docs?paths=...` 仅从 `Git HEAD` 读取指定文档：
  - 传入普通路径（如 `devices/nm105.md`）返回完整文档；
  - 传入带章节锚点的路径（如 `netops-gateway/01-architecture.md#DNS 防污染机制`，支持匹配章节标题原文或 slug）时，仅截取文章导言（首个 `##` 之前的内容）与目标 `##`/`###` 章节内容返回（标注 `slicedSection`），无需把整篇长文塞进上下文；
  - 文件不存在或指定的 `#章节` 在该文中不存在时，原请求项列入 `missing: string[]` 返回。

### 多级专题树、文章大纲阅读器与变更把关

#### 验收

- 侧边栏分上下两区：
  1. 上方「待审变更」列出 Git 工作区所有未提交的 `.md` 变更（标 `A` / `M` / `D`、体裁及增删行数，无变更时自动隐藏）；
  2. 下方展示 `Git HEAD` **多级可折叠专题目录树**：支持任意层级子目录嵌套，每个目录下的 `INDEX.md` 自动置顶并标记 `总纲`，有序章节（`01-...`、`02-...`）按自然数字序排列，长文行展示 `长文 · N节` 摘要；顶部支持按「全部 / 长文 / 词条」、标签与关键词筛选。
- 主工作区阅读与把关体验：
  - 阅读包含多个章节的体系长文（`article`）或文档时，右侧展示 **章节大纲轨（Outline）**，点击章节标题平滑滚动定位，并支持一键复制 `path#章节标题` 切片引用；
  - 阅读专题目录下的文档时，正文底部自动渲染 **同目录连读导航栏**（`← 上一篇`、`↑ 专题总纲 INDEX.md`、`下一篇 →`）；
  - 在渲染视图或 Diff 行中框选任意文字均可标记 **划线删除（Redline）** 或 **行内批注（Comment）**，经 `host.dispatchAgent`（支持选择 `pi` / `agy`，或兼容 `host.prompt`）驱动无头 Agent 原地返工工作区文件；
  - 目录右键菜单支持「新建原子词条（Card）」、「新建体系长文（Article）」、「创建本目录总纲（INDEX.md）」与「整理此专题（Tidy — 将零散词条共性规律归纳进长文/总纲，保留纯参数规程为词条）」。

### 接入工作区外壳与独立部署

#### 验收

- 模块 `id` 为 `kb`，标题为 `知识库`，`context.kind` 为 `kb.entry`；所有样式作用域在 `.kb-module` 容器内，独立入口顶部展示版本号。
- 右侧控制面板注册动作：`Approve 入库`、`复制全文`、`在文件栏打开`。
- 模块工厂 `createKbModule` 导出 `commands`：`openEntry({ path })`、`search({ query, limit? })`、`queryCatalog(params?)`、`readDocs(paths)`。
- `apps/kb-web/server` 默认监听 `0.0.0.0:8098`，可独立启动托管 `web/dist` 与同源 `/api`。
