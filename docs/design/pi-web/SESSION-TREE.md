---
parent: ../../../ARCHITECHTURE.md
---

# Pi Web 侧栏会话 parent 关系设计

侧边栏的会话列表要能看出「这条会话是从哪条分出来的」「这条是哪条会话派生的 subagent」。pi 自己在会话文件头部记录了这层关系，pi-web 从扫描到渲染一路把它丢掉了，本文补上这条链路，并回答「要不要动 packages/sidebar」：不动。

## 数据源与现状

pi 的会话身份关系有两处磁盘事实：

| 事实 | 写入方 | 位置 | 形态 |
| --- | --- | --- | --- |
| 分叉链 | pi SDK 的 fork / 占用续接 / fork 入口 | `<home>/sessions/.../<ts>_<uuid>.jsonl` 首行 header 的 `parentSession` | 父会话文件的绝对路径 |
| subagent 子会话 | 心跳扩展（运行期间） | 心跳文件 `state/running-sessions/<id>.json` 的 `parentSessionFile` | 父会话文件的绝对路径 |

subagent 子会话文件本身落在 `<父会话文件名去后缀>/subagents/agent-*.jsonl`，扫描器明确跳过该目录（`scan.ts` 的 `SUBAGENT_DIR`）——它是父会话的附属记录，不是独立会话，子会话只通过心跳占位实体在清单里露面。

现状是三个「有字段没接线」：

- 注册表 `PiSession.parentFile` 字段已在 `HTTP.md` 发布，但三条创建路径（扫描认领、运行时 mint、心跳占位）全部写死 `null`。
- 扫描器 `rowOf()` 读到了 header 却丢弃 `parentSession`。
- 心跳合流 `syncProcessRuntimes` 的 `ProcessSessionHint` 只带 `sessionFile/cwd/model`，`LiveSession.parentSessionFile` 解析后即弃。

前端 `SessionRow` 无 parent 字段，`groupSessions` 按项目分组、组内按修改时间倒序，分叉会话与普通会话混排，视觉上无从分辨。

## 决策

### 1. parentId 在前端解析，服务端只给 parentFile

服务端把 `parentFile`（原始事实）填进实体并照常下发；前端在组内用「文件路径 → 会话 id」索引解析出渲染用的 `parentId`。不采用服务端建 `filePath→id` 索引、投影时解析 `parentId` 下发的方案：

- `project()` 是整体展开，`parentFile` 一旦写入自动随实体下发，服务端零新增出口。
- 解析不到的场合（父被日期筛选筛掉、搜索未命中、父在别的扫描根）本来就要走「子升级为根」的降级，这逻辑只能在前端的可见集合上做，服务端解析是重复劳动。
- 索引方案在「子实体先到、父实体后到」时要给父实体 upsert 加子实体 re-bump，多一套状态与测试面；前端解析是无状态纯函数，帧乱序无影响。

### 2. parentId 从父文件名推导，不做路径归一

pi 的会话文件名内嵌会话 id（`<ts>_<uuid>.jsonl`，与 `scan.ts` 的 `FILE_NAME_UUID`、`idOf()` 同源）。前端解析 `parentId` 直接取 `parentFile` 文件名里的 uuid，不做路径字符串比对：

- 不受符号链接、尾斜杠等路径拼写差异影响；
- 父会话不在清单（跨根、已被删）时自然解析为 null，行为与降级规则一致；
- 未知格式退化为 null，无需迁移老数据。

前提是 header id 与文件名 uuid 一致，这在 pi 正常产出下成立（`idOf` 对 pi 格式优先取 header.id，扫描结果里两处同源）。实现时用真实 fork 文件抽验一次。

### 3. parentFile 的写入覆盖全部三条实体创建路径

- **扫描认领**（`upsertDisk` 的 `discovered/evicted` 分支）：`DiskRow` 新增 `parentFile`，认领时写入。
- **运行中实体**（`upsertDisk` 的非认领分支）：`parentFile` 是文件头事实、文件存在期间不变，实体字段为 null 而行带值时无条件补写（幂等）。只补认领分支会让 pi-web 自己续接（占用分叉）出的运行中新会话长期缺链，直到被驱逐后重扫。
- **运行时 mint**（`syncRuntime` 新建实体）：`RuntimeSnapshot` 增加 `parentSessionFile`，`createChat` 装配完按会话头回填。同前，认领分支只覆盖「先扫到再运行」的顺序。
- **心跳占位**（`syncProcessRuntimes`）：`ProcessSessionHint` 增加 `parentSessionFile`，占位实体创建时写入。`live-sessions.ts` 的解析已存在，只差透传。

扫描索引落盘（`scanner.load()`）对新字段是展开保留，旧索引读回缺字段按无父处理，`version: 1` 不动；但**已落盘的老缓存不会因此重读文件**——指纹是 size+mtime，老会话的 `parentFile` 要等文件下次变化或重扫才补上，属可接受的收敛延迟，不为它做索引版本升级。

