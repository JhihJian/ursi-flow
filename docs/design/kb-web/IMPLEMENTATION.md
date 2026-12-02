---
parent: ../../../apps/kb-web/SPEC.md
references:
  - ../../../apps/kb-web/SPEC.md
  - ../../../apps/kb-web/core/SPEC.md
  - ../../../apps/kb-web/engine/SPEC.md
  - ../../../apps/kb-web/cli/SPEC.md
  - ../../../apps/kb-web/server/SPEC.md
  - ../../../apps/kb-web/web/SPEC.md
  - CARD-BOX.md
  - ../../../apps/kb-web/server/HTTP.md
---

# kb-web 高性能实现方案（Rust 内核/引擎/CLI/服务 + Web 工作台）

本文对应 [`kb-web` 总规格](../../../apps/kb-web/SPEC.md) 及五个子模块（[`kb-core`](../../../apps/kb-web/core/SPEC.md)、[`kb-engine`](../../../apps/kb-web/engine/SPEC.md)、[`kb-cli`](../../../apps/kb-web/cli/SPEC.md)、[`kb-server`](../../../apps/kb-web/server/SPEC.md)、[`kb-web`](../../../apps/kb-web/web/SPEC.md)）。项目为性能优先设计：除浏览器前端 `kb-web`（TypeScript + React）外，其余四个模块均使用 **Rust**（`apps/kb-web/Cargo.toml` Cargo Workspace：`core`、`engine`、`cli`、`server` 四个 crate）原生实现。

---

## 一、Cargo Workspace 物理布局

`apps/kb-web/Cargo.toml` 包含四个成员 crate：
- `core`（库 crate `kb-core`）：零 IO、零配置阈值、严格 $O(1)$ 的卡片编解码、两段式 ID 代数与有向图公理内核；
- `engine`（库 crate `kb-engine`）：微内核 SDK（5 个固定根接口 + `SearchProvider` trait + `KbPlugin` trait + Git 版本基线与跨进程文件锁）；
- `cli`（二进制 crate `kb-cli`，产出二进制 `kb`）：基于 `kb-engine` 的纯文本命令行薄适配层；
- `server`（二进制 crate `kb-web-server`）：基于 `axum` + `tokio` + `kb-engine` 的 HTTP JSON 薄适配层与静态资源托管服务，接口契约见 [server/HTTP.md](../../../apps/kb-web/server/HTTP.md)。

---

## 二、`kb-core`（Rust）：零参数纯代数与严格 $O(1)$ 实现

### 1. 卡片实体与无损编解码
```rust
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub id: String,
    pub title: String,
    pub body: String,
    pub cues: Vec<String>,
    pub refs: Vec<String>,
    pub created: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
}
```
- `parse_card(markdown: &str) -> Result<Card, CoreError>` / `format_card(card: &Card) -> String`：手写零拷贝/低分配 YAML Frontmatter 子集解析器，兼容裸写或带引号的编号（`32` / `"32"`），必填 `id`、`title`、`created`，`id` 必须通过 `parse_id` 校验；派生文件名函数 `card_file_name(id, title)` 输出 Unicode NFC 归一化的 `{id}-{title}.md`。

### 2. 两段式 ID 代数（`parse_id` / `allocate_id`）
- **语法**：`^[1-9]\d*[A-Z]*[a-z]?$`（手写单遍字节扫描，无需正则引擎开销）：拆解为 `ParsedId { root: u64, stem: String, adj: String, cong: Option<char> }`。
- **`allocate_id(used_ids: &HashSet<String>, relation: Option<&ImplicitRelation>) -> Result<String, CoreError>`**：
  - 默认新建：取 `used_ids` 中最大 `root + 1`（空集为 `"1"`）；
  - `Congener { target }`：校验 `parse_id(target)` 合法，令 `s = stem(target)`，在 `'a'..='z'` 中取大于 `used_ids` 内同主干最大小写后缀的首个字母 `c` 返回 `format!("{s}{c}")`（`'z'` 已占则报 `E_CONGENER_EXHAUSTED`）；
  - `Adjacent { target }`：令 `s = stem(target)`；若 `adj.is_empty()` 且 `next_num = root + 1` 未作为 `used_ids` 中任何编号的 `root` 出现，则返回 `next_num.to_string()`；否则在 `'A'..='Z'` 中取大于 `used_ids` 内同主干最大大写后缀的首个字母 `C` 返回 `format!("{s}{C}")`（`'Z'` 已占则报 `E_ADJACENT_EXHAUSTED`）。

