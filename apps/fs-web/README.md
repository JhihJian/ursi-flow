# fs-web

工作区文件管理器：类资源管理器功能，按 workspace-shell 模块契约接入。

## 分阶段范围

| 阶段 | 范围 | 明确不做 |
| --- | --- | --- |
| 1 | 本机目录浏览 + 编辑闭环 + 运行时目录管理（状态文件持久化、二级侧栏目录列表） | 虚拟目录、watch/SSE、拖拽移动、搜索、上传下载、二进制预览 |
| 1.5 | Git 状态视图：分支/上游（含 ahead/behind）、变更文件徽标与目录聚合、增删行数（手动刷新 + 文件操作后刷新）；推送/拉取同步动作与状态条 | diff 内容查看、暂存/提交、轮询与自动刷新、SSH 远端 git |
| 2 | SSH 远程目录与设备注册表：以位置 URI 为身份，设备命令存本地 sqlite（`node:sqlite`），一次操作一次 ssh 调用；目录右键「在此打开终端」 | 远程 watch、跨主机复制、连接池 |
| 3（当前） | 添加目录联想输入、设备管理对话框、连接管理界面从 tmux-web 搬入 | 历史连接数据迁移、凭据托管、SSH 连接池 |

## 关键决策

### 后端：Node 原生 http + Node 类型剥离（.ts 直跑）

Node 24 原生运行 TypeScript（`--experimental-strip-types` 已默认，仅做类型剥离）。服务不引入 Web 框架，用 `node:http` 直写路由，无依赖。

### 统一目录抽象：能力声明式 Provider（委托 `@ursi/resource-engine`）

```
WorkspaceProvider = { realize, browse, createDir, list, read, write, stat, mkdir, rename, delete, gitStatus?, gitBranches?, gitPush?, gitPull?, gitDiff?, gitStage?, gitUnstage?, gitCommit?, exec? }
fs-web 服务端只保留该抽象接口与设备/目录清单，本机 syscall 与 SSH 多路复用通道均由 @ursi/resource-engine（Rust + N-API + ursi-agent）实现
```

workspace 的 `root` 是[位置契约](../../packages/location/SPEC.md)里的 URI：`file:///abs/path` 或 `ssh://<设备>/abs/path`，provider 按 scheme 选择。URI 只做身份：标清「哪台机器的哪个目录」，让选目录器、清单、其它模块说同一个东西。进入传输层后 URI 退场，文件接口仍用 `workspaceId + path segments 数组`，规避文件名 `#`/空格/中文的编解码问题。虚拟目录后续实现为挂载点表聚合：最长前缀优先遮蔽、挂载点自身不可 rename/delete、跨挂载点移动拒绝。

### SSH 远程目录

- 设备名就是本服务设备表里的名字，设备表是设备清单的唯一事实源，落在本地 sqlite（`node:sqlite`，默认与状态文件同目录的 `devices.db`，`FS_WEB_DEVICES_DB` 可覆盖）。
- 连接参数直接查库：存的是完整 ssh 调用命令（如 `ssh -p 10000 root@nm105`），凭据仍由 `~/.ssh/config` 与 ssh-agent 提供，fs-web 不存密码与密钥。
- 一次操作一次 `ssh` 调用，远端只依赖 POSIX shell 与 coreutils（`realpath`、`stat`、`base64`），内容以 base64 走 stdout，不依赖 SFTP；连接复用交给用户 ssh 配置的 ControlMaster，fs-web 不建连接池。
- 远端脚本里的路径一律单引号转义，先 `realpath` 再做前缀校验，与本机越界防护对等。ssh 调用带 `-o LogLevel=ERROR`，远端登录 banner 不会盖掉真实错误。
- 错误分类：设备不在本服务设备表 404 `device_not_found`，ssh 自身失败（exit 255）503 `ssh_unavailable`，远端路径不存在 404 `not_found`。

### 设备注册表

- 表 `devices(name UNIQUE, command, created_at, updated_at)`；设备名规则与位置契约同源（`@ursi/location` 的 `isValidDevice`，`[A-Za-z0-9][A-Za-z0-9._-]*`），命令必须以 `ssh` 开头且不含引号或反斜杠，要端口或用户就写成 ssh config 别名。
- 自检是批量 ssh 跑一次 `hostname`（`BatchMode=yes`、`StrictHostKeyChecking=accept-new`、`LogLevel=ERROR`，15 秒超时），只验证传输层与认证，不写库；失败原因原样给前端展示。
- 从 `~/.ssh/config` 导入：取 `Host` 行的具体别名（跳过通配符与否定模式），再用 `ssh -G` 查最终生效的 user 与 port，逐条导入并分别返回成功与失败原因。
- 不迁移历史连接库：设备表从空开始，需要哪台机器就在对话框里新建或从 ssh config 导入。

