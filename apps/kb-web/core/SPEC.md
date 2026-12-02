---
parent: ../SPEC.md
references:
  - ../../../docs/design/kb-web/CARD-BOX.md
  - ../../../docs/design/kb-web/IMPLEMENTATION.md
---

# kb-core 核心卡片实体与隐含邻域内核

## 功能意图

`kb-core` 是知识库长期稳定不变的纯函数数学内核，**零外部依赖、零可调阈值配置、不含结构卡、不涉及全文字面搜索或文件仓储**。它只定义确定性的三件事：**不可变原子知识卡实体与编解码**、**两段式隐含关系 ID 代数**，以及**基于 ID 规则的相邻检索与有向图公理检查**。

## 对外抽象接口

- **实体与编解码**：
  - `parseCard(markdown) → Card`：将卡片 Markdown 原文解析为 `Card` 实体（元信息缺失或 ID 非法时报错）；
  - `formatCard(card) → string`：将 `Card` 实体无损序列化为标准 Markdown 文本（文件名固定派生为 `{id}-{title}.md`）。
- **两段式 ID 策略**：
  - `parseId(id) → { root, stem, adj, cong } | null`：校验并拆解 `D[A-Z]*[a-z]?` 编号结构；
  - `allocateId(usedIds, relation?) → CardId`：基于已占用编号集合，按默认、`congener` 或 `adjacent` 规则分配永不复用的新编号。
- **确定性相邻与图关系查询（运行期严格 $O(1)$）**：
  - `neighbors(existingIds, id) → { congeners: CardId[], adjacents: CardId[] }`：仅凭现存编号集合与目标编号，按“一位差距”规则以 $O(1)$ 复杂度还原同类实例簇与相邻编号；
  - `links(graph, id) → { refs, mentions, citedBy, supersededBy?, supersedes }`：基于内存图索引 $O(1)$ 读取单卡的正反向引用与取代双向关系；
  - `checkGraph(graph, mutation) → GraphError[]`：对单次卡片新增或取代变更以 $O(1)$ 复杂度检查有向图硬公理（编号唯一、引用目标存在且不自引、取代链无环；另支持冷启动全量校验）。

---

## 关键功能与验收

### 1. 原子知识卡实体与无损编解码

- `Card` 实体仅包含最小正交字段：`{ id, title, body, cues, refs, created, supersededBy? }`。
- 用单一可选字段 **`supersededBy`** 表达新陈代谢状态：缺省代表现行有效，存在即指向取代它的新卡编号（不冗余维护额外的状态枚举字段）。
- 所有关系字段（`refs`、`supersededBy` 及正文内联 `[[id]]`）一律只绑定卡片编号 `id`。

#### 验收
- 任意合法 `Card` 经 `formatCard` 再 `parseCard` 后与原实体深度相等；元信息缺失必填项（`id`、`title`、`created`）或 `id` 不符合知识卡语法时 `parseCard` 直接返回确定性解析错误。

### 2. 两段式隐含关系 ID 代数（`D[A-Z]*[a-z]?`）

知识卡编号由**概念主干 `stem = D[A-Z]*`** 与**可选实例后缀 `cong = [a-z]?`** 组成（区分大小写），一经分配永不复用：

1. **默认新建（无 `relation`）**：取 `usedIds` 中最大根正整数 `max(D) + 1`（空集返回 `"1"`）。
2. **`congener`（同类实例或特例 · 追加小写 `a–z`）**：取目标编号的概念主干 `stem`（去掉末尾可能有的小写字母），在 `stem` 后追加自 `a` 递增的首个未占用小写字母（如对 `32` 或 `32a` 建 `congener` 依次得 `32a`、`32b`；对 `32F` 得 `32Fa`）。
3. **`adjacent`（相邻延伸知识 · 优先 `D+1`，否则追加大写 `A–Z`）**：取目标编号的概念主干 `stem`——若 `stem` 为纯数值 `D` 且 `D+1` 的根整数尚未被占用，则直接分配 `D+1`（如 `32` → `33`）；否则在 `stem` 后追加自 `A` 递增的首个未占用大写字母（如 `33` 已占用时依次得 `32A`–`32Z`；对 `32F` 得 `32FA`–`32FZ`）。

#### 验收
- `parseId` 对结构卡等非知识卡编号、多层小写字母或大小写倒置字符串一律返回 `null`；`allocateId` 分配结果严格单调且绝不落入 `usedIds`。

### 3. “一位差距”相邻检索与图公理检查

- **基于 ID 规则的相邻检索（`neighbors`）**：无需读取卡片正文，仅凭 `existingIds` 即可还原两类隐含关联编号（不含自身）：
  - **同类实例簇（`congeners`）**：同一概念主干 `stem` 下的主干号及全部已存在的 `stem[a-z]`；
  - **一位差距相邻集（`adjacents`）**：对概念主干 `stem` 检查三项——（1）根数值 `D - 1` 与 `D + 1`（如 `32`、`32A`、`32F` 均关联 `31` 和 `33`）；（2）去掉末尾一位大写字母的前驱主干（如 `32F` → `32`、`32FA` → `32F`），及追加一位字母的后继 `stem[A-Z]` 与 `stem[a-z]`；（3）末尾大写字母替换为 `[A-Z]` 的全部同级编号（如 `32F` 关联 `32[A-Z]`）。
- **纯有向图公理检查（`checkGraph`）**：仅校验三条不随业务策略变化的图不变量——（1）卡片 `id` 互不重复；（2）每张卡的 `refs`、正文 `[[id]]` 与 `supersededBy` 目标均在 `cards` 中存在且不等于自身；（3）沿 `supersededBy` 追踪不存在环路。

#### 验收
- 调用 `neighbors` 对含多层分支的编号集查询 `"32"` 与 `"32F"`，结果与上述三条一位差距规则精确一致；存在断链、自引用或 `A → B → A` 取代环时 `checkGraph` 准确返回对应错误定位。
- **复杂度硬指标**：“一位差距”相邻检索（`neighbors`）与单次变更的图公理检查（`checkGraph`）相对于全库卡片总数 $N$ **必须为 $O(1)$ 时间复杂度**（仅执行常数上界次哈希查表，严禁全表遍历扫描；十万卡规模与百卡规模下的单次执行访问次数与耗时处于同一常数数量级）。
