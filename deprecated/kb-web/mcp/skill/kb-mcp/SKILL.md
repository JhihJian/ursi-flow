---
name: kb-mcp
description: 用 kb-mcp 工具向卡片盒知识库检索、读取与添加知识卡。当通过 MCP 接入 kb-web（本地 stdio 或局域网 HTTP /api/kb-web/mcp）并需要查已有结论、沉淀知识卡或维护卡片关系时使用。
---

# kb-mcp 卡片盒工具

知识库是扁平的 Markdown 卡片盒，卡片入库即不可变。全部操作经 MCP 工具完成，不直接读写知识库目录；默认作用于当前绑定的知识库，必要时可在工具参数传 `repo`（`file:///abs/path` 或本机绝对路径）覆盖目标库。

## 工具清单

- `kb_list_cards`：列出全库卡片摘要、当前 `headSha` 与问题计数。
- `kb_search`：按关键词 `query`（可选 `limit`，1–50）检索命中卡片及其 `congeners`、`adjacents`、`refs`、`citedBy` 脉络。
- `kb_get_card`：按 `id`（编号或别名）读取单张卡片完整正文、邻域与双向引文。
- `kb_check`：执行全库规则与图一致性检查。
- `kb_submit`：原子提交变更（支持 `dryRun: true` 试运行预览编号与问题）。
- `kb_init`：初始化尚未建立版本仓的目录（幂等）。

## 流程

1. 若当前库尚未初始化，先调 `kb_init`；若本地可直接读取知识库目录，先读根目录 `AGENTS.md`（写卡规范的唯一事实源）。
2. 调 `kb_search`（如 `query` + `limit: 5`）找相近卡片；需要细看邻域或引文链时调 `kb_get_card`。
3. 判断本次写入属于哪一种：
   - 已有卡论述错误或过期：立新卡并 `supersede` 旧卡。
   - 是某卡的同主题特例：`relation` 设为 `{"kind": "congener", "target": "<id>"}`。
   - 是某卡的紧邻延伸：`relation` 设为 `{"kind": "adjacent", "target": "<id>"}`。
   - 其余：不传 `relation`，由系统分配新根编号。
4. 先调 `kb_submit` 且设 `dryRun: true`，检查返回的 `assignedIds` 与 `issues`。`error` 级别问题必须修正，`warn` 按提示判断。
5. 设 `dryRun: false` 正式调用 `kb_submit` 提交，记下 `assignedIds` 中的永久编号，并调 `kb_get_card` 确认入库结果。

## kb_submit 参数样例

```json
{
  "author": "agent:<名字>",
  "rationale": "<一句话说明为什么>",
  "baseSha": "<可选：取自最近一次 search/get_card/list_cards 的 headSha>",
  "dryRun": true,
  "ops": [
    {
      "op": "create_card",
      "tempId": "$c",
      "card": {
        "title": "一句话标题",
        "cues": ["检索钩子"],
        "refs": ["12", "15a"],
        "body": "自包含的原子论述"
      }
    },
    {
      "op": "create_card",
      "tempId": "$s",
      "relation": { "kind": "congener", "target": "12" },
      "card": {
        "title": "特例",
        "refs": [],
        "body": "正文可用 [[12]] 或 [[$c]] 内联引用"
      }
    },
    {
      "op": "supersede",
      "id": "15a",
      "by": "$c"
    }
  ]
}
```

- `tempId` 以 `$` 开头，同一事务内的 `refs`、`relation.target`、正文 `[[$c]]`、`supersede.by` 都会在提交时自动替换为真实编号。
- `relation.kind` 仅支持 `congener` 与 `adjacent` 两种，编号由系统自动分配，不要手动编造。
- `refs` 只填写卡时真实读过的编号；被引用或带子后缀的卡不能删除，只能 `supersede`。
- 若返回 `isError: true`，读取返回文本中的 `error.code`、`error.message` 与 `issues` 修正后重试。