### 安全基线

- workspace `root` 先 `realpath` 再作为前缀；每个请求路径逐段校验（拒绝 `..`、绝对段、NUL），最终路径必须以 root 前缀开头。ssh provider 在远端做同一套校验。
- root 内符号链接指向外部时拒绝访问（read/write/stat/delete 都校验 realpath 前缀）。
- 服务无鉴权，监听 `0.0.0.0`，以可信内网为前提。
- 带浏览器 `Origin` 头的写请求必须来自回环地址或与 Host 同名的站点，否则拒绝（403 `forbidden_origin`），防恶意网页盲打；无 Origin 的客户端（curl 等）不受影响。
- 运行时可添加任意本机或已登记设备上的目录，攻击面等于「本机与这些设备的文件系统经 HTTP 可读写」。fs-web 不保存任何 SSH 凭据，全部由用户的 ssh 配置与 ssh-agent 提供。

### 运行时目录管理：状态文件是唯一事实源

- 清单不再只靠启动配置：首启用内置默认或 `FS_WEB_CONFIG` 播种，写入运行时状态文件（默认 `~/.local/state/fs-web/workspaces.json`，`FS_WEB_STATE` 可覆盖）；此后 `FS_WEB_CONFIG` 不再生效。
- 运行时添加/重命名/移除走 API，变更原子写回状态文件（tmp + rename），重启保留；文件损坏启动即报错，不静默回退。
- 添加的目录 `id` 取 realpath 后位置 URI 的 sha256 前 16 位，跨重启稳定，重命名不影响已打开文件。
- 每条记录的 `root` 是位置 URI，`provider` 缺省取 root 的 scheme；播种时两者不一致直接启动失败。

### 前端：一级侧栏

- 一级侧栏头部两个按钮（「添加目录」与「设备」），目录按设备分组：组标题不可点，本机在最前，没有目录的设备不显示组；行右键重命名/说明/移除，输入与确认内联，契约禁原生对话框。二级为 git 摘要 + 虚拟化文件树。列序随停靠位置切：右侧常驻栏里文件树在前、目录列表在最右（树紧贴左侧编辑区），左侧手风琴保持目录列表在前。嵌入模式拖宽/折叠由外壳管理，模块内不嵌套可拖拽布局；standalone 预览页自带拖宽与折叠 rail（书脊式竖排）。
- 「添加目录」是 `@ursi/sidebar` 的 `Dialog` 包 `DirCompleter`：路径输入 + 子目录候选，防抖 200ms 联想、↑↓/Enter/Tab/Esc 键盘操作，`ssh://` 阶段联想设备名；右栏底部可顺手新建文件夹（`create-dir`），成功后自动进入新目录；提交失败就地显示，不关对话框。选目录器来自共享包 `@ursi/directory-picker`，切分与过滤是 `@ursi/location/listing` 的纯函数，数据源是 fs 自己的 `browse`。
- 「设备」是三个标签的 Dialog：连接列表（自检/编辑/删除）、新建连接（即时校验、保存前自检、失败可「仍然保存」、改名提示受影响目录数）、从 ssh config 导入（勾选可改名，展示逐条结果）。删除连接走 heading 二次确认，不级联删目录。
- 侧栏视觉对齐 orca 右侧栏「文件资源管理器」：树行 24px 高、每层 16px 缩进、行内边距 8px（容器 4px + 按钮 4px），单行不换行；行首 `lucide-react` 图标（ChevronRight 展开、Folder / FolderOpen、按扩展名分的 FileText / FileCode / FileJson / FileImage / File），行尾 git 状态字母 10px 半粗右对齐。hover 与选中用 4px 圆角底色（选中比 hover 深一档），不再用左侧 2px 色条。目录列与文件树统一 12px 字号，目录名 500 字重、文件名与路径用次级色；列标题沿用外壳的衬线小标题，git 摘要条保持原样。`lucide-react` 是前端新依赖（与 ursi-sandbox 同版本），只用于侧栏与目录列表。
- 侧栏最小宽度为 340px（`SIDEBAR_MIN_SIZE`，嵌入时由模块声明 `minSidebarSize` 交给外壳，独立入口的 Panel 用同一个常量）：144px 目录列 + 8px 间距 + git 摘要条约 172px（分支、变更计数、↑↓ 与右侧 6px 留白）。摘要条不换行，chip 内边距 1px/6px、间距 4px，↑↓ 共用一个分段框；分支名过长时自己省略号截断（悬停 title 与分支弹层仍可看全名），不把计数和 ↑↓ 顶出可视区。
- 点击文件发布 `workspace.file` 选中，编辑器由外壳工作区区域渲染，不塞进窄栏；树行组件自写 + `@tanstack/react-virtual` 虚拟化。
- Monaco 经 `@monaco-editor/react` + `monaco-editor` 本地打包（`loader.config` 指向本地 monaco-editor 包 + vite worker 导入），`React.lazy` 分块不进首屏；`.md` 文件默认走 ProseMirror 所见即所得编辑器（todo-web 同款，markdown-it + prosemirror-markdown），顶栏可切 Monaco 源码，同样懒加载分块。
- 编辑器草稿与展开状态存内存（页面刷新即丢，后续可评估 sessionStorage）；文件内容不缓存，`apiBaseUrl` 由宿主注入，缺省 `/api/fs-web`。
- 保存语义：mtime 乐观锁，冲突返回 409，提供「覆盖保存」与「放弃修改」两条路；整体后写覆盖。
- 破坏性操作（删除、移除目录）用内联确认；目录重命名后自动迁移展开状态与草稿 key。

