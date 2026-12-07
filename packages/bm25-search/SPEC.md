# `bm25-search` — 中英文多字段加权 BM25 内存检索引擎

零 IO、零数据库依赖的纯函数包，提供面向中英文混排（ASCII 词 + CJK 单/双字 bigram）的多字段加权 BM25 倒排索引与摘要提取，供 `kb-web`、`todo-web` 等模块共用。

## 核心导出

- `tokenize(text: &str) -> Vec<String>`：将文本切分为小写 ASCII 字母数字词与 CJK 单字/相邻双字 bigram。
- `make_snippet(source: &str, query: &str) -> String`：提取围绕查询词的 120 字符上下文摘要。
- `SearchField<'a> { text, weight }` 与 `SearchDoc<'a> { id, fields, snippet_source, boost }`：待索引文档描述。
- `Bm25Index::build(docs)` / `search(query, limit)` / `search_with(query, limit, tie_breaker)`：构建多字段倒排索引并按 BM25（$k_1 = 1.2, b = 0.75$）打分返回 `Vec<SearchHit>`。
