# tmux-web server HTTP 接口

基础地址：`http://<host>:8091/api`。所有请求与响应体为 JSON（WS 帧除外）。连接的新建、编辑、删除、导入、自检在 fs-web 的 HTTP 接口里，本服务只读：设备清单与每台设备的 ssh 参数都向 fs-web 查，本服务不保存任何设备数据。

## 错误

错误响应统一为：

```json
{"error": "人类可读原因", "code": "bad_request"}
```

| HTTP 状态 | code | 含义 |
| --- | --- | --- |
| 400 | `bad_request` | 设备名、tmux 会话名、window 名或 cwd 不合法，请求未被转发 |
| 404 | `device_not_found` | 设备名合法，但 fs-web 的连接表里没有这台设备 |
| 502 | `ssh_error` | 上游 SSH 失败（连不上、认证失败、tmux 自身报错等），消息里附 stderr |
| 503 | `fs_unavailable` | 未配置 `FS_WEB_API`，或 fs-web 不可达、超时、回非 2xx |
| 500 | `internal` | 服务自身错误，响应体固定为「内部错误」 |

## 设备名

路径里的 `{device}` 就是[位置契约](../../../packages/location/SPEC.md) `ssh://<设备名>/path` 里的设备名，也是 fs-web 连接表的主键。

- 规则：`[A-Za-z0-9][A-Za-z0-9._-]*`，首字符限字母数字，其后允许字母、数字、点、下划线、短横线。`user@host`、`host:22` 都不合法，用户与端口归连接命令表达。
- 大小写敏感：`nm105` 与 `NM105` 是两台设备，与位置契约一致。
- 设备名是 URL 路径参数，客户端必须按 RFC 3986 做 percent-encode；服务端按解码后的值校验与使用。
- 非法设备名由本服务直接回 400 `bad_request`，不问 fs-web。

## FS_WEB_API 未配置或 fs-web 不可达时的行为

`FS_WEB_API` 是 fs-web 的 API 根（含前缀），形如 `http://127.0.0.1:8199/api/fs-web`。

- 未配置（未设置或空串）：进程照常启动，静态页面与 `GET /health` 正常；`GET /devices` 以及所有按设备寻址的接口回 503 `fs_unavailable`，消息说明未配置 `FS_WEB_API`。启动日志只提示一行，不算失败。
- 启动不探测 fs-web。fs-web 后起、重启或短暂不可用都不需要重启本服务。
- fs-web 不可达、5 秒超时或回非 2xx（404 之外）：503 `fs_unavailable`，消息附原因。
- fs-web 明确回 404：404 `device_not_found`，前端提示设备已不在清单里。
- 设备清单每次请求都转发，不缓存；ssh 参数在进程内缓存 60 秒并按设备单飞（同一台设备的并发请求只发一次 HTTP），因此 fs-web 里改了连接命令最迟 60 秒后在本服务生效。

## 设备清单

### `GET /devices`

转发 fs-web 的 `GET devices`，响应与 fs-web 同形（本服务只取名称与命令）：

```json
{"devices": [{"name": "nm105", "command": "ssh -p 10000 root@nm105"}]}
```

不缓存。fs-web 里增删改设备后重新请求即可看到变化。

## tmux 会话

服务端不维护会话注册表：WS 握手即启动一条全新 OpenSSH 子进程并 attach 到远端 tmux，会话的创建、列表、保活全部由远端 tmux 承担。按设备寻址的接口先从 fs-web 取该设备的 ssh 参数（见上节），再拼成一次 ssh 调用。

### `GET /devices/{device}/tmux-sessions`

经 ssh 在远端执行 `tmux ls` 并解析（ssh 参数附加 `tmux ls -F '...'` 执行一次）。批量调用以 `-o BatchMode=yes` 运行，要求密钥 / agent 免交互认证：需要交互密码的远端在这里直接返回认证失败，交互密码仍可在终端会话里输入。每轮先 `command -v tmux` 显式探测：tmux 不存在时由远端脚本打印固定标记，服务端据此返回 `null`（不依赖找不到命令时的退出码）。返回：

```json
{"sessions": [{"name": "ssh-main", "attached": 1, "created": 1700000000}]}
```

- 远端无 tmux：`{"sessions": null}`，前端据此列出 Linux（apt/dnf）与 macOS（brew）安装命令。
- 有 tmux 但无会话（exit 1）：`{"sessions": []}`。
- SSH 失败（不可达、认证失败、主机密钥问题等，ssh 退出码 255）：502 `ssh_error`，错误消息附 OpenSSH 自身 stderr，不再笼统报“tmux ls 异常退出”。

### `DELETE /devices/{device}/tmux-sessions/{name}`