### Git 状态快照与上游同步

资源管理器的主要浏览对象是 Git 仓库，最高频的问题是「仓库现在什么状态、刚改了哪些文件」。快照只读：分支、变更文件、增删行数、树内徽标；在此之上摘要条提供推送/拉取两个同步动作。暂存与提交仍属 CLI / agent 工作流，不进入本模块；行级 diff 查看是再下一阶段，契约形态采用 `GitFileDiffResponse`（per-file 只读 patch：`supported`、`status`、`patch`）。

服务端 `git-provider.ts` 用 `execFile` 只跑三条只读命令拼快照，零依赖：

```
git --no-optional-locks status --porcelain=v1 -z --branch
git rev-parse --show-toplevel
git diff --numstat HEAD
```

- `--no-optional-locks` 保证与用户终端的 `git add/commit` 并存，不抢 index.lock。
- porcelain v1 `-z` 解析要点：rename 是双字段记录（新路径在前），只保留新路径单条；branch 行三种形态——`## main...origin/main [ahead 1, behind 2]`（解析 ahead/behind 计数）、`## HEAD (no branch)`（detached，branch 为 null）、`## No commits yet on main`（空仓库）。解析器为纯函数，单测以 `git init` 临时仓库的 `-z` 实测输出固化（见 api.test.ts）。
- untracked 用默认 normal 模式，未跟踪目录归并为单条（防 node_modules 爆炸），目录条目以 `kind: 'dir'` 标记。
- numstat 口径为 `diff HEAD`（暂存 + 未暂存相对 HEAD 汇总）；空仓库（无 HEAD）时置 0；untracked 与二进制文件不计行数。
- 超时 5s、输出上限 8MB；git 不存在、失败、超时或超限统一返回 503 `git_unavailable`，不做部分成功。
- `gitStatus` 是 provider 第一个代码化的可选能力：`WorkspaceProvider` 接口声明 `gitStatus?`，路由按 `typeof provider.gitStatus === 'function'` 分支；local 实现，SSH 不实现（路由返回 501）。`gitPush` / `gitPull` 沿用同一模式。
- 上游同步：推送跑 `git push`，拉取跑 `git pull --ff-only`（分叉或冲突时拒绝，不产生合并提交）。两者前置校验当前分支有 upstream，60 秒超时，失败不重试；成功失败都重取快照。与只读 status 不同，这两个命令会写仓库，与用户终端的并发由 git 自身锁保护。

路径映射：git 输出相对仓库根（toplevel），服务端用 `rev-parse --show-toplevel` 相对化后，过滤出 workspace root 之内的条目，转成相对 workspace root 的 segments 数组返回；仓库内 workspace 之外的变更不返回。

快照语义与刷新：status 与 numstat 两次调用非原子，按「近似快照」理解；刷新触发点为切换 workspace、点击刷新、mkdir/rename/delete/保存成功后；前端用请求序号丢弃过期响应；不做轮询与 watch 联动（SSE 阶段再考虑）。

前端 `git-store.ts`（快照 + 徽标映射 + 过期丢弃 + 同步状态）：树行按变更状态显示字母徽标（M/A/D/R/C/U），目录聚合计数由前端按 path 前缀计算；树顶部摘要条显示分支与变更数，右侧 ↑N/↓M 两个按钮分别是推送/拉取入口（无 upstream 或计数为 0 时禁用）；同步进行中侧栏底部状态条显示方向、不定态进度条与实时耗时，失败时状态条显示错误、点击关闭；非仓库 workspace 不渲染任何 git 区块。