### 4. 心跳占位实体的清理：扫描驱动，不做定时 GC

subagent 会话结束后心跳文件被删，占位实体失去运行态，`disk` 仍是 null，现状是**永远留在注册表平铺在侧栏**（12 位 id 行），只增不减。借本特性一并收掉，但采用扫描驱动而非「discovered 且 disk=null 且无 runtimes 就删」的即时规则：

- 即时规则会误删：心跳进程正常退出 → 心跳文件删除 → 占位失去运行态 → 即刻被删，而磁盘文件真实存在，下一轮扫描（15 秒节拍）重新建出，表现为行闪烁。
- 扫描驱动：某作用域 `list()` 完成后，删除「origin 匹配该作用域、`state=discovered`、`disk=null`、无 runtimes、且 `filePath` 不在本次扫描结果」的实体。真残留（失联心跳、subagent 结束）在扫描后清掉；还在扫描队列里没轮到的文件不受影响。`evicted`、`minted`（本进程运行时建的）与任何带 runtimes 的实体不碰。
- 兜底：`filePath` 为 null 的占位（心跳给了会话文件但路径判不出归属）也按上述条件清理。

### 5. 不动 packages/sidebar，链缩进自持 CSS

`SidebarGroup` 的语义是「点父行 = 翻转折叠 + 选中（设 cwd）」，链行点行 = 打开轨迹页，两者语义不同；包的 SPEC 又刻意「不做树」，收编标准是「多个应用重复实现」。为单一消费者往共享包里加原语是过度设计。做法：

- pi-web 在 `module.css` 自持约十行链容器样式（缩进 `depth × 12px`、参考线 `::before`），与包的 `--sb-indent` 口径对齐但不借它的类名；
- 折叠 chevron 放在行 `leading`，`stopPropagation`，点行仍走打开轨迹；
- 第二个真实消费者出现时再收编。

### 6. 渲染规则：先切片、后建森林、链内折叠

组内渲染顺序固定为：

1. **切片**：沿用 `useGroupFold` 的 `visibleCount`，按修改时间倒序取前 N 条；
2. **建森林**：切片内可见行分成根（无 parentFile，或 parent 不在切片内）与子行，子按时间倒序挂到父下，父不在切片内的子升级为根（带着自己的子链，视觉上是一棵无头树）；
3. **链内折叠**：链键 `chain:<根 id>`，默认折叠；链内含会话页正指向的 `activeId`、或任一行有运行态（活会话，与现有「活会话豁免日期筛选」同一逻辑）、或搜索命中任一行时强制展开。强制展开**压过用户的手动折叠记录**：`useGroupFold` 现有的 `folded[key] ?? default` 模式会让一次手动折叠永久压住强制展开，链的展开态改为 `forceOpen || (folded[key] ?? default)`，用户折叠只对不含强制条件的链生效。
4. **行渲染**：有可见子行的行在 `leading` 加 chevron；行点击、右键菜单行为全部不变。绿点、模型名等存活信息照旧按行渲染，子行与父行无差别。

「显示更多」先于森林执行，因此「显示更多」后子行会从根位置跳回父下，这是既定规则不是 bug，写进验收。

### 7. 搜索逐行过滤，不做家族吸附

搜索命中的行进切片，父被筛掉时子按规则 2 升级为根展示。不为「命中父时自动带出未命中子」做吸附：链内折叠已保证点开就能看到全链，吸附会让搜索结果混入未命中内容，违背逐行过滤的直觉。

## 涉及文件

| 阶段 | 文件 | 改动 |
| --- | --- | --- |
| 服务端 | `server/src/sessions/scan.ts` | `rowOf()` 提取 `header.parentSession` 进行；`DiskRow` 输出带 `parentFile` |
| 服务端 | `server/src/sessions/registry.ts` | `DiskRow` 加字段；`upsertDisk` 两分支写/补 `parentFile`；`ProcessSessionHint` 加 `parentSessionFile`；`list()` 后做占位清理 |
| 服务端 | `server/src/runtime/live-sessions.ts` | `syncLiveSessions` 的 hint 透传 `parentSessionFile` |
| 服务端 | `server/src/runtime/chat.ts` | `RuntimeSnapshot` 加 `parentSessionFile`，`createChat` 装配后按会话头回填 |
| 前端 | `web/src/views/sessions/api.ts` | `SessionEntity`/`SessionRow` 加 `parentFile`，`toRow` 透传 |
| 前端 | `web/src/views/sessions/lib/format.ts` | 新增 `buildSessionForest(rows)`：路径→id 索引（文件名推 uuid）、切片内建森林、孤儿升级 |
| 前端 | `web/src/views/sessions/hooks/useGroupFold.ts` | 链键 `chain:<id>`，`forceOpen` 优先于用户记录 |
| 前端 | `web/src/views/sessions/components/SessionGroupList.tsx` | 组内先切片再建森林，递归渲染；行 `leading` 加 chevron |
| 前端 | `web/src/views/sessions/module.css` | 链容器缩进与参考线，约十行 |
| 文档 | `apps/pi-web/HTTP.md`、`apps/pi-web/SPEC.md`、`ARCHITECHTURE.md` 设计索引、本文件落地记录 | 同步 |

