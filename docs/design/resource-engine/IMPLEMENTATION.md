# resource-engine 实现过程约束

[SPEC.md](../../../packages/resource-engine/SPEC.md) 说「要什么」，本文说「怎么确保做到」：把 SPEC 里抽象的条款，转换成单一、可直接执行的测试用例。模块结构见 [STRUCTURE.md](STRUCTURE.md)。

## 原则

1. **SPEC 是唯一验收依据。** 全部条款对应的用例通过，就是可交付；任何实现改动只需回答「与 SPEC 还对齐吗」。
2. **黑盒。** 用例只通过公开入口（`ts/index.ts` 导出的方法加位置 URI）调用和观察。不 import `core/`、`napi/`，不依赖帧格式、文件布局、`.node` 名称、`ursi-agent` 参数。这样内部随便重构，用例不用改。
3. **一条条款一组用例，一个用例只断言一件事。** 用例名以条款编号开头，如 `L2-read-same-result`，失败时一眼定位到条款。
4. **本机与远程同一份用例。** 位置透明（L2）靠「同一用例对两种位置各跑一遍」证明，不写两份。
5. **每条条款至少一个自动化用例。** 无法自动化的条款（如 D1 全新机器）用固定的演练脚本，并在下表标注。
6. **SPEC 变更先于实现变更。** 新能力先增量写进 SPEC 并配用例，再写实现。

## 测试结构

```
packages/resource-engine/test/contract/
├─ harness/     公共夹具：建临时目录、起本机与远程目标、故障注入
├─ L-location.test.ts
├─ D-deploy.test.ts
├─ S-security.test.ts
├─ C-correctness.test.ts
├─ R-reliability.test.ts
├─ P-performance.test.ts
└─ I-boundary.test.ts
```

- **目标矩阵。** 夹具提供两个目标：`local`（`file:///tmp/…`）与 `remote`（经 `ssh localhost` 或 sshd 容器，设备名固定）。参数化用例对两个目标各跑一遍。仅限单一目标的条款（如 S5 的本机写成功）在用例里显式声明。
- **隔离。** 每个用例使用独立的临时根目录，结束后清理。
- **远程不可用时。** 远程用例标记为失败而不是跳过，避免「没跑也算绿」。

## 条款到用例

每行是一个可直接执行的用例：给定、动作、期望。

### L 位置透明

| 条款 | 用例 | 动作与期望 |
| ---- | ---- | ---------- |
| L1 | `L1-both-schemes` | 对 `file:///` 与 `ssh://` 各调用 `list`，都成功 |
| L2 | `L2-same-result` | 对两个目标在相同初始内容上依次执行全部文件方法，序列化结果（去掉时间戳、路径前缀）逐项相等；错误的 `code`、`status` 相等 |
| L3 | `L3-tilde-expands-on-target` | `realize('ssh://dev/~')` 等于远端 `echo $HOME`，且不等于本机 `HOME`（两者不同时才断言不等） |
| L4 | `L4-bad-uri`、`L4-unknown-device` | `realize('xx://')` 得 `bad_request`；`ssh://未登记/…` 得 `device_not_found` |

### D 远程零部署

| 条款 | 用例 | 动作与期望 |
| ---- | ---- | ---------- |
| D1 | `D1-fresh-host`（演练） | 清掉远端 `~/.local/share/ursi`，调用 `list`，成功 |
| D2 | `D2-upgrade-replaces` | 在远端放一个旧版本的 agent，调用后远端 `--version` 变为当前版本，且远端只有一份 agent 文件 |
| D3 | `D3-unreachable`、`D3-no-binary` | 设备地址不可达，在超时上限内得 `ssh_unavailable`；关闭自动下载且本机缺对应平台二进制，得 `ssh_unavailable` |
| D4 | `D4-no-credentials-stored` | 调用前后，引擎涉及的状态文件与日志中不含密码或私钥内容（以夹具生成的哨兵串为准） |

### S 安全

