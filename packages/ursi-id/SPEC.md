# `ursi-id` — 两段式 ursi-id 编号代数与 $O(1)$ 邻域内核

零 IO、零数据库依赖的纯函数包，提供 `D[A-Z]{0,2}[a-z]?` 编号体系的编解码、单调分配、自然排序与 $O(1)$ 隐含邻域检索，供 `kb-web`、`todo-web` 等模块共用。

## 核心导出

- **编号结构与编解码**：
  - `ParsedId { root, stem, adj, cong }`
  - `parse_id(id) -> Option<ParsedId>`：校验并拆解 `^[1-9]\d*[A-Z]{0,2}[a-z]?$`。
  - `compare_ids(a, b) -> Ordering`：按根整数、大写延伸、小写实例进行自然排序。
- **单调分配**：
  - `ImplicitRelation::Congener { target }`：在目标主干 `stem` 后追加首个未占用的 `[a-z]`。
  - `ImplicitRelation::Adjacent { target }`：纯数字主干优先分配 `D + 1`，否则在 `stem` 后追加首个未占用的 `[A-Z]`。
  - `allocate_id(used_ids, relation?) -> Result<String, IdError>`：基于已占用集合分配永不复用的新编号。
- **$O(1)$ 邻域计算**：
  - `IdLookup` / `CountingLookup<T>`：抽象 $O(1)$ 成员查询与测试计数包装器。
  - `neighbors(existing_ids, id) -> Result<Neighbors, IdError>`：无需读取实体正文或外键，仅凭现存编号集合以至多常数次哈希查找还原 `congeners` 与 `adjacents`。
