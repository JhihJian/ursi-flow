# fs-web HTTP 契约

基址 `/api/fs-web`。除 `GET workspaces`、`GET browse`、`GET devices`、`GET devices/{name}/ssh-args`、`GET ssh-config/hosts` 与 `GET raw/{workspaceId}/*` 外一律 `POST + JSON body`；路径一律用 `path` 字段传 segments 数组（相对 workspace root），不走 URL 编码。错误统一 `{ code, message }`，code 取值见 `server/src/types.ts` 的 `ApiError`。

## 安全边界

服务无鉴权且可运行时添加任意本机目录或已登记设备上的目录（攻击面等于这些机器上的文件系统经 HTTP 可读写），因此安全前提是：

- 默认监听 `0.0.0.0:8199`，无鉴权，以可信内网为前提。
- 带浏览器 `Origin` 头的请求必须来自回环地址或与 Host 同名的站点（覆盖 shell-web 开发代理形态），否则 403 `forbidden_origin`，防恶意网页盲打写接口；无 Origin 的客户端不受影响。
- 路径安全见下方「路径安全」一节：越出 workspace root 一律拒绝，添加目录只登记不放宽校验。

## workspace 清单与状态文件

清单在服务端持久化：状态文件（默认 `$XDG_STATE_HOME/fs-web/workspaces.json`，回退 `~/.local/state`，`FS_WEB_STATE` 可覆盖）存在即唯一事实源；不存在时用内置默认或 `FS_WEB_CONFIG` 播种并立即写入。运行时 add/rename/remove 即时原子写回（tmp + rename）。文件损坏或条目非法时启动失败（fail-fast），不静默回退。每条记录是 `{ id, provider, root, label?, description? }`：`root` 是位置 URI（`file:///abs/path` 或 `ssh://<设备>/abs/path`），`provider` 与 root 的 scheme 一一对应，播种时不一致直接启动失败。静态配置的 `id` 只允许小写字母、数字与短横线；运行时添加的目录 `id` 取 realpath 后位置 URI 的 sha256 前 16 位 hex。

