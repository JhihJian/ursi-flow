---
parent: ../../SPEC.md
depends-on:
  - ../../packages/location/SPEC.md
  - ../../packages/workspace-shell/MODULE-CONTRACT.md
references:
  - ../../docs/design/kb-web/CARD-BOX.md
---

# kb-web 卡片盒知识库

## 功能意图

管理一份用 Git 做版本管理的纯文本 Markdown 卡片盒知识库，主要由 Agent 负责总结、写入、整理和维护。知识卡身份稳定，结构卡可以随时调整，两者分开。所有写入走同一种"变更集"，先经机器校验不变量，再按风险自动提交或交人审阅；检索和导航只读已提交的基线。人负责设定规则、审阅高风险变更、事后审计和回退。

设计取舍见 [卡片盒知识库设计](../../docs/design/kb-web/CARD-BOX.md)。

> 实现状态：本规格为新版设计，代码正在迁移中。迁移完成之前，现行接口以 [server/HTTP.md](server/HTTP.md) 为准。

## 术语

| 术语 | 含义 |
| --- | --- |
| 基线 | 知识库 Git 仓库的 HEAD 提交 |
| 知识卡 | 编号为正整数的原子论述卡 |
| 结构卡 | 编号为 `S<n>` 的卡，内容是共性思考加若干带 ID 的分叉端口 |
| 端口地址 | `S3#a`，即结构卡编号加端口 ID |
| 未落位 | 没有挂在任何结构卡端口下的知识卡，由计算得出 |
| 变更集 | 基于某个 `baseSha` 的一串有类型操作，是唯一的写入方式 |
| 问题 | 校验结果中的一条，字段为 `{ level, code, target, message, hint }` |

---

## 一、卡片格式

### 知识卡

```markdown
---
id: 42
title: 虚拟地址映射反查
cues: [FakeIP, 198.18.0.0/15, DNS劫持]
refs: [19, 31]
created: 2026-12-01
---

自包含的原子论述，可内嵌 <svg>…</svg>，正文中可用 [[id]] 提及其他卡片。
```

可选字段：
- `status`：`active` 或 `superseded`，缺省为 `active`；
- `supersededBy`：当 `status` 为 `superseded` 时必填；
- `aliases`：旧编号，仅用于迁移后让旧引用仍能解析。

### 结构卡

```markdown
---
id: S3
title: 透明代理流量拦截
cues: [TPROXY, 透明网关]
created: 2026-12-01
---

共性思考：所统摄卡片的共同本质与前提。

## [a] 控制面地址映射欺骗
- [[42]]：用虚拟地址换无状态域名反查，代价是污染客户端 TTL

## [b] 数据面内核态透明劫持
- [[S7]]：内核态免 NAT 转发引发的路由表与回包分化
```

挂载项可以指向知识卡，也可以指向结构卡。同一张知识卡可以挂在多个端口下。

### 验收
- 文件名由系统按 `{id}-{title}.md` 派生，统一采用 NFC 编码。标题变更后，提交时文件会自动重命名，全库引用无需修改。
- 解析以元信息为准。人手动改出的文件名与标题不一致时，不影响读取，下一次涉及该卡的提交会自动修正文件名。
- 编号用不用引号（`42` 或 `"42"`）都能解析，且视为同一编号。
- 知识库根目录下的 `AGENTS.md`、`README.md`、`kb.config.json` 和隐藏条目不算卡片；子目录中的文件一律忽略。

---

## 二、校验：三级问题