| 条款 | 用例 | 动作与期望 |
| ---- | ---- | ---------- |
| S1 | `S1-bad-segment-*` | 对 `read`、`write`、`delete` 逐个传入 `..`、`/`、`a/b`、`\`、含 NUL、含控制字符、256 字符的段，都得 `bad_request`，且根外无任何变化 |
| S2 | `S2-symlink-escape` | 根内放一个指向根外的符号链接，对其 `read` 与 `write` 都得 `path_outside_root`，根外文件未被改动 |
| S3 | `S3-root-swapped` | 先访问一次根；删除根并用指向别处的符号链接替换后再访问，得 `path_outside_root` 或 `not_found`，不得读到别处内容 |
| S6 | `S6-exec-cwd-only`、`S6-no-login-shell` | 在存在的目录里 `exec` 成功；cwd 不存在得 `not_found` 或 `not_dir`；命令输出的环境变量与调用方传入一致，不含登录 shell 加载的 profile 变量 |

### C 正确性

| 条款 | 用例 | 动作与期望 |
| ---- | ---- | ---------- |
| C1 | `C1-roundtrip-bytes` | 写入 0 字节、1 字节、含全部 0–255 字节值的缓冲、5 MiB 内容，读回逐字节相同 |
| C2 | `C2-write-conflict` | 读取得版本标记；另一方先写；再用旧标记写，得 `conflict`，文件保持另一方内容 |
| C3 | `C3-too-large`、`C3-binary`、`C3-exists`、`C3-not-dir` | 超限文件 `read` 得 `too_large`；二进制 `read` 得 `binary`；对已有名字 `mkdir` 得 `exists`；对文件执行 `list` 得 `not_dir` |
| C4 | `C4-exec-result`、`C4-exec-timeout` | `exec` 返回正确的退出码、stdout、stderr；`sleep 30` 配 1 秒超时，在约 1 秒内返回，且之后系统中没有该进程 |
| C5 | `C5-pty`、`C5-pty-backlog` | 开 PTY，写入 `echo hi\n` 收到 `hi`；`resize` 后 `stty size` 反映新尺寸；输入 `exit` 后收到 `exit` 事件。对端停止读取时灌满 PTY 写端，`resize` 仍立即生效（子进程恢复后 `stty size` 是新尺寸），积压继续写完（Linux 上 `head -c` 恰好读到灌入的字节数），进程正常退出 |
| C6 | `C6-watch-events`、`C6-watch-cancel` | 创建、修改、删除文件，各自在 2 秒内收到对应事件；取消后再改文件，3 秒内无事件 |
| C7 | `C7-error-table` | 触发表中每个错误码，断言 `code` 与 `status` 对应关系与 SPEC 一致，且错误对象只含 `code`、`status`、`message` |
| C8 | `C8-spawn-io`、`C8-spawn-kill-timeout` | `spawn` 实时分离输出 stdout 与 stderr，支持 `writeStdin` / `closeStdin` 与 `env` 透传；`kill()` 立即终止进程组并触发 `exit`；超时触发 `exit` 且 `timedOut: true`，无残留进程 |

### R 可靠性

| 条款 | 用例 | 动作与期望 |
| ---- | ---- | ---------- |
| R1 | `R1-link-drop-reconnect` | 发起一个长耗时请求后杀掉 ssh 进程，该请求得 `ssh_unavailable`；紧接着的下一次调用成功 |
| R2 | `R2-cancel-isolated` | 同一设备上开一条 watch 与一个慢请求，取消 watch，慢请求仍正常返回 |
| R3 | `R3-concurrent-results` | 并发 200 个读不同文件的请求，每个返回的内容都与自己的文件一致 |
| R4 | `R4-shutdown-clean` | 做完若干调用后 `shutdown`，3 秒内本机无 ssh 子进程，远端无 `ursi-agent --stdio` 进程 |

### P 性能

阈值在首次基线后登记在本节，之后只许放宽需经用户同意。

| 条款 | 用例 | 动作与期望 |
| ---- | ---- | ---------- |
| P1 | `P1-main-thread-free` | 对大目录 `list`、`exec sleep`，同时测事件循环延迟，最大值低于登记阈值 |
| P2 | `P2-remote-roundtrip` | 已连接后 100 次 `stat` 的中位耗时不超过「同链路 ping 往返加登记余量」 |
| P3 | `P3-concurrency-speedup` | 50 个各耗时 T 的远程请求并发完成的总时间小于 `0.3 × 50 × T` |
| P4 | `P4-soak` | 连续 10 分钟持续调用，末段相对首段的内存增量和文件句柄增量低于登记阈值 |

### I 使用边界

| 条款 | 用例 | 动作与期望 |
| ---- | ---- | ---------- |
| I1 | `I1-no-bypass` | 静态扫描 `apps/` 与 `packages/`（除本包），不得出现对用户工作目录的 `fs`、`child_process`、`node-pty`、`ssh2` 直接使用；工作台自身配置与各模块 home 的读写通过白名单豁免 |
| I2 | `I2-no-app-semantics` | 扫描本包源码与依赖：不出现 `git`、`sqlite` 的方法、数据结构与依赖（`Cargo.toml`、`package.json`）；`packages/git`、`packages/sqlite-query` 不 import 本包 |
| I3 | `I3-stateless` | 本包源码中不出现设备表或目录清单的持久化；`ursi-agent` 两次启动之间不读取上次运行写下的数据 |

## 执行方式与门禁

| 阶段 | 内容 | 触发 |
| ---- | ---- | ---- |
| 提交门 | L、S、C、I 条款（本机加 `ssh localhost`） | 每次提交 |
| 合并门 | 再加 R 条款与 D2、D3、D4 | 合并前 |
| 发布门 | 再加 P 条款与 D1 全新机器演练 | 发布前 |

## 变更流程

1. **新增能力。** 先在 SPEC 增量加条款（编号顺延），再在本文加对应用例，再实现。
2. **修改实现。** 不动 SPEC 与用例。用例全绿即对齐。
3. **用例与实现冲突。** 以 SPEC 为准；若 SPEC 本身有误，需用户声明重构后才允许改 SPEC。
4. **重构实现时。** 先保留旧实现，用同一批随机输入对拍新旧输出（含错误码），不一致即是语义漂移，需回到 SPEC 判断谁对。

## 应用层包的用例

S4、S5 随应用能力迁出，用例由各包自带（`packages/git/test/`、`packages/sqlite-query/test/`），用注入的本机 `exec` 跑真实 `git` 与 `sqlite3`：

| 原条款 | 现位置 | 用例 |
| ------ | ------ | ---- |
| S4 | `packages/sqlite-query` | 读取成功；`INSERT`、`DROP` 失败且库文件字节不变；`.shell` 开头被拒绝；缺少 `sqlite3` 得 `sqlite_unavailable` |
| S5 | `packages/git` | 暂存、提交、取消暂存往返；子目录工作目录的路径换算；空提交信息与越界路径段得 `bad_request`；无上游时 `push` 得 `git_unavailable` |