| 接口 | 方法 | body | 响应 |
| --- | --- | --- | --- |
| workspaces | GET | - | `WorkspaceInfo[]` |
| browse | GET | - | `DirListingDto`（query `path`）；任意位置的子目录清单，不经 workspace 清单、只读列目录（选目录组件用）。`path` 是位置 URI（`file:///abs`、`ssh://设备/abs`）或本机简写（绝对路径、`~`），`~` 在服务端展开；返回 `location`（realpath 后的 URI）、`parent`（设备根为 null）与 `entries` |
| create-dir | POST | `{ target, name }` | `{ location }`；在已存在的目录 `target`（位置 URI 或本机简写）下新建子目录 `name`（单段名称），不经 workspace 清单、不受 root 约束（选目录时顺手建一层用）。返回新目录 realpath 后的 URI。父目录不存在 404 `not_found`，名称非法 400 `bad_request`，重名 409 `exists`，本机无权限 403 `io`，设备未登记 404 `device_not_found`，ssh 失败 503 `ssh_unavailable` |
| workspaces-add | POST | `{ root, label? }` | `WorkspaceInfo`；`root` 是位置 URI 或本机简写。设备未登记 404 `device_not_found`，ssh 连不上 503 `ssh_unavailable`，路径不存在 404 `not_found`，不是目录 400 `not_dir`，已记录同一位置返回 409 `exists`（若此前为 `ephemeral` 临时跟随条目则原地转正并落盘） |
| workspaces-follow | POST | `{ root, label? }` | `WorkspaceInfo`；临时跟随目录，仅驻留服务端内存、不写状态文件，后续跟随后替换旧临时槽位（标记 `ephemeral: true`）；若已在固定清单里则直接返回现有条目 |
| workspaces-rename | POST | `{ workspaceId, label?, description? }` | `WorkspaceInfo`；至少一项，只改元数据，id 与 root 不变；传空字符串 description 表示清除说明 |
| workspaces-remove | POST | `{ workspaceId }` | `{ ok: true }`；只从清单移除，不动文件系统，未就绪条目也可移除 |
| list | POST | `{ workspaceId, path }` | `{ entries: EntryDto[] }`（目录优先、按名排序） |
| read | POST | `{ workspaceId, path }` | `{ content, mtime, size }`（>2MB 或含 NUL 报错） |
| download | POST | `{ workspaceId, path }` | 二进制附件响应（`Content-Disposition: attachment`）；文件直传原始字节（`application/octet-stream`），目录打包为 `<目录名>.tar.gz`（`application/gzip`）；超 30MB 返回 413 `too_large` |
| raw/{workspaceId}/* | GET | - | 静态资源直出（不设 `attachment`），按扩展名推断 `Content-Type`，供 `.html`/`.htm` 预览 `iframe` 与相对路径资源（CSS/JS/图片等）直接加载；目录无尾斜杠时 302 补齐 `/` 并回退 `index.html`；放行沙箱 `iframe` 的 `Origin: null` |
| write | POST | `{ workspaceId, path, content, expectMtime?, overwrite? }` | `{ mtime }`；mtime 不一致返回 409 `conflict`；`overwrite: true` 跳过检查 |
| upload | POST | 原始二进制请求体（`application/octet-stream`，上限 30MB）；query 参数 `workspaceId`、`path`（JSON 编码 segments 数组）、可选 `overwrite=true` | `{ mtime }`；默认不覆盖，重名返回 409 `conflict`；走资源引擎原子写，本机与 SSH 远程一致 |
| stat | POST | `{ workspaceId, path }` | `EntryDto` |
| git-status | POST | `{ workspaceId }` | `{ isRepo, root, branch, upstream?, changes: [{ path, index, worktree, kind }], additions, deletions }`；见下方注释 |
| git-branches | POST | `{ workspaceId }` | `{ isRepo, branch, locals, remotes }` |
| git-push | POST | `{ workspaceId }` | `{ ok: true }` |
| git-pull | POST | `{ workspaceId }` | `{ ok: true }` |
| git-diff | POST | `{ workspaceId, path, scope? }` | `{ supported, status, patch, commit? }`；`scope` 取 `'unstaged'`（默认）、`'staged'`、`'last-commit'`，后者附带最近一次提交元信息 `commit` |
| git-stage | POST | `{ workspaceId, path }` | `{ ok: true }` |
| git-unstage | POST | `{ workspaceId, path }` | `{ ok: true }` |
| git-discard | POST | `{ workspaceId, path }` | `{ ok: true }`；已跟踪文件恢复工作区修改，未跟踪文件/目录直接删除 |
| git-commit | POST | `{ workspaceId, message }` | `{ ok: true }` |
| git-log | POST | `{ workspaceId, limit? }` | `{ isRepo, commits }`；每项 `{ hash, shortHash, author, date, subject, body }` |
| exec | POST | `{ workspaceId, path, command, args?, timeoutMs? }` | `{ exitCode, stdout, stderr, timedOut }` |
| mkdir | POST | `{ workspaceId, path }` | `EntryDto`；已存在返回 409 `exists` |
| rename | POST | `{ workspaceId, path, newName }` | `EntryDto` |
| delete | POST | `{ workspaceId, path }` | `{ ok: true }`；目录递归删除 |

`EntryDto = { name, type: 'dir' \| 'file', size, mtime }`。

## 设备注册表

设备是 fs-web 自己管的事实，落在本地 sqlite 库（`node:sqlite`，默认与状态文件同目录的 `devices.db`，`FS_WEB_DEVICES_DB` 可覆盖）。表 `devices(id, name UNIQUE, command, created_at, updated_at)`，`command` 是完整 ssh 调用命令。设备名规则 `[A-Za-z0-9][A-Za-z0-9._-]*`（位置契约的 `isValidDevice`），命令必须以 `ssh` 开头且不含引号或反斜杠，否则 400 `bad_request` 并提示改用 `~/.ssh/config` 别名。凭据由 `~/.ssh/config` 与 ssh-agent 提供，服务端不存密码与密钥。历史连接数据不迁移，库从空开始。

| 接口 | 方法 | 请求 | 响应 | 错误 |
| --- | --- | --- | --- | --- |
| devices | GET | - | `{ devices: [{ name, command, createdAt, updatedAt }] }`，按 name 排序 | - |
| devices | POST | `{ name, command }` | 201 `{ name }` | 设备名或命令非法 400 `bad_request`；重名 409 `exists` |
| devices-test | POST | `{ command }` | `{ ok, detail }`；`detail` 成功时是远端主机名，失败时是 ssh 的 stderr 原文 | 命令非法 400 `bad_request`；连不上不算错误，返回 `ok: false` |
| devices-ping | POST | `{ name }` | `{ ok, rttMs, version, os, arch, git }`；探测或复用长连接通道的 `ursi-agent` RTT 与能力 | 设备名非法 400 `bad_request`；未登记 404 `device_not_found`；连不上 503 `ssh_unavailable` |
| devices-import | POST | `{ devices: [{ name, command }] }` | `{ imported: [{ name }], failed: [{ name, reason }] }`，逐条独立成败 | `devices` 不是数组 400 `bad_request`；单条失败记在 `failed`，不中断其余条目 |
| devices-update | POST | `{ name, newName?, command? }` | `{ success: true }` | 设备不存在 404 `not_found`；改名撞名 409 `exists`；名称或命令非法、两项都缺 400 `bad_request` |
| devices-remove | POST | `{ name }` | `{ success: true }` | 设备不存在 404 `not_found` |
| devices/{name}/ssh-args | GET | - | `{ name, args }`，`args` 是命令去掉首词 `ssh`（并去掉 `-t`/`-tt`）后的参数数组 | 设备名非法 400 `bad_request`；未登记 404 `device_not_found` |
| ssh-config/hosts | GET | - | `{ hosts: [{ host, user, port }] }`；`user` 为 null 表示配置未指定，`port` 为 null 表示 22 或未指定 | `~/.ssh/config` 不存在 500 `io` |

自检与导入的命令都用 `execFile` 直接调用 ssh，带 `BatchMode=yes`、`StrictHostKeyChecking=accept-new`、`LogLevel=ERROR`，不分配 PTY。删除设备只删一行，不级联删目录，其下目录变为未就绪。

## git-status

只读 Git 状态快照，与用户终端的 git 操作并存：服务端用 `git --no-optional-locks` 只跑只读命令（`status --porcelain=v1 -z --branch --ignored`、`rev-parse --show-toplevel`、`diff --numstat HEAD`、`log -1 --format=%s`），永不执行暂存、提交、推送。

- 非 Git 仓库返回 200 `{ isRepo: false, changes: [], ignored: [] }`，不算错误；git 不存在、失败、超时（5s）或输出超限（8MB）统一返回 503 `git_unavailable`，不做部分成功。
- `root` 为仓库根（toplevel）；`branch` 为当前分支，detached HEAD 时为 null；`upstream` 存在时形如 `origin/main`（ahead/behind 本阶段不解析）。
- `changes[].path` 与 `ignored[]` 为相对 workspace root 的 segments 数组：git 输出按 toplevel 相对化后，过滤掉 workspace root 之外的条目再转换；仓库内 workspace 之外的变更不返回。
- `ignored` 仅包含 `!!` 被 `.gitignore` 忽略的文件与目录（已剥去尾斜杠），不计入 `changes`。
- `index` / `worktree` 为 porcelain v1 原始 X/Y 码；rename 在 `-z` 下是双字段记录，只保留新路径单条（`index: 'R'`）；untracked 目录用 normal 模式归并为单条，`kind: 'dir'` 标记，其余为 `'file'`；冲突状态（DD/AU/UD/UA/DU/AA/UU）直接透传原始码。
- `additions` / `deletions` 为 `git diff --numstat HEAD` 汇总（暂存 + 未暂存相对 HEAD）；空仓库（无 HEAD）置 0；untracked 与二进制文件不计入。
- `latestCommitTitle` 为当前最新 commit 的标题（`git log -1 --format=%s`）；空仓库（无 HEAD）或非仓库时缺省。
- status 与 numstat 两次调用非原子，响应按「近似快照」理解；更新时机由前端控制：切换目录、手动刷新、mkdir/rename/delete/保存成功后重取。

## 路径安全

- segments 逐段校验：拒绝 `.`/`..`、绝对段、`/`、`\`、NUL、控制字符、超 255 字符。
- 目标路径 realpath 后必须仍在 root 的 realpath 之下，软链跳出即拒绝（403 `path_outside_root`）。ssh workspace 在远端做同一套校验。
- ssh workspace 经 `@ursi/resource-engine` 的 SSH `--stdio` 多路复用通道驱动远端 `ursi-agent`，同样具备 `git-*` 与 `exec` 能力。Git 能力由引擎内建，file 与 ssh provider 一致；远程 Git 写操作（push / pull / stage / unstage / commit）由引擎返回 503 `git_unavailable`，ssh 自身失败为 503 `ssh_unavailable`。
- `exec` 的 `path` 指进程的工作目录：服务端把它与 workspace root 拼成位置 URI 交给引擎，引擎只要求它是已存在的目录，不做「根内」越界校验（进程的 cwd 是一个位置，不是某根下的文件）。
- `GET browse` 与 `POST create-dir` 是唯二不经 workspace 清单的接口：browse 只读列子目录（返回名与 parent，不读文件内容）；create-dir 只在已存在目录下建一层子目录（名称单段校验，不递归建多级）。两者权限与 workspaces-add 同级；其余写接口仍全部约束在 workspace root 内。
- 请求体上限 5MB（`upload` 二进制上传接口上限 30MB，与 `download` 对称）；write 与 upload 均先写同目录临时文件再 rename 原子替换。