移除远端 tmux 会话：经 ssh 在远端执行 `tmux kill-session -t <name>`（批量调用，`BatchMode=yes`）。会话内进程随之结束；前端把打开中的对应标签一并关闭。返回 `{"success": true}`。

- 会话名与终端 WS 同一白名单（ASCII 字母数字下划线连字符，1–64），非法返回 400 `bad_request`。
- 会话不存在等 tmux 自身失败：502 `ssh_error`，消息附 tmux 的 stderr（如 `can't find session`）。
- SSH 失败（退出码 255）：502 `ssh_error`，消息附 OpenSSH 自身 stderr。

### `GET /devices/{device}/tmux-sessions/{name}/windows`

列出一个 tmux 会话内的 window（tmux 状态栏里的「标签」）：远端执行 `tmux list-windows -t <name> -F '{window_index}|{window_name}|{window_active}|{window_panes}|{pane_current_path}|{pane_id}'`；若远端存在 `${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/state/running-sessions/*.json`，在同一轮 SSH 内读取并按 `tmuxPane == pane_id`（过滤超时/已退出进程、主会话优先于 subagent）附带 `pi_session`。返回：

```json
{
  "windows": [
    {
      "index": 0,
      "name": "bash",
      "active": true,
      "panes": 1,
      "cwd": "/srv/app",
      "pane_id": "%3",
      "pi_session": {
        "session_id": "abc12345",
        "session_file": "/home/u/.pi/agent/sessions/...",
        "status": "running",
        "model": "openai/gpt-5",
        "subagents": 1
      }
    }
  ]
}
```

- 远端无 tmux：`{"windows": null}`，前端不渲染 window 条。
- 会话不存在（exit 1）：`{"windows": []}`。
- SSH 失败（退出码 255）：502 `ssh_error`，消息附 OpenSSH 自身 stderr。

### `POST /devices/{device}/tmux-sessions/{name}/windows`

新建 window：远端执行 `tmux new-window [-n <name>] -t <name>:`，请求体 `{"name": ""}` 可省略，名称可空（tmux 默认以当前程序命名）。返回 `{"success": true}`。名称与会话名同一白名单，非法返回 400 `bad_request`；会话不存在等失败为 502 `ssh_error`。

### `POST /devices/{device}/tmux-sessions/{name}/windows/{index}/select`

切换会话的当前 window（`tmux select-window -t <name>:<index>`）。作用于远端 tmux server：正在 attach 的终端立即收到新画面。返回 `{"success": true}`；序号限 0–999，越界返回 400。

### `DELETE /devices/{device}/tmux-sessions/{name}/windows/{index}`

关闭 window（`tmux kill-window -t <name>:<index>`），其中窗格进程一并结束。返回 `{"success": true}`；失败语义同上。

### `GET /devices/{device}/terminal?tmux_session=<name>&cwd=<path>&cols=<n>&rows=<n>`

WebSocket 升级请求，启动一条全新 OpenSSH 子进程并 attach：