| 级别 | 是否阻断 | 规则 |
| --- | --- | --- |
| `error` | 阻断 | 元信息可解析；`id` 格式合法且全库唯一；`refs`、`[[id]]`、挂载项、`supersededBy` 指向的卡片都存在；不能自引用；结构卡之间的挂载无环；端口 ID 在卡内唯一，且标题格式为 `## [id] 名称`；同一端口内挂载项不重复；文件名不含路径分隔符或非法字符，且不能越出根目录 |
| `confirm` | 阻断，除非在变更集中确认并写明理由 | 疑似重复：新建知识卡与已有卡的 BM25 归一化相似度超过阈值 |
| `warn` | 不阻断 | 标题超长（默认 9 字）；正文字数超出区间（默认 150–350 字，CJK 字符每个计 1 字，拉丁词计 1 字，SVG 不计）；SVG 超过 1 张；结构卡分叉数不在区间内（默认 2–4）；结构卡的端口全部为空；`refs` 指向已被取代的卡 |

所有阈值都写在知识库根目录的 `kb.config.json` 中，缺省时使用上表默认值。

### 验收
- 每条问题都包含稳定的错误码 `code`、出错位置 `target`（如 `{ cardId, field }` 或 `{ port: "S3#a" }`）、可读的说明 `message` 和机器可执行的修复提示 `hint`。错误码清单写在 `HTTP.md` 中，只能新增，不能修改含义。
- 变更集的校验口径：**修改到的文件零 `error`，未修改的文件不新增 `error`**。基线中原本就有、且本次没涉及的 `error` 不阻断提交。
- 校验是纯函数，前端、服务端和命令行共用同一份实现。对同一棵文件树，三处的结果完全一致。
- 提供命令行工具 `kb-lint <dir>`：对任意一个知识库目录输出 JSON 格式的问题清单；有 `error` 时退出码非 0。可以用作 Git pre-commit 钩子。

---

## 三、变更集写入

```ts
type ChangeSet = {
  baseSha: string | null           // 空库时为 null
  author: string                   // Agent 或人的标识
  rationale: string                // 本次变更的理由，必填
  ops: Op[]
  acknowledge?: Array<{ code: string; target: string; reason: string }>
}
type Op =
  | { op: 'create_card'; tempId: string; card: CardInput; placeAt?: Array<{ port: string; reason: string }> }
  | { op: 'update_card'; id: string; patch: Partial<CardInput> }
  | { op: 'delete_card'; id: string }
  | { op: 'place';   id: string; port: string; reason: string }
  | { op: 'unplace'; id: string; port: string }
  | { op: 'supersede'; id: string; by: string }
  | { op: 'add_port' | 'rename_port' | 'remove_port'; ... }
  | { op: 'split_port'; port: string; into: NewStructure; move: string[] }
  | { op: 'merge_structures'; from: string[]; into: NewStructure }
  | { op: 'promote_root'; children: string[]; root: NewStructure }
```

同一个变更集内，可以用 `$tempId` 互相引用（如 `refs: ["$a"]`、`port: "$s#a"`）。

### 验收
- **试运行**：`dryRun: true` 时返回问题清单、生成的文件预览和森林 diff，不产生任何提交，结果与正式提交完全一致。
- **原子性**：一个变更集要么全部提交为一个 Git commit，要么什么都不改变。
- **编号分配**：提交时为新卡分配正式编号，知识卡取全局最大编号加 1，结构卡取最大 `S` 编号加 1，并返回 `idMap: { tempId → id }`。并发提交由进程内互斥锁串行化，编号不会冲突，也不会跳号。
- **过期检测**：如果 `baseSha` 不等于当前 HEAD，系统检查变更集修改到的文件在这期间是否被改过。没被改过就自动基于 HEAD 重新校验并提交；被改过就返回 `stale_base`，同时列出冲突的文件和卡片。
- **幂等**：携带相同 `idempotencyKey` 重复提交时，返回第一次的结果，不会重复建卡。
- **疑似重复**：新建知识卡时如果命中 `confirm` 级疑似重复，返回相似卡片的编号、标题和相似度；只有在 `acknowledge` 中逐条写明理由后才能提交。
- **纯结构操作**（端口和结构相关的操作）只修改 `S*.md` 文件，知识卡文件字节级不变。
- **删除卡片**：只要还有卡片通过 `refs`、`[[id]]`、挂载项或 `supersededBy` 指向它，就返回 `error` 并列出全部引用方。
- **提交记录**：每个 commit 的 message 包含 `rationale`，以及 trailer `Kb-Author`、`Kb-ChangeSet`、`Kb-Acknowledged`（如有确认项）。

