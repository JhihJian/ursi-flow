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

管理一份本机 Git 托管的结构化 Markdown 知识库（默认 `file://<URSI_HOME>/kb`），只解决一件事：**让 Router Agent 稳定查到正确、精炼的结构化知识，让人类以最低成本把关 Agent 沉淀或修改的每一条知识。**

遵循「基座是契约不是服务、一个模块只做一件事」原则：

- **单一真源与 Git 读写隔离**：知识真源是本机知识库目录下的 `.md` 文件，不建业务数据库、不建向量库。对外供 Router Agent 调用的目录检索（`/api/catalog`）与正文读取（`/api/docs`）**永远只读 `Git HEAD`（已提交态）**；Agent 沉淀新知或修改旧知只写工作区（Working Tree），在人工 `Approve`（执行单文件 `git commit`）前绝不进入检索视野。
- **不做派单编排与轨迹存储**：任务状态归 `todo-web`，多步路由派单流程归 `ursi-flow`，Agent 执行归 `pi-web` / `agy-web` 的 `prompt()` 接口，历史会话轨迹归 `review-web`。
- **行内划线批注返工**：审阅未入库变更（Diff）或已入库词条时，用户无需手敲长篇 Markdown 改格式——框选文字即可标记「划线删除（Redline）」或「行内批注（Comment）」，一键通过组合根注入的 `host.prompt` 让 Agent 按批注原地重修工作区文件。

## 关键功能与验收

### 知识文件结构与门禁校验

每个知识词条是一个相对根目录的 `.md` 文件（支持任意自然目录层级，如 `projects/`、`devices/`、`roles/`），由 YAML Frontmatter 与精炼正文组成：

```yaml
---
title: nm105 网关运维与 dae 变更规程
when: 涉及 nm105 主机登录、dae 规则修改、端口转发或排查断流时必读
tags: [project:ursi-flow, device:nm105, role:netops]
---
```

#### 验收

- 门禁校验器（Linter）对所有待 `Approve` 入库的非删除 `.md` 文件强制执行五项检查：
  1. 存在合法的 `---` Frontmatter 块；
  2. `title` 非空且为单行字符串；
  3. `when` 非空（一句话写清 Router Agent 何时必须读取本篇）；
  4. `tags` 至少包含 1 个非空标签（支持行内 `[a, b]` 或列表 `- a` 写法）；
  5. 正文非空，且整文件总行数不超过 **150 行**（强制原子化与精炼表达，超长报错提示拆分或精简）。
- 任一校验未通过时，界面展示具体错误项，`Approve` 入库按钮禁用，服务端 `POST /api/changes/approve` 返回 `422 lint_failed` 且不生成 Git 提交。
- 路径含 `..`、非 `.md` 后缀、指向 `.git/` 内部或经符号链接逃逸出知识库根目录的读写请求一律返回 `400` / `403`。

### Router Agent 只读检索接口（仅读 `Git HEAD`）

#### 验收

- 知识库根目录尚无任何 Git 提交（空仓）时，`GET /api/catalog` 返回空数组 `entries: []`、`headSha: null`，不报错。
- `GET /api/catalog` 仅读取 `Git HEAD` 已提交的 `.md` 文件，按 `HEAD` commit SHA 在进程内存缓存解析结果；工作区未提交的新增、修改或删除不影响返回内容。
- 支持 `tag`（可重复传参或逗号分隔，默认命中任一标签并按命中标签数降序排列，`match=all` 时要求全部命中）、`prefix`（目录前缀过滤）与 `q`（按 `title`、`when`、`tags`、`path` 高权重及正文低权重匹配排序），每条仅返回 `{ path, title, when, tags, lineCount }` 目录摘要。
- `GET /api/docs?paths=a.md,b.md` 仅从 `Git HEAD` 读取指定词条正文与元数据，不存在于 `HEAD` 的路径列入 `missing: string[]` 返回，不因单个路径缺失使整批请求失败。

### 工作区变更把关与行内划线批注

#### 验收