`packages/sidebar` 不改。

## 验收

- fork 出的会话（含占用续接分叉）在侧栏缩进挂在源会话下，源会话行有 chevron，点行进轨迹页、右键菜单不变。
- 运行中的 subagent 子会话以占位行挂在父会话下，带绿点；其链默认展开（活会话强制展开规则）。
- 父被日期筛选、搜索或「显示更多」切片排除时，子升级为根正常展示，无悬空 chevron。
- 心跳结束后（会话结束或进程退出）占位行在下一轮扫描后消失；真实会话文件不闪烁。
- 会话页正指向链内任一会话时该链强制展开，用户先前的手动折叠不压住它。
- 既有测试全绿：`npm run test -w @ursi/sidebar` 不受影响；pi-web 服务端与前端新增用例覆盖三条 parentFile 写入路径、占位清理不删真实会话、森林孤儿升级、链折叠强制展开、切片先于森林。

## 风险

- **header id 与文件名 uuid 不一致的文件**（手工构造或异常产物）：`parentId` 解析错或为 null，表现是链挂错或平铺。不为防御它做路径归一（见决策 2），出现时按数据问题处理。
- **老扫描缓存**：老会话的 `parentFile` 要等文件变化或手动重扫才补上，侧栏短期看不到部分老链。可接受，不为它升级索引版本。
- **subagent 占位的 cwd**：subagent 头部 cwd 若与父不同，占位会落进另一个项目组，链跨组。概率低（心跳占位用 hint 的 cwd，与父一致），实现时抽验真实数据；若确有跨组，按「父不在组内 → 根」降级，不做跨组连线。
- **chain 键与组折叠键共用一个 state**：`chain:` 前缀避免冲突，`useGroupFold` 的类型从组键放宽为折叠键即可，不拆两个 store。

## 落地记录

2026-XX-XX 实现完成（与设计一致，两处实现细节的偏差见下）。

- 服务端：`rowOf()` 提取 `parentSession` 进 `DiskRow.parentFile`；`upsertDisk` 三分支按设计写/补；`syncRuntime` 经 `RuntimeSnapshot.parentFile` 接收 `createChat` 从 `sessionManager.getHeader()` 取的值；`ProcessSessionHint.parentSessionFile` 由 `live-sessions.ts` 透传；占位清理实现为 `pruneHeartbeatPlaceholders(root, scannedPaths)`，挂在 `service.ts` 的 `scanner.list()` 之后。命名偏差：`RuntimeSnapshot` 字段叫 `parentFile`（不是 `parentSessionFile`），与 `DiskRow` 同名。
- 清理的作用域从「origin 匹配」改为「扫描根路径前缀匹配」：单测发现同一 origin（home）下多个扫描根时，按 origin 清会误删其它根里还没扫到的占位；按根前缀限定后，只有文件确实落在这个根下的占位才可能被清。前缀匹配的已知边界是「文件在根内但本轮扫描因截断未覆盖」仍会误删，但扫描截断时本轮本来就不完整，与设计里「还在扫描队列里没轮到的文件不受影响」的假设一致（逐根扫描，每个根独立完成）。
- 前端：`api.ts` 投影透传 `parentFile`；`format.ts` 新增 `sessionIdOfPath()` 与 `buildSessionForest()`；`useGroupFold` 增加 `isChainFolded(key, forceOpen)` / `toggleChain`，链键 `chain:<id>` 与组键共用 state；`SessionGroupList` 内部 `SessionForest` 递归渲染，强制展开条件在节点上计算（子树含 activeId 或任一行有运行态，含子行运行中的 subagent）；`module.css` 链容器缩进与参考线。缩进口径后续修正（`14eb504`）：容器原按 `--chain-depth × 12px` 缩进，第一层 depth=0 时 margin 为 0，子行的 padding 24 + spacer 18 与父行（组内 24 + leading 18）文字完全平齐，链视觉不可见；改为每个容器固定缩进 18px（chevron 14 + gap 4）逐层累加，参考线 left 13px 逐层落在父行 chevron 中心正下。
- 测试：服务端新增 `test/parent-tree.test.ts`（扫描认领、运行中补写/不覆盖、占用分叉补写、心跳占位带链、占位清理三条件、作用域隔离）；前端 `format.test.ts` 森林四例、`useGroupFold.test.ts` 链折叠三例、`module.test.tsx` 侧栏链渲染一例（活链强制展开）。服务端 140 例、前端 87 例全绿。
- 文档：HTTP.md 会话实体补 `parentFile` 语义；SPEC.md 会话实体与侧栏验收补三条写入口径与前端建链规则。
