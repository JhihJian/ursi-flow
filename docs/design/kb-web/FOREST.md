---
parent: ../../../apps/kb-web/forest/SPEC.md
references:
  - ../../../apps/kb-web/forest/SPEC.md
  - CARD-BOX.md
---

# kb-forest 结构森林与 JSON Mode 智能编排设计

本文收纳 [`kb-forest`](../../../apps/kb-web/forest/SPEC.md) 模块的具体操作协议、`forestDiff` 计算及 `llm(system, user)` JSON Mode 防幻觉实现细节。

## 一、作为 `KbPlugin` 挂载的架构映射

`kb-forest` 直接实现 `kb-engine` 的 `KbPlugin` 契约，无需修改引擎任何接口：
- `ownsFile`：认领 `^S[1-9]\d*-.*\.md$`；
- `ops`：注册下述四类结构操作，支持在单个 `engine.commit` 事务内与 `create_card($a)` 组合；
- `beforeCommit`：若事务仅含 `place` / `unplace` 则放行直通落盘；若含 `put_structure` 或 `delete_structure` 则拦截存入 `$URSI_HOME/kb-web/changesets/` 待审队列（对比前后索引产出 `forestDiff`），人工通过后再放行落盘（冲突置 `stale`，驳回保留 30 天顺带清理）。

```ts
type ForestOp =
  | {
      op: 'put_structure'
      id?: string                    // 传既有 S<n> 为更新；省略则配合 tempId 新建（赋号 max(S)+1）
      tempId?: string
      title: string
      cues?: string[]
      commonThought: string
      ports: Array<{ portId?: string; name: string }>
    }
  | { op: 'place';   id: string; port: string; reason: string }
  | { op: 'unplace'; id: string; port: string }
  | { op: 'delete_structure'; id: string }
```

- 成簇立卡、过载分裂、过瘦合并、向上换根与维度旋转均由上述原语组合表达；`diffForest(prev, next)` 直接对比前后快照树产出 `{ createdStructures, updatedStructures, deletedStructures, portChanges, movedCards }`。
- `place` / `unplace` 经无环校验后直接落盘；含 `put_structure` 或 `delete_structure` 的变更集存入 `$URSI_HOME/kb-web/changesets/` 待审队列，人工审阅通过后落盘（基线冲突置 `stale`，驳回保留 30 天顺带清理）。

## 二、抽象 `llm(system, user)` 与 JSON Mode 校验防线

参照 [DeepSeek JSON Output 指南](https://api-docs.deepseek.com/zh-cn/guides/json_mode.md)：

1. **宿主适配器**：调用兼容大模型接口时开启 `response_format: { type: 'json_object' }` 并配置足够 `max_tokens` 防止输出截断。
2. **提示词约束**：`kb-forest` 生成的 `system` 提示词必须显式包含 `json` 字样与完整的目标 JSON 结构示例（选港输出 `{ "placements": [{ "port": "S3#a", "reason": "..." }] }`；成簇/分裂/合并/旋转输出 `{ "rationale": "...", "ops": [...] }`）。
3. **确定性防幻觉校验**：`JSON.parse` 解析与 Schema 校验通过后，必须经图不变量二次校验（验证所有引用的知识卡与端口编号真实存在、无丢卡、无断链、无成环、知识卡文件零改动），不通过则直接报错拦截。