### 3. 严格 $O(1)$ 的相邻检索与增量图公理检查
- **抽象集合查找 Trait `IdLookup`**：为 `HashSet<String>`、`HashMap<String, V>` 及测试专用的计数包装器 `CountingSet` 实现 `contains_id(&self, id: &str) -> bool`，以便在单元测试中数学级断言常数查找次数上界。
- **`neighbors<S: IdLookup>(existing_ids: &S, id: &str) -> Result<Neighbors, CoreError>`（严格 $O(1)$）**：
  - 仅构造固定常数个候选编号（最多 $27 + 80 = 107$ 次哈希查找），严禁遍历 `existing_ids`：
  - `congeners`：主干 `s` 及 `s + 'a'..='z'` 中存在且不等于 `id` 的编号；
  - `adjacents`：（1）`root - 1`（当 `root > 1`）与 `root + 1`；（2）后继 `s + 'A'..='Z'` 与 `s + 'a'..='z'`，以及 `adj.len() >= 1` 时的前驱主干 `&s[..s.len()-1]`；（3）`adj.len() >= 1` 时将 `s` 末字节替换为 `'A'..='Z'`（剔除 `id` 自身与已归入 `congeners` 的项，保持顺序稳定去重）。
- **`CardGraph` 内存索引与严格 $O(1)$ 的 `links` / `check_graph`**：
  - 维护 `cards: HashMap<String, Card>`、`cited_by: HashMap<String, BTreeSet<String>>`、`supersedes: HashMap<String, BTreeSet<String>>` 以及取代链终态代表元 `terminal_of: HashMap<String, String>`（指向取代链终点有效卡）。
  - `links(&self, id: &str)` 直接查哈希表返回 `{ refs, mentions, cited_by, superseded_by, supersedes }`，严格 $O(1)$（正文内联 `[[target]]` 在 `parse_card` 或入图时剥离代码块单遍提取）。
  - `check_graph(&self, mutation: &GraphMutation) -> Vec<GraphError>` 增量检查禁止全表扫描：（1）`Insert(card)` 只查 `cards.contains_key(&card.id)` 及该卡自身常数个 `refs`/`mentions` 是否存在且不自引；（2）`Supersede { id, by }` 查旧卡存在且 `superseded_by.is_none()`、`by` 存在、`id != by`，并通过 `find_terminal(by) != id` 在常数步内拦截任意长度的取代环路（冷启动加载时提供一次性 `CardGraph::from_cards` 构建与全图校验）。

---

## 三、`kb-engine`（Rust）：微内核 5 接口、插件协议与并发防御

### 1. 微内核接口与 `SearchProvider` / `KbPlugin` Trait
- **`KbEngine` 固定 5 根接口 + 插件访问**：
  1. `list_cards(&self) -> Result<CardListSnapshot>`
  2. `get_card(&self, id: &str) -> Result<CardDetail>`
  3. `search(&self, query: &str, limit: usize) -> Result<SearchResult>`
  4. `check(&self) -> Result<CheckResult>`
  5. `commit(&self, tx: CommitInput, dry_run: bool) -> Result<CommitResult>`
  6. `plugin<T: 'static>(&self, name: &str) -> Option<&T>`（基于 `Any` 安全向下转型暴露插件专属 API）
- **`SearchProvider` Trait**：接收只读卡片图与插件补充文本映射，返回排序命中。默认内置 Rust 内存倒排 BM25 索引（按 `head_sha` 缓存，毫秒级检索：`title`/`cues` 权重 3.0，插件附加文本权重 2.0，剥离 `<svg>…</svg>` 标签保留图内文字后的正文权重 1.0；已设 `superseded_by` 的卡片总分 × `0.5`；中文按单字 + 相邻二字 bigram 切词，ASCII 按字母数字词转小写切分）。
- **`KbPlugin` Trait（命名空间硬隔离）**：
  - `owns_file(&self, file_name: &str) -> bool`：内核独占所有首段可被 `parse_id` 识别的知识卡文件及 `kb.config.json`、`AGENTS.md`、`README.md`、隐藏文件；插件注册时做冲突检查，插件 `apply_op` 尝试写入非自身 `owns_file` 文件时直接返回阻断错误；
  - 钩子齐全：`index`（按基线缓存插件派生状态）、`card_facet`（注入 `CardDetail.facets[name]`）、`search_text`、`delete_guard`（返回外部引用方阻止 `delete_card`）、`supported_ops` / `apply_op`（支持与 `create_card($temp)` 在同一 `commit` 内组合）、`validate`、`before_commit`（支持拦截接管高风险事务）、`guide_section`（自动拼入根目录 `AGENTS.md`）、`as_any`（供 `engine.plugin::<T>` 访问）。

