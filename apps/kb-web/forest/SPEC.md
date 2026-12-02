---
depends-on:
  - ../engine/SPEC.md
references:
  - ../../../docs/design/kb-web/CARD-BOX.md
  - ../../../docs/design/kb-web/FOREST.md
---

# kb-forest 类红黑树结构卡与智能自平衡模块

## 功能意图

当知识卡规模增长后，纯靠字面搜索与局部邻域会出现宏观寻路盲区。`kb-forest` 借鉴**红黑树等自平衡搜索树**思想，构建在 [`kb-engine`](../engine/SPEC.md) SDK 之上，在不可变知识卡底座外叠加一层动态可变的路由节点——**结构卡**，并引入抽象的 **`llm(system, user)`** 结构化生成接口驱动语义选港与树失衡重构，配合二元风险审阅队列让人类把关宏观认知演化。

## 对外抽象接口与依赖边界

- **实现 `kb-engine` 的 `KbPlugin` 契约挂载**：
  - **文件隔离**：认领 `S<n>-{title}.md` 文件命名空间，底层知识卡文件由引擎内核保护零改动；
  - **索引与切面**：通过 `index` 派生结构森林索引，通过 `cardFacet` 与 `searchText` 向单卡详情与全文检索注入所在结构路径及端口入港原因；
  - **操作、守卫与把关拦截**：通过 `ops` 注册 `put_structure`、`place`、`unplace` 与 `delete_structure`（支持与 `create_card` 在同一 `engine.commit` 事务内组合），通过 `deleteGuard` 阻止删除仍被端口挂载的知识卡，通过 `beforeCommit` 将高风险结构重组拦截分流至审阅队列，通过 `validate` 向 `engine.check()` 注入失衡诊断项，通过 `guideSection` 将结构卡规范写入 `AGENTS.md`。
- **外部注入的抽象智能端口**：
  - `llm?: (system: string, user: string) => Promise<string>`：输入包含显式 JSON 结构约束的 `system` 提示词与局部卡片/子树上下文 `user`，返回 JSON 字符串。
- **通过 `engine.plugin('forest')` 暴露的专属接口**：
  - `forest()`（结构森林骨架与未落位池）、`proposeRebalance()`（基于 `llm` 生成结构化选港或重平衡提案）、`listChangeSets()` / `reviewChangeSet()`（人工审阅通过后委托 `engine.commit` 落盘，或附意见驳回）。

---

## 关键功能与验收

### 1. 同构结构卡模型与正交结构变换

- **结构卡（`S<n>`，编号永不复用）**：全库仅一种形态——正文提炼所统摄卡片的**共性思考**，下方设若干带稳定 ID 的**语义分叉端口**（`## [a] 差异维度名`，默认 2–4 路，压低树高），挂载项 `- [[id]]：一行入港原因` 可指向子结构卡或知识卡；未挂入任何端口的知识卡实时算作**未落位卡片**。
- **结构原语组合完备重平衡**：通过 `put_structure`（新建或更新结构卡及端口）、`place`（挂入端口）、`unplace`（移出端口）及空结构卡移除的原子组合，完备表达**未落位成簇立卡、过载端口分裂抽枝、过瘦结构合并剪枝、向上换根统摄与切分维度旋转**，对比前后快照自动算出可视化 `forestDiff`。
- **二元风险把关**：日常 `place` / `unplace` 校验无环后直通入库；涉及 `put_structure` 或移除结构卡的变更集进入待审队列，经人工核对 `forestDiff` 通过后写入基线（驳回须附意见）。

#### 验收
- 任意分裂、合并、换根旋转执行后结构森林无环、挂载零丢失，且全库所有知识卡文件完全不变；被结构端口挂载的知识卡受保护不可删除。

### 2. 失衡诊断与基于 `llm(system, user)` 的安全智能编排

- **实时失衡诊断（`diagnose`）**：识别 `unplaced`（超时未落位）、`cluster_candidate`（未落位池形成 `congener`/`adjacent` 邻域簇或互引簇）、`port_overloaded`（端口负载超阈值，默认 7）与 `structure_thin`（分叉偏离 2–4 区间或缺共性思考）。
- **`llm(system, user)` 结构化生成与确定性校验闭环**：
  - 模块不绑定具体模型 SDK；针对语义选港、未落位成簇立卡或失衡子树重构，构造明确声明 JSON 输出模式与字段示例的 `system` 提示词，调用 `llm(system, user)` 获取 JSON 字符串；
  - 对返回的 JSON 执行严格 Schema 解析与图不变量二次校验（验证引用的卡片与端口编号真实存在、无丢卡、无断链、无成环），合法后才输出选港结果或生成待审变更集。

#### 验收
- 模拟 `llm` 返回合法结构化 JSON 时准确产出可通过校验的选港或重平衡提案；当 `llm` 返回非法格式、虚构卡片编号或成环挂载时被确定性拦截报错，绝不污染基线或审阅队列。