- 不带 `tmux_session`：执行 `tmux new -A -s ssh-main`（默认会话，不存在则新建）。
- 带 `tmux_session`：执行 `tmux new -A -s <name>`。会话名服务端白名单校验（ASCII 字母数字下划线连字符，1–64），非法返回 400 `bad_request` 后拒绝升级。
- `cwd`（可选）：远端初始目录，设备内绝对路径（如 `/srv/app`），供「在设备的这个目录打开终端」这类跨模块调用使用。校验规则：以 `/` 开头，不含 `'`、`\`、NUL、换行，不超过 4096 字节，否则 400 `bad_request`（空串按未提供处理）。
  - 不带 `cwd`：行为同上，初始目录由 tmux 自己决定（会话已有则以会话当前 window 为准）。
  - 带 `cwd`：`-c` 只在 tmux **新建会话**时生效，会话已存在时会被静默忽略，所以远端先 `tmux has-session -t <name>` 分流：
    - 会话不存在：`tmux new -A -s <name> -c <cwd>`，新会话落在该目录。
    - 会话已存在：`tmux new-window -t <name>: -c <cwd> && tmux attach -t <name>`，在会话里新开一个落在该目录的 window 再 attach。同一会话以不同 `cwd` 多次打开，每次都会多一个 window。
    - 远端无 tmux：`cd <cwd> 2>/dev/null; exec $SHELL`，回退的普通 shell 也落在该目录。
  - `cwd` 指向的目录不存在时 tmux 不报错，shell 落在登录目录；回退 shell 同理（`cd` 失败静默）。终端照常可用。
  - `cwd` 只在握手时生效一次：已打开的终端 WS 不会因再次传 `cwd` 而换目录。
- `cols`/`rows`（可选）：PTY 初始尺寸，取自前端终端面板实际大小，2–500，缺省或非法回退 80×24。
- ssh 以 `ssh -tt` 运行，强制分配远端 PTY；`StrictHostKeyChecking=accept-new` 首次连接自动接受主机密钥。
- 认证失败、主机不可达等错误原样经 WS 下发（OpenSSH 自身 stderr 输出），由前端红色内联显示。
- 远端无 tmux 时由远端侧一行启动命令回退普通 shell：终端内黄色提示首行说明已回退、次行给出 Debian/Ubuntu `sudo apt install tmux`、Fedora/RHEL `sudo dnf install tmux` 与 macOS `brew install tmux`；服务端不解析输出。

**帧协议**：

- 客户端 → 服务端：文本帧 JSON
  - `{"type":"input","data":"..."}`：写入 PTY stdin，单帧最长 64KiB，超长丢弃。
  - `{"type":"resize","cols":110,"rows":32}`：经本地 PTY 的 ioctl 调整窗口尺寸并触发 `SIGWINCH`，随 ssh `-tt` 同步到远端，2–500，超界忽略。
  - 其他类型与非法 JSON 忽略。
- 服务端 → 客户端：
  - 二进制帧：终端原始字节流（stdout/stderr 合并）。
  - 文本帧 JSON 事件：`{"type":"error","message":"..."}` 与 `{"type":"closed","message":"ssh 已退出，exit code 0"}`。发送后服务端关闭 WS 并终止子进程；远端 tmux 会话不受影响，重连即恢复。

WS 断开即终止 ssh 子进程，服务端无任何会话状态；持久性完全由远端 tmux 承担。

## 设备资源采样

服务端不缓存采样：每次请求就是一轮独立的批量 ssh（不分配 PTY）。远端先读两次 `/proc/stat` 算 CPU 使用率，再逐行输出 `key value`，随后在 ssh 通道上做一次问答应答量出网络往返延迟。

### `GET /devices/{device}/metrics`

采样一台设备的资源：

```json
{
  "hostname": "host-1",
  "cores": 8,
  "load1": 0.42,
  "load5": 0.38,
  "load15": 0.3,
  "cpu_percent": 12.7,
  "mem_total_kb": 16384000,
  "mem_available_kb": 9200000,
  "mem_free_kb": 3100000,
  "swap_total_kb": 2097152,
  "swap_free_kb": 2097152,
  "disk": { "total_kb": 102400000, "used_kb": 63488000 },
  "uptime_secs": 3865349,
  "net_rx_bytes": 540763071345,
  "net_tx_bytes": 518578085308,
  "latency_ms": 7.3,
  "processes": [
    { "pid": 1234, "name": "node", "mem_percent": 5.6, "rss_kb": 1148888 }
  ],
  "sampled_at": "2025-11-26T13:34:05.386Z"
}
```

- `load1` / `load5` / `load15`：远端 `/proc/loadavg` 前三列。
- `cpu_percent`：同一轮里两次 `/proc/stat`（间隔 0.25s）的忙碌占比，取不到内核计数时为 `null`。
- `mem_total_kb` / `mem_available_kb` / `mem_free_kb`：`/proc/meminfo` 的 `MemTotal` / `MemAvailable` / `MemFree`；已用 = Total - Available，可回收缓存 = Available - Free。
- `swap_total_kb` / `swap_free_kb`：`/proc/meminfo` 的 `SwapTotal` / `SwapFree`。
- `disk`：`df -kP /` 的总量与已用；`df` 不可用时为 `null`。
- `uptime_secs`：`/proc/uptime` 第一列。
- `net_rx_bytes` / `net_tx_bytes`：所有非 `lo` 网卡的累计字节数，速率由调用方按两次采样的差值除以时间得到。
- `latency_ms`：在 ssh 通道上做一次一问一答的往返耗时（毫秒，一位小数），不含 ssh 握手；4 秒内没有应答时为 `null`。
- `processes`：`ps -eo pid=,pmem=,rss=,comm= --sort=-rss` 的前 5 行（按常驻内存降序）；`ps` 不支持或失败时为空数组。
- `cores`：`nproc`，缺失时回退 `getconf _NPROCESSORS_ONLN`，仍取不到按 1 计。
- `sampled_at`：服务端采样时刻（RFC 3339，毫秒精度）。

整轮采样 15 秒超时，同样以 `-o BatchMode=yes` 批量执行，需要免交互认证。SSH 失败（不可达、认证失败）或远端缺少 `/proc` 数据返回 502 `ssh_error`，消息里附 ssh 自身的 stderr（截断到 400 字符）。

## 健康检查

### `GET /health`

返回文本 `ok`。不依赖 fs-web，fs-web 不可达时照常可用。