---

## 四、风险分级审批

`kb.config.json` 中的 `approval` 字段规定哪些操作自动提交、哪些需要人工审阅。缺省规则如下：

| 自动提交 | 人工审阅 |
| --- | --- |
| `create_card`（知识卡）、`update_card`（知识卡）、`place`、`unplace`、`supersede` | `delete_card`、所有结构卡的新建与端口和结构操作、修改 `kb.config.json` 或 `AGENTS.md` |

一个变更集中只要有一个操作需要人工审阅，整个变更集就进入审阅队列。

### 验收
- 只包含自动提交类操作、且通过校验的变更集，立即提交，返回 `committed`。
- 需要人工审阅的变更集返回 `queued` 和变更集编号，保存在 `$URSI_HOME/kb-web/changesets/` 下。人在审阅视图看到的是森林 diff（结构前后对比、移动了哪些卡、拆分了哪些端口）、卡片渲染效果和问题清单。审阅结果为通过（按第三节流程提交）或驳回（必须附意见）。
- Agent 用 `getChangeSet(id)` 读取状态（`queued`、`committed`、`rejected`、`stale`）和人工意见。驳回的变更集保留 30 天。
- **回退**：`revert(commitSha, rationale)` 会生成一个反向变更集，同样走校验和审批流程。如果反向变更会破坏不变量（例如回退"新建 42"，而 42 已被别的卡引用），就返回 `error` 并列出受影响方。
- 修改 `approval` 配置本身永远需要人工审阅，这条规则不能通过配置关闭。

---

## 五、只读检索与导航

所有读接口都只读基线，返回结果中都带有 `headSha`，供调用方记录快照。

### 验收
- **空库**：返回空集合，`headSha` 为 `null`，不报错。
- **基线有问题时仍可读**：基线中存在 `error` 时，检索和导航照常返回；有问题的卡片附带它自己的 `issues`，不会导致整个请求失败。
- **`search({ query, limit })`**：用多域加权 BM25 打分。权重：`title` 和 `cues` 高，端口原因（计入被挂载的卡）中，正文低（去掉 SVG 标签语法，保留图内文字）；中文同时按单字和相邻二字切词；被取代的卡降低权重。每条命中返回卡片全文、所在结构路径及挂载原因、同端口邻卡摘要、`refs` 和 `citedBy` 摘要；被取代的卡还会附上取代它的卡。
- **`context({ query, budget })`**：面向 Agent 的一次性上下文接口。按以下优先级在 token 预算内组装内容：命中卡片全文 → 结构路径及原因 → 邻卡标题 → 引用脉络标题。超出预算时从低优先级开始截断，并返回 `truncated: true`，结果中不会出现半张卡片。
- **`forest()`**：返回所有根结构卡（没挂在任何结构卡下的结构卡）构成的森林。每个端口包含 `{ portId, name, items: [{ id, kind, title, reason }] }` 和负载计数，同时单独返回未落位知识卡列表。
- **`getCard(id)`**：返回卡片原文、解析后的字段、结构归属路径、`refs`、`citedBy`、取代关系和 `issues`。也可以用 `aliases` 中的旧编号查询。

---

## 六、维护任务

`maintenance()` 根据基线和配置实时计算出待办任务，不保存任何任务状态。每条任务包含 `{ kind, targets, detail, suggestedOps }`。