### 2. 并发锁、自动变基、幂等与输入防御
- **位置契约校验**：仅接受 `file:///abs/path`，拒绝 `ssh://`、相对路径与非法 URI。
- **跨进程锁与单提交原子性**：在仓库 `.git/kb.lock` 使用独占创建并写入 PID（争抢时检测 `/proc/<pid>` 或 `kill -0` 清理死进程遗留锁，10 秒超时返回错误）配合进程内 `Mutex` 串行化所有写入；Git 提交附 `Kb-Author`、`Kb-ChangeSet` trailer。
- **乐观并发与自动变基重算号**：当 `base_sha` 与当前 HEAD 不同时，计算 `base_sha..HEAD` 变更文件集与本次事务触及文件集的交集；若不相交，自动基于当前 HEAD 重放事务并按最新历史占用集重算动态编号（例如期间 `33` 已被抢占，则 `adjacent(32)` 自动无缝分配 `32A`）及整体重检；若相交则返回 `E_STALE_BASE`。
- **幂等、容错与安全**：携带相同 `idempotency_key` 重复提交直接返回首次持久化回执（存于 `$URSI_HOME/kb-web/idempotency/`）；空库未提交时只读接口返回 `head_sha: None` 与空集合；坏基线单卡损坏时降级返回其余有效卡并在 `issues` 中报告坏文件；全库文件名 `to_lowercase()` 防撞，严格拦截 `/`、`\`、空字节、`..` 路径穿越与符号链接逃逸。

---

## 四、薄适配层（`kb-cli` / `kb-server`）与 `kb-web` 前端

- **`kb-cli`（二进制 `kb`）**：
  - 默认读取 `KB_REPO_URI` 环境变量或 `$URSI_HOME/kb-web/config.json` 中的 `locationUri`（缺省 `file://$URSI_HOME/kb`），支持 `--repo <file-uri|abs-path>` 覆盖；若仓库未初始化，首次 `kb submit` 前或通过 `kb init` 可初始化，只读命令在空目录按空库返回。
  - 子命令：`kb search <query> [--limit <n>]`、`kb show <id>`、`kb check`、`kb submit --author <a > --rationale <r> [--base-sha <s>] [--idempotency-key <k>] [--dry-run] (--ops-json <file> | -)`；纯文本无颜色无表格输出；退出码：`0` 成功，`1` 校验 `error` 阻断，`2` 参数或目标不存在错误，`3` 内部或锁超时错误。
- **`kb-server`（二进制 `kb-web-server`）**：监听 `KB_WEB_HOST:KB_WEB_PORT`（默认 `127.0.0.1:8098`），持久化当前绑定的 `locationUri` 于 `$URSI_HOME/kb-web/config.json`，完整路由见 [server/HTTP.md](../../../apps/kb-web/server/HTTP.md)。
- **`kb-web`（TypeScript + React）**：独立 Vite 应用及 `@ursi/workspace-shell` 模块，实现邻域聚簇侧栏、目录绑定与初始化、全文检索、Markdown + 内嵌 `<svg>` 安全渲染、`congener`/`adjacent`/`refs`/`citedBy`/`supersededBy` 多维跳转及可选宿主 Agent 委派按钮；`commands` 仅导出 `search` 与 `getCard`。

---

## 五、测试用例映射

| 模块 | 覆盖目标 | 测试用例 |
| --- | --- | --- |
| `kb-core` | 编解码、两段式代数与严格 $O(1)$ 门禁 | 往返无损编解码；`33` 空闲时 `adjacent(32)` 得 `33`、已占得 `32A`、`adjacent(32F)` 得 `32FA`、`congener(32/32a)` 得 `32a, 32b`；`neighbors("32F")` 精确命中 `31, 32, 33, 32A, 32FA` 与 `32Fa`；断链、自引、多跳取代环均被 `check_graph` 检出；**性能门禁**：用 `CountingSet` 在 $N=100$ 与 $N=100{,}000$ 规模下断言单次 `neighbors` 与增量 `check_graph` 查找次数恒 $\le 110$ 且相等 |
| `kb-engine`（内核） | 5 根接口、BM25、不可变保护与并发变基 | 开箱走通 `list_cards`/`get_card`/`search`/`check`/`commit`；SVG 剥离字数统计与 `warn`；同事务新建+`supersede`、孤立删卡（`32a`/`32A` 在时禁删 `32`）；多线程/多进程并发提交零冲突，变基期间 `33` 被占自动改赋 `32A`；`idempotency_key` 重放幂等 |
| `kb-engine`（插件协议） | 命名空间硬隔离、复合事务与钩子 | 挂载测试插件：单次 `commit` 原子组合 `[create_card($a), plugin_op($a)]`；`get_card` 带回 `facets`、`delete_guard` 拦删、`before_commit` 拦截接管、`AGENTS.md` 合入 `guide_section`；插件尝试写知识卡或 `kb.config.json` 被内核拒绝；自定义 `SearchProvider` 替换生效 |
| `kb-cli` / `server` / `web` | 双通道等价、全景阅读与边界防御 | CLI 与 HTTP 响应及错误码一致；Web 组件测试验证聚簇列表、`congener`/`adjacent`/`refs`/`citedBy` 跳转与 `commands.search`/`getCard` 只读契约；空库、坏基线降级、NFC、大小写文件名防撞与路径穿越拦截全部通过 |
