---
parent: ../SPEC.md
depends-on:
  - ../../../packages/location/SPEC.md
  - ../core/SPEC.md
references:
  - ../../../docs/design/kb-web/CARD-BOX.md
  - ../../../docs/design/kb-web/IMPLEMENTATION.md
---

# kb-engine 卡片盒微内核与插件化管理 SDK

## 功能意图

`kb-engine` 是以微内核 SDK 形态交付的卡片盒管理引擎。它在底层长期稳定的 [`kb-core`](../core/SPEC.md) 之上，提供**固定不变的 5 个核心管理接口**与**两个标准扩展点（检索策略槽 `SearchProvider` 与受控插件协议 `KbPlugin`）**。内核独占并强制守护知识卡的不可变性、图公理与原子版本提交；全文字面检索策略、写作风格规范以及未来的高级组织与审阅能力均通过插件协议无侵入挂载，无需修改引擎接口。

## 对外抽象接口

- **引擎装配与初始化**：
  - `createKbEngine({ locationUri, searchProvider?, plugins? }) → KbEngine`
  - `engine.plugin(name)`：按名称获取已挂载插件对外暴露的专属接口（不污染引擎根方法）。
- **4 个固定只读接口**（均严格只读已提交基线并附带基线版本标识）：
  1. `listCards() → { version, cards: CardSummary[] }`：返回全库知识卡轻量摘要列表；
  2. `getCard(id) → CardDetail`：聚合 `kb-core` 卡片实体、`neighbors` 隐含邻域、`links` 双向引文、单卡校验提示，以及各插件注入的只读扩展切面 `facets`；
  3. `search({ query, limit }) → SearchResult`：委托当前 `searchProvider` 检索，自动拼装每条命中的隐含邻域、引文摘要与插件切面；
  4. `check() → Issue[]`：汇总 `kb-core.checkGraph` 图公理硬错误（`error`）、内置篇幅规范提示（`warn`）及各插件产出的校验与诊断项。
- **1 个统一原子写接口**：
  5. `commit({ baseVersion?, author, rationale, ops }, { dryRun? }) → CommitResult`：唯一写事务管线。内核内置执行 `create_card`（默认 / `congener` / `adjacent`）、`supersede`、`delete_card`；扩展 `op` 按注册表分发给对应插件，经全量校验与可选拦截器检查后原子写入版本基线。

---

## 关键功能与验收

### 1. 微内核不变量守护与生命周期事务

- **不可变写保护**：内核独占所有符合 `kb-core` 知识卡编号规则的文件，不提供原地修改既有知识卡标题、正文、`cues` 或 `refs` 的途径；提交前强制通过 `kb-core.checkGraph` 检查，存在任何 `error` 级问题即阻断落盘。
- **新陈代谢与受保护删除**：支持在同一 `commit` 事务内通过临时标识组合“新建新卡 + `supersede` 标记旧卡”；`delete_card` 仅在目标卡零被引、无前缀子后缀卡（如 `32a`、`32A`）且通过全部插件删除守卫时才允许执行，删除后编号仍永不复用。
- **内置可调写作提示与 `AGENTS.md` 同步**：默认按 `kb.config.json` 产出非阻断篇幅提示（标题字数（中文按字、英文按空格分词，默认上限 12）、正文字数区间、单张 `<svg>` 豁免、旧卡引用提醒）；初始化与配置/插件变更时自动同源渲染根目录 `AGENTS.md`（合并内核规范与各插件声明的规范段落）。

#### 验收
- 不挂载任何外部插件时，`kb-engine` 开箱即可完成初始化、知识卡新建、取代、孤立删除、多域检索（内置默认词频检索器）与规则检视；`dryRun` 试运行返回拟分配编号与问题清单且零落盘副作用。

### 2. 受控插件扩展协议（`SearchProvider` 与 `KbPlugin`）

- **可替换检索策略（`SearchProvider`）**：定义纯检索契约（接收知识卡集合与插件附加检索文本，返回排序命中编号与片段），替换 `searchProvider` 时 `engine.search` 对外签名与返回脉络结构保持不变。
- **命名空间隔离的插件协议（`KbPlugin`）**：
  1. **受管文件隔离**：插件声明其认领的非知识卡文件匹配规则；若插件试图匹配或产出知识卡文件、配置文件或 `AGENTS.md` 的写补丁，引擎直接拒绝执行。
  2. **派生索引与读切面（`index` / `cardFacet` / `searchText`）**：随基线版本缓存派生只读内存状态，向 `getCard` 注入 `facets[pluginName]`，向检索器补充卡片关联文本。
  3. **扩展操作与删除守卫（`ops` / `deleteGuard`）**：注册自定义 `op` 处理器（可与内核 `create_card` 在同一 `commit` 中通过临时标识互引），并通过 `deleteGuard` 阻止删除正被插件引用的知识卡。
  4. **诊断、提交拦截与专属 API（`validate` / `beforeCommit` / `guideSection` / `api`）**：注入附加校验或健康诊断项；支持在 `beforeCommit` 中将特定事务分流接管（如转入外部审阅队列而不直接写入基线）；向 `AGENTS.md` 注入说明段落并通过 `engine.plugin(name)` 暴露专属方法。

#### 验收
- 挂载自定义测试插件后，可在单个 `commit` 事务内原子组合 `create_card` 与插件自定义 `op`，`getCard` 准确携带插件 `facets`、`deleteGuard` 能有效拦截被插件关联的知识卡删除、`AGENTS.md` 自动包含插件说明段落；恶意插件尝试篡改已有知识卡文件时被内核硬性拦截。