- 侧边栏分上下两区：上方「待审变更」列出 Git 工作区所有未提交的 `.md` 变更（标 `A` 新增 / `M` 修改 / `D` 删除及增删行数，无变更时自动隐藏）；下方展示 `Git HEAD` 正式知识目录树，支持按关键词或标签即时筛选。
- 选中「待审变更」时，主工作区支持 **Diff 对比视图**、**渲染批注视图** 与 **源码编辑视图**：
  - `Approve 入库` 仅提交当前选中路径（`git commit --only -- <path>`），绝不连带提交工作区中其它尚未审阅的文件；提交成功后该文件从「待审变更」移入正式知识树，`HEAD` 检索缓存同步更新。
  - `Discard 丢弃` 需要二次确认：已跟踪文件恢复到 `HEAD` 版本，未跟踪新文件从磁盘删除并清理空父目录。
- 在渲染视图或 Diff 行中选中文本可添加两类批注（按文件路径保存在浏览器本地草稿，切换词条不丢失）：
  - **划线删除（Redline）**：标记选中原句应删除；
  - **行内批注（Comment）**：针对选中原句附上修改说明。
- 当当前词条存在未发送的行内批注（或校验未通过）时：
  - 若组合根注入了 `host.prompt`，顶栏主操作切换为 `Revise 返工`，点击后将原文件路径、精确行号引用、全部划线/批注与门禁报错组装为返工指令调用无头 Agent 原地修改工作区文件（严禁 Agent 自行 `git commit`），完成后自动清空已发送批注并刷新 Diff；
  - 若独立运行未注入 `host.prompt`，提供 `复制返工指令` 按钮（经 `@ursi/clipboard` 复制结构化反馈文本）。
- 侧边栏目录组右键菜单提供「在此新建词条」与「整理此目录（Tidy）」：整理操作调用 `host.prompt` 要求 Agent 合并重复内容、精简废话并保持格式合规，产生的所有修改均落在「待审变更」等待人工 `Approve`。

### 知识库根目录配置

#### 验收

- `kbHome` 采用[位置契约](../../packages/location/SPEC.md)的 URI，默认 `file://<URSI_HOME>/kb`。`PUT /api/config` 接受 `file:///abs`、裸绝对路径 `/abs` 与 `~` 简写，保存时规范化为 `file://` URI，目录不存在或未初始化 Git 时自动创建并执行 `git init`；传入 `ssh://` 远程位置或相对路径返回 `400`（文案含「必须是本机目录」），原配置保持不变。
- 组合根注入 `host.listDir` 时，切换知识库根目录弹框内嵌单栏本机 `DirCompleter`；独立运行未注入时保留路径手输框。

### 接入工作区外壳与独立部署

#### 验收

- 模块 `id` 为 `kb`，标题为 `知识库`，`context.kind` 为 `kb.entry`；选中词条时发布 `{ kind: 'kb.entry', id: path, label }`，清空时只清 `kb.entry`。
- 折叠态窄条横向显示「知识库 · 待审 N · 已入库 M」，整条可点击展开并带 `aria-label`。
- 所有模块样式严格作用域在 `.kb-module` 容器下，无全局 `html`/`body`/`:root` 选择器，右键菜单与行内批注工具条均使用容器相对 `position: absolute`（仅 `@ursi/sidebar` 的 `Dialog` 模态框例外）。
- 右侧控制面板注册动作：`Approve 入库`（仅对待审且校验通过的变更可用，带 `confirm` 确认文案）、`复制词条全文`、`在文件栏打开`（依赖 `fs-web` 启用与 `host.openInFiles` 注入）。
- 模块工厂 `createKbModule` 导出 `commands`：`openEntry({ path })`、`queryCatalog(params?)`、`readDocs(paths)`。
- `apps/kb-web/server` 默认监听 `0.0.0.0:8098`（`KB_WEB_HOST`、`KB_WEB_PORT`、`KB_WEB_HOME`、`KB_WEB_STATE`、`KB_WEB_STATIC_DIR` 可覆盖），可独立启动托管 `web/dist` 与同源 `/api`。