摘要条交互：分支 chip 点击弹出分支树弹层（本地 + 远端各一棵，斜杠分层为可折叠目录，当前分支高亮、叶子带短 hash），数据来自 `git-branches` 接口（`for-each-ref refs/heads refs/remotes` 一次读完，裸远端 HEAD 行跳过）；变更 chip 点击弹出变更文件树弹层（目录默认全展开，文件行带徽标、点击直接打开文件）。弹层定位在 chip 下方，点外部、Esc、滚动或 resize 关闭。


## 代码结构

```
fs-web/
├── server/            # 服务端（设备表、目录清单、HTTP 路由，资源底层委托 @ursi/resource-engine）
│   ├── src/types.ts         # ApiError / EntryDto / WorkspaceInfo 等共享类型
│   ├── src/resource-provider.ts # 统一资源抽象接口适配（调用 @ursi/resource-engine）
│   ├── src/devices.ts        # 设备注册表（node:sqlite）：表、校验、自检、ssh config 发现
│   ├── src/server.ts         # node:http 路由 + workspace 清单 + 状态文件 + 启动入口
│   ├── HTTP.md               # HTTP 契约
│   └── test/api.test.ts      # 真实 HTTP 链路测试（node:test）
├── web/src/           # 前端模块（导出 @ursi/fs-web 的 ./module 接入入口，也提供独立预览）
│   ├── api.ts          # HTTP 客户端 + FileKey（JSON segments）工具
│   ├── tree-store.ts   # 树状态：清单、目录缓存、展开序、增删改、运行时目录管理、宿主注入与 FileKey→位置
│   ├── git-store.ts    # git 快照：徽标映射、过期丢弃
│   ├── git-bar.tsx     # git 摘要条（分支/变更数/重试入口）
│   ├── editor-store.ts # 编辑器状态：草稿、mtime 乐观锁、冲突分支
│   ├── workspace-list.tsx # 一级目录列表（按设备分组，两个对话框入口，右键菜单）
│   ├── devices-dialog.tsx # 设备管理对话框（连接列表 / 新建连接 / 从 ssh config 导入）
│   ├── dir-completer.tsx # 添加目录对话框里的路径输入 + 候选列表
│   ├── use-path-completion.ts # 路径联想状态与按键语义（防抖、generation、设备名联想）
│   ├── explorer.tsx    # 二级侧边栏布局（目录列表 + git 摘要 + 文件树）
│   ├── tree.tsx        # 虚拟化文件树（行内重命名、悬浮删除）
│   ├── dir-actions.tsx # 选中目录工具条（刷新/新建/重命名/删除）
│   ├── file-editor.tsx # Monaco 封装（本地打包 + worker，React.lazy 懒加载）
│   ├── markdown-editor.ts     # ProseMirror WYSIWYG 核心（解析/序列化/插件）
│   ├── markdown-file-editor.tsx # Markdown 编辑器 React 封装（懒加载）
│   ├── file-view.tsx   # 外壳工作区区域的文件视图（md/mode 分流 + 源码切换）
│   ├── module.tsx      # createWorkspaceModule 模块工厂
│   └── module.css      # 模块样式（全部 wsx- 前缀，限定容器内）
└── SPEC.md
```

## 开发

```sh
# 服务（无依赖，Node 24 直跑 TS）
node fs-web/server/src/server.ts          # 默认 0.0.0.0:8199；目录清单存 ~/.local/state/fs-web/
FS_WEB_DEVICES_DB=/data/fs-web/devices.db node fs-web/server/src/server.ts   # 设备库位置，不设时与状态文件同目录的 devices.db
FS_WEB_CONFIG=xxx.json node fs-web/server/src/server.ts --host 0.0.0.0 --port 8199   # 仅首次播种；FS_WEB_STATE 可改状态文件位置

# 前端：嵌入工作区宿主
npm run dev:shell-web                           # http://localhost:5191
```

shell-web 的 Vite 已把 `/api/fs-web` 代理到 `127.0.0.1:8199`（`FS_WEB_HOST` / `FS_WEB_PORT` 可覆盖）。

## API

见 [server/HTTP.md](server/HTTP.md)。所有请求体与响应为 JSON；路径用 segments 数组传递。

## 测试

```sh
node --test fs-web/server/test/*.test.ts
```

覆盖路径安全、mtime 冲突、名称校验；只测 server（lib 层为纯函数）。git 用例以 `git init` 临时仓库覆盖 rename 双记录、非仓库降级、空仓库、仓库子目录过滤与 upstream 形态。
