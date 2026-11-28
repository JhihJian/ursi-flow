# review-web

按日回看 pi agent 会话记录的独立 Web 应用。选一天，看那天有哪些会话、每个会话问了什么答了什么、用了哪些 skills、平均上下文多长、延迟多少、花了多少 token。

Rust 实现，严格性能优先。会话文件是事实，本应用只读不写，索引只在进程内存里。

## 目录

- `core/`：`review-core`，纯函数 crate。指纹、首尾读、切行、按行首分派、分支选择、typed 反序列化。不打开文件、不建索引、不知道 HTTP。
- `server/`：`review-web-server`，axum 服务。目录遍历、内存索引、三个只读接口、静态托管。
- `web/`：React 页面。三栏：日期、会话列表、详情。
- `SPEC.md`：功能与验收。`docs/design/review-web/DAY-EXTRACT.md`：设计取舍与实测记录。

## 本地开发

```sh
cargo run -p review-web-server --release          # 监听 0.0.0.0:8097
cd web && npm install && npm run dev              # vite 在 5197，/api 代理到 8097
```

打开 http://localhost:5197。

## 构建与运行

```sh
cd web && npm run build                           # 产出 web/dist
cd .. && cargo build --release
./target/release/review-web-server                # 托管 web/dist 与 /api
```

## 配置

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8097` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `REVIEW_SESSIONS` | `~/.pi/agent/sessions` | pi 会话根目录 |
| `REVIEW_WEB_STATIC_DIR` | `web/dist` | 前端静态目录 |
| `REVIEW_WEB_API` | `http://127.0.0.1:8097` | 仅 vite dev 代理用 |

## 接口

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/days?tz=` | 有会话活动的日期与数量。只读每个文件的首尾，不读正文 |
| `GET /api/sessions?day=YYYY-MM-DD&tz=` | 该日有活动的会话摘要，按最后活动时间降序。命中条件是首条消息早于当日结束且末条消息不早于当日开始 |
| `GET /api/sessions/{id}?day=&tz=` | 单个会话的 prompt、回复、skills 全文。不在该日返回 404 |

`tz` 是 IANA 时区名，默认 `Asia/Shanghai`。

## 检查

```sh
cargo test --release                                              # 单元与基准
REVIEW_CORPUS=~/.pi/agent/sessions cargo test --release --test corpus   # 真实语料对照
cd web && npm run typecheck && npm run build
```
