---
parent: ../../SPEC.md
---

# 位置契约

## 功能意图

`@ursi/location` 定义工作目录的身份。用户的工作单元是「哪台机器的哪个目录」，过去这个事实在 fs、pi、ssh、todo 里各存一份、互不相认。现在统一成一个 URI：

```
file:///abs/path           本机（工作台服务所在机器）
ssh://<设备名>/abs/path    远程，设备名是 fs-web 设备表里的名字
```

形态借自 RFC 3986，与 git、GVfs、sshfs 一致。但不经通用 URL 解析器，自己按 `://` 切。原因有两条：OpenSSH 的 Host 别名大小写敏感，`ssh -G nm105` 与 `ssh -G NM105` 解析到不同的机器，身份层必须原样保留设备名。通用解析器把未编码的 `#` 当片段截断、把 `%2F` 留在段内不拆，而目录名里的 `#` 与 `%` 需要的是逐段可逆编解码。路径段用 percent-encoding，空格、中文、`#`、`%` 全部可逆。

这是契约，不是服务：没有进程、没有数据库，各模块照旧独立部署。包里只有纯函数，前后端都能用。

`@ursi/location/listing` 是浏览的输入联想协议，同样是纯函数：一行还没定型的输入怎么切成「要列的目录」与「过滤前缀」、候选怎么过滤、什么时候算唯一命中、目录怎么拼子项，都写在这里。它只定义说法，发请求归调用方。

## 关键功能与验收

### 解析与构造

`parse` 接受 URI 或本机路径简写（`/abs`、`~`、`~/x`），返回 `{ uri, scheme, device, path }`。`build` 是它的逆。`uri` 是唯一事实源，其余字段是解析结果。

#### 验收

- `file:///a/b`、`/a/b`、`file://localhost/a/b` 都解析为本机位置 `/a/b`。
- `ssh://nm105/srv/proj` 解析出设备 `nm105`、路径 `/srv/proj`。设备名大小写原样保留，`ssh://NM105/x` 与 `ssh://nm105/x` 是两个位置。
- 设备名只允许 `[A-Za-z0-9][A-Za-z0-9._-]*`。`user@host`、`host:port` 报 `bad_device`，用户与端口归 fs-web 设备表里的连接命令表达。
- 路径段 percent-decode，`%20`、`%E4%B8%AD%E6%96%87`、`%23`、`%25` 全部还原。编码非法报 `invalid_uri`。
- 规范化只做三件事：以 `/` 开头，折叠连续斜杠，去尾斜杠。不折叠 `..`，不做 Unicode 归一化，越界由各 provider 的 realpath 防护负责。
- `smb://` 等其它 scheme 报 `unsupported_scheme`。相对路径报 `relative_path`。`~` 需要调用方给 `home`。

### 派生

`parentOf`、`childOf`、`basename`、`pathSegmentsOf` 从一个位置推出相邻位置，保留 scheme 与设备。`isWithin` 判断同设备下的包含关系。

#### 验收

- `parentOf` 在根目录返回 `null`，其余返回上级并保留设备。
- `childOf` 拒绝 `..`、`.`、空串、含 `/` 与 NUL 的名称。

### 持久化键

`@ursi/location/keys` 的 `keyOf` 返回规范 URI 的 sha256 前 16 个 hex。算法与 fs-web、pi-web 现有的 realpath 哈希一致，跨进程稳定。它与主出口分开，因为依赖 `node:crypto`，而主出口要保持纯浏览器可用。

#### 验收

- 同一 URI 两次求键一致。设备名大小写不同得到不同的键。
- 键是 16 位小写 hex。
- 主出口 `src/index.ts` 不出现任何 `node:` 模块，有测试守住。

### 浏览联想

`@ursi/location/listing` 定义目录浏览的输入联想协议：`splitInput` 把输入框内容切成「要列的目录」与「过滤前缀」，`filterEntries` 按前缀过滤条目，`pickCandidate` 判断是否唯一命中，`joinDir` 按目录拼子项（结果带尾斜杠，可直接再切分），`isValidDevice` 用主出口的设备名规则做校验。`DirListing` 是列目录结果的形状，`entries` 只带名称与可选备注。

#### 验收

- `splitInput` 的规则只有一条：取最后一个 `/` 之前为 `dir`、之后为 `prefix`。`''`、`'~'` 都给出 `{ dir: '~', prefix: '' }`，`'~/de'` 给出 `{ dir: '~', prefix: 'de' }`。
- `'/data/de'` → `{ dir: '/data', prefix: 'de' }`；`'/data/'` → `{ dir: '/data/', prefix: '' }`；`'/de'` → `{ dir: '/', prefix: 'de' }`；`'/'` → `{ dir: '/', prefix: '' }`。
- `'ssh://nm105'` → `{ dir: 'ssh://nm105/', prefix: '' }`；`'ssh://nm105/srv/ap'` → `{ dir: 'ssh://nm105/srv', prefix: 'ap' }`；`'ssh://'` → `{ dir: 'ssh://', prefix: '' }`，设备联想由调用方按设备清单完成。
- 已带尾斜杠的输入幂等：拿 `dir` 再切一次得到同一个 `dir`。
- `filterEntries` 是前缀匹配，不是子串匹配；大小写不敏感；不重排；空串返回全部。
- `pickCandidate` 零个或多于一个命中返回 `null`，唯一命中返回该条目名。
- `isValidDevice` 与主出口同一规则：`nm105`、`a.b_c-1` 合法；`''`、`-a`、`a b`、`a:b`、`user@host` 非法。

### 共享测试向量

`vectors.json` 是契约的权威样例。TS 实现跑全部字段。tmux-web 的 Rust 侧曾用 `include_str!` 读同一份文件；设备注册表迁到 fs-web 后它不再解析 URI，向量文件现在只有 TS 侧在跑，Rust 侧重新接进来时再恢复。

#### 验收

- `npm run test:location` 全绿。
- 改 `vectors.json` 必须两边同时通过。

## 边界

- URI 是身份，不是存储键。存储用 `keyOf`。
- URI 不做 HTTP 传输层。fs-web 的路径传输继续用 `segments` 数组。
- 不做设备发现。设备清单归 fs-web 的设备表，需要的模块接 fs-web 导出的 `commands.listDevices`。
- listing 是纯函数子出口，发请求的出口另有归属。切分类似于解析：它不知道 fs-web 在哪，也不缓存设备清单与目录内容。
- 不做 realpath、不探活、不发请求。这些归各模块的服务端。
- 不做 Unicode NFC/NFD 归一化，不处理大小写不敏感文件系统的身份重复。文件系统给什么就是什么。

## 归属

- 父级：[ursi-flow](../../SPEC.md)。
- 使用方：`@ursi/directory-picker`、fs-web 服务端与前端、pi-web 服务端（本机路径规范化）、todo-web 前端（项目路径存 URI，服务端不解析）、flow-web 服务端（flow home 只认本机）与前端。`@ursi/location/listing` 供目录联想的前端与列目录的服务端共用。
- 设计背景与取舍见 [位置契约设计](../../docs/design/location/URI-CONTRACT.md)。
