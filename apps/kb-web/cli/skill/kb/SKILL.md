---
name: kb
description: 用 kb 命令行向卡片盒知识库检索、读取与添加知识卡。当用户要求记入知识库、沉淀为知识卡、查卡片盒里已有的卡，或任务中需要先查已有结论再动手时使用。
---

# kb 卡片盒

知识库是扁平的 Markdown 卡片盒，卡片入库即不可变。全部操作经 `kb` 命令行完成（自动识别本地 `--repo` / `KB_REPO_URI` 或远程 `KB_API_URL`），不直接读写知识库目录。可通过 `kb --health` 确认当前模式与连通性，所有查询与提交命令均支持 `--json`。

## 流程

1. 先读知识库根目录的 `AGENTS.md`，它是写卡规范的唯一事实源：编号规则、篇幅建议、已挂载插件的额外操作。
2. `kb search <关键词> --limit 5` 找相近的卡。命中里的 `congeners`、`adjacents`、`refs`、`citedBy` 就是邻域，需要细看再用 `kb show <编号>`。
3. 判断这次写入属于哪一种：
   - 已有卡论述错误或过期：立新卡并 `supersede` 旧卡。
   - 是某卡的同主题特例：`congener` 挂到那张卡。
   - 是某卡的紧邻延伸：`adjacent` 挂到那张卡。
   - 其余：默认新建，不指定关系。
4. 写 ops JSON，先 `--dry-run`，看 `assignedIds` 与问题清单。`[ERROR]` 必须修，`[WARN]` 按提示判断。
5. 去掉 `--dry-run` 正式提交，记下 `assignedIds` 里的永久编号。

## ops JSON

```json
{"ops": [
  {"op": "create_card", "tempId": "$c",
   "card": {"title": "一句话标题", "cues": ["检索钩子"], "refs": ["12", "15a"], "body": "自包含的原子论述"}},
  {"op": "create_card", "tempId": "$s", "relation": {"kind": "congener", "target": "12"},
   "card": {"title": "特例", "refs": [], "body": "正文可用 [[12]] 内联引用"}},
  {"op": "supersede", "id": "15a", "by": "$c"}
]}
```

- 顶层可带 `"baseSha"`，取最近一次 `search` 或 `show` 输出的 `headSha`，用于并发变基。
- `tempId` 以 `$` 开头，同一事务内可互相引用：`refs`、`relation.target`、正文 `[[$c]]`、`supersede.by` 都会在提交时换成真实编号。
- `relation.kind` 只有 `congener` 与 `adjacent` 两种，编号由系统分配，不自己编。
- `refs` 只填写卡时真实读过的编号。

## 提交

```bash
kb submit --author "agent:<名字>" --rationale "<一句话说明为什么>" --dry-run - < ops.json
kb submit --author "agent:<名字>" --rationale "<一句话说明为什么>" - < ops.json
```

- 退出码：`0` 成功，`1` 校验阻断（看 stderr 的问题清单），`2` 参数或目标不存在，`3` 内部错误或锁冲突。
- 被引用或带子后缀的卡不能删，只能 `supersede`。
- 提交后用 `kb show <新编号>` 确认一次。
