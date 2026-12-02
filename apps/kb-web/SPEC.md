---
parent: ../../SPEC.md
depends-on:
  - ../../packages/location/SPEC.md
  - ../../packages/workspace-shell/MODULE-CONTRACT.md
references:
  - core/SPEC.md
  - engine/SPEC.md
  - cli/SPEC.md
  - mcp/SPEC.md
  - hook/SPEC.md
  - server/SPEC.md
  - web/SPEC.md
  - ../../docs/design/kb-web/CARD-BOX.md
  - ../../docs/design/kb-web/IMPLEMENTATION.md
  - ../../docs/design/kb-web/HOOK-MEMORY.md
---

# kb-web 卡片盒知识库

## 功能意图

`kb-web` 是一个 **Agent 优先**的纯文本 Markdown 卡片盒知识管理系统，不做预设文件夹分类、不写体系长文、不建外部数据库或向量库。借鉴卢曼笔记盒（Zettelkasten）的思想，每条知识沉淀为**入库即不可变**的高密度原子论述卡：在卡片编号 `D[A-Z]*[a-z]?` 中直接编码两类弱隐含关系（同类实例 `congener` 与一位相邻知识 `adjacent`），用显式引用链（`refs`）记录跨卡片推理依据，用“立新卡取代旧卡（`supersede`）”完成新陈代谢。日常探查、建卡与迭代主要由无状态 Agent 驱动，人类通过阅读工作台漫游卡片脉络。

顶层设计取舍见 [卡片盒知识库设计](../../docs/design/kb-web/CARD-BOX.md)；协议细节与工程保障机制见 [实现方案](../../docs/design/kb-web/IMPLEMENTATION.md)。

---

## 模块拆分与抽象接口

系统按职责稳定性分为单向依赖的五个子模块，本规格仅声明模块间的抽象能力边界，各模块内部规则与验收见各自 `SPEC.md`：

```mermaid
flowchart BT
    Core["kb-core（原子知识卡·ID 代数·O(1) 相邻与图公理）"]
    Engine["kb-engine（5 接口微内核 SDK·可插拔检索与插件槽）"]
    CLI["kb-cli（纯文本命令行薄适配层）"]
    MCP["kb-mcp（标准工具协议薄适配层）"]
    Hook["kb-hook（Agent 自动记忆回路适配层）"]
    Server["kb-server（HTTP 服务薄适配层）"]
    Web["kb-web（浏览器阅读工作台·外壳只读契约）"]

    Engine -- "复用不可变实体、赋号与相邻检索" --> Core
    CLI -- "调用 SDK" --> Engine
    MCP -- "调用 SDK" --> Engine
    Hook -- "前召回与后沉淀" --> Engine
    Server -- "映射 /api" --> Engine
    Web -- "消费 HTTP" --> Server
```

| 子模块 | 职责边界 | 对外提供的抽象功能接口 |
| --- | --- | --- |
| **[kb-core](core/SPEC.md)**<br>核心实体与相邻内核 | 永久稳定、零 IO、零阈值配置的纯函数层：定义卡片编解码、两段式 ID 代数、一位差距相邻检索与有向图公理 | `parseCard` / `formatCard`、`parseId` / `allocateId`（默认 `D` / `congener` / `adjacent`）、`neighbors`、`links`、`checkGraph`（严格 $O(1)$） |
| **[kb-engine](engine/SPEC.md)**<br>微内核管理 SDK | 集成 `kb-core` 与本机版本基线，固定 5 个根接口并开放 `SearchProvider` 与命名空间隔离的 `KbPlugin` 扩展协议 | 只读 `listCards`、`getCard`、`search`、`check`；唯一写入口 `commit`（支持 `dryRun`）；插件挂载与获取 `createKbEngine({ plugins })` / `engine.plugin(name)` |
| **[kb-cli](cli/SPEC.md)**<br>命令行薄适配层 | 终端参数与纯文本输出映射，零独立业务逻辑 | `kb search`、`kb show`、`kb check`、`kb submit [--dry-run]` |
| **[kb-mcp](mcp/SPEC.md)**<br>工具协议薄适配层 | 标准工具协议与结构化输入输出映射，零独立业务逻辑 | `kb_list_cards`、`kb_search`、`kb_get_card`、`kb_check`、`kb_submit`、`kb_init` |
| **[kb-hook](hook/SPEC.md)**<br>自动记忆回路适配层 | 在日常交互生命周期中驱动前召回提醒与回合后异步提炼入盒 | 回合前召回提示、回合后增量捕获、查重择关系与门禁入盒 |
| **[kb-server](server/SPEC.md)**<br>HTTP 薄适配层 | 同源 `/api` JSON 路由映射与静态托管，零独立业务逻辑 | 一对一暴露 `kb-engine` 的 `listCards`、`getCard`、`search`、`check`、`commit` 及目录绑定能力 |
| **[kb-web](web/SPEC.md)**<br>浏览器阅读工作台 | 邻域聚簇浏览与卡片/SVG/邻域/引文全景跳转界面 | 浏览器阅读界面；向工作区组合根仅导出只读 `commands`（`search`、`getCard`） |

---

## 系统级闭环验收

1. **Agent 探查—择关系立卡—新陈代谢闭环**：Agent 阅读知识库根目录 `AGENTS.md` 后，通过 `kb-cli` 执行 `search` / `show` 探查既有卡片与隐含邻域，选定关系（默认、`congener` 或 `adjacent`）与 `refs` 调用 `submit` 新建不可变知识卡或标记 `supersede` 取代旧卡，校验零阻断错误后写入版本基线并立即可被检索读取。
2. **双通道等价与全景阅读闭环**：`kb-cli` 与 `kb-server` 共用同一 `kb-engine` SDK，读写行为与校验错误码完全一致；人在 `kb-web` 中可在 `congener` 实例簇、一位相邻 `adjacent` 卡与 `refs`/`citedBy`/`supersede` 链路间自由跳转顺读。
3. **跨模块只读召回闭环**：工作区其他模块经组合根调用 `commands.search` / `commands.getCard` 时无副作用地返回已确认基线内容。