| kind | 何时出现 |
| --- | --- |
| `unplaced` | 知识卡未落位的时间超过配置天数（默认 7 天） |
| `cluster_candidate` | 多张未落位卡之间引用密集或彼此相似，建议新建结构卡 |
| `port_overloaded` | 端口负载超过配置阈值（默认 7） |
| `structure_thin` | 结构卡分叉数不在区间内，或共性思考缺失或过短 |
| `superseded_ref` | 某张卡的 `refs` 指向已被取代的卡，需要改指向新卡，或在正文中说明为什么保留旧引用 |
| `style` | 所有 `warn` 级问题 |
| `baseline_error` | 基线中已有的 `error`，比如人手动改文件造成的问题 |
| `stale_review` | 审阅队列中超过配置天数、或已经过期的变更集 |

### 验收
- 同一个基线和配置，算出的任务清单完全一致。任务对应的问题被修复并提交后，下次计算时该任务自动消失。
- `suggestedOps` 是可以直接放进变更集的操作片段（可能缺少需要 Agent 填写的 `reason` 等字段）。

---

## 七、Agent 自描述

### 验收
- 初始化知识库时，在根目录生成 `kb.config.json` 和 `AGENTS.md`，并提交第一个 commit。初始化不再创建任何占位卡片。
- `AGENTS.md` 由系统根据校验规则和当前配置生成，内容包括卡片格式、三级问题、审批规则、写作建议和变更集示例。配置变化后随同一次提交重新生成，保证规范文档与实际执行的规则始终一致。
- `guide()` 返回 `AGENTS.md` 的原文、`kb.config.json`、错误码清单和变更集的 JSON Schema。

---

## 八、模块协作边界

### 验收
- 前端工厂导出具名 `commands`，供组合根注入：只读的 `search`、`context`、`forest`、`getCard`、`maintenance`、`guide`，以及写入的 `submit`、`getChangeSet`、`revert`。其中 `search({ query, limit })` 的形状保持兼容，router-web 不需要改动。
- 本模块不 import 其他业务模块。目录浏览、Agent 起草等能力由组合根作为可选能力注入。
- 知识库位置只接受本机位置 URI（`file:///abs/path`），拒绝 `ssh://` 和相对路径。

### Agent 命令行

给 Agent 一个不经过 HTTP、不依赖服务在线的知识库入口。CLI 直接复用服务端的仓储实现，与 HTTP 接口走同一段代码，读写同一份 Git 基线与变更集队列。

- `kb search <查询词> [--limit n]`：与 `search()` 等价，输出为纯文本，无 JSON、无颜色、无表格。
- `kb show <编号>`：与 `getCard()` 等价。
- `kb submit --author <标识> --rationale <理由> (--ops-json <文件> | -)`：提交变更集，与 `submit()` 等价。退出码：`0` 成功或已入审阅队列；`1` 校验未通过（逐条列出问题）；`2` 参数错误或目标不存在；`3` 内部错误。
- `kb status <变更集编号>`：与 `getChangeSet()` 等价，输出状态与人工意见。
- 库根目录 `AGENTS.md` 由系统生成（见第七节），内容包含这三条命令的用法。

---

## 九、实现分层

### 验收
- 服务端分为三层：
  - `core/`：解析、建索引、校验、应用操作、BM25，全部是纯函数，不做 IO；
  - `store/`：Git 读写与变更集持久化；
  - 业务编排层：互斥锁、过期检测、审批流转。
- `core/` 用表驱动测试覆盖全部错误码，前端从同一份源码引用它。

---

## 十、旧库迁移

### 验收
- 提供一次性迁移脚本，作为一个可以回退的 commit 提交，完成以下转换：
  - 给端口按原有顺序补上 `[a]`、`[b]` 这类 ID；
  - 把 `S0` 下的挂载项改为未落位，然后删除 `S0`；
  - 把孪生续卡 `42a` 转为新编号的独立卡，`refs` 引用原主卡，旧编号写入 `aliases`；
  - 把所有文件名统一为 NFC。
- 迁移后对新库运行 `kb-lint`，不出现新增的 `error`；所有旧引用（包括 `[[42a]]`）都能解析。
