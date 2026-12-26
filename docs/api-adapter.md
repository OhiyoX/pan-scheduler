# 适配器接口（`/v1/*`）——百度 / 夸克

core 与 adapter 之间唯一的协议。core 只通过这里说话：每个调用都带**账号凭据**，能力名必须在
manifest 里声明过，否则 HTTP 层直接拒绝（`CAPABILITY_UNSUPPORTED`）。

- 本文的「请求字段」是**从 `server.py` 的 handler 里逐个抓出来的**；「响应字段」来自 client 的 `return {...}`；
  标注【实测】的是真在账号上跑过的行为，其余是【代码】。

---

## 1. 通用约定

### 1.1 信封

成功：

```json
{"ok": true, ...该端点的字段}
```

失败：

```json
{"ok": false, "code": "ERRNO|UPSTREAM_ERROR|...", "message": "...", "detail": {...}}
```

HTTP 状态：`200` 成功、`4xx` 请求本身有问题（缺字段/路径非法）、`502` 上游（网盘）异常。
`server.py` 把网盘 errno 折进 `code`/`message`，core 再把它们翻成给操作员看的话术。

### 1.2 凭据

每个请求体都必须带 `credential`：**账号 Cookie 原文**（`BDUSS=…; STOKEN=…; …` 或夸克的等价物），
由 core 用 `APP_SECRET` 派生密钥解密后逐次下发。适配器**不持久化**凭据。

### 1.3 能力门（manifest）

`GET /v1/manifest` → `{provider, display_name, version, auth_modes, capabilities[]}`。
路由表把每个路径映射到能力名；未声明 = 不可调用。清单：

| 能力 | 含义 | 百度 | 夸克 |
|---|---|---|---|
| `account.check` | 校验凭据 + 拿身份/配额 | ✅ | ✅ |
| `account.quota` | 只拿配额 | ✅ | ✅ |
| `account.qr` | 二维码登录（start/poll） | ✅ | ❌ |
| `share.probe` | 展开分享为文件条目 | ✅ | ✅ |
| `share.transfer` | 从分享转存到自己的盘 | ✅ | ✅ |
| `share.subscribe` | 原生订阅（百度 add/cancel/list；夸克只读 list/query） | ✅ | ✅ |
| `share.auto_transfer` | 分享级「自动转存」开关 | ✅ | ❌ |
| `own.list` | 列目录（分页） | ✅ | ✅ |
| `own.meta` | 路径 → fs_id / 元数据 | ✅ | ✅ |
| `own.mkdir` / `own.rename` / `own.copy` / `own.remove` | 目录与文件操作 | ✅ | ✅ |
| `own.share` | 创建/列出/取消自己的分享 | ✅ | ✅ |
| `own.upload` / `own.download` | 上传 / 下载（句柄式，含 cancel） | ✅ | ✅ |
| `own.search` | 全盘搜索（候选发现）/ 存在性判断（`own/exists`） | ✅ | ✅ |
| `own.info` | 文件详情（百度含 `dlink`） | ✅ | ✅ |
| `own.recycle` | 回收站 list/restore/delete/clear | ✅ | ✅ |
| `own.revision` | 历史版本 list/revert | ✅ | ✅ |

---

## 2. 百度适配器（`adapter-baidu`）

### 2.1 账号

| 端点 | 请求字段 | 响应 |
|---|---|---|
| `POST /v1/account/check` | `credential` | `name`, `user_id`(uk), `quota_total`, `quota_used`【实测】 |
| `POST /v1/account/quota` | `credential` | `total`, `used` |
| `POST /v1/account/qr/start` | — | `token`, `image`(data URL), `expires_in`【实测：能拿到 token+图】 |
| `POST /v1/account/qr/poll` | `token` | `status`（`waiting`/`scanned`/`confirmed`/`expired`；确认时带 `credential`, `display_name`） |

### 2.2 分享（读别人的）

| 端点 | 请求字段 | 响应 |
|---|---|---|
| `POST /v1/share/probe` | `credential`, `share_url`, `pwd` | `items[]`：`remote_key`(fs_id), `path`, `name`, `size`, `is_dir`, `md5`, `mtime`, `updated_at` |
| `POST /v1/share/transfer` | `credential`, `share_url`, `pwd`, `remote_keys[]`, `target_dir`, `filters`, `rename` | `saved[]`（`path`/`remote_key`/…）, `skipped[]`（已存在） |
| `POST /v1/share/subscribe/list` | `credential`, `start`, `num` | `items[]`（原生订阅记录）, `total` |
| `POST /v1/share/subscribe` | `credential`, `share_urls[]`, `action`(`add`/`cancel`) | `items[]`, `skipped[]` |
| `POST /v1/share/auto-transfer` | `credential`, `share_url`, `enabled` | `auto_transfer` |

`probe` 会递归展开目录（层级/条目数有上限）；`transfer` 按 `fsidlist`(整数 JSON) + `path` 调用 `/share/transfer`，
目录条目只用来建目录、绝不进 transfer（见分享文档 §6）。

### 2.3 自己的盘

| 端点 | 请求字段 | 响应 |
|---|---|---|
| `POST /v1/own/list` | `credential`, `path`, `page`, `page_size`, `dirs_only` | `entries[]`（同 2.2 的 entry 形状）, `total`, `page`, `page_size`, `has_more` |
| `POST /v1/own/meta` | `credential`, `paths[]` | `entries[]`（含 `remote_key`） |
| `POST /v1/own/mkdir` | `credential`, `path` | `ok`（**先查后建**，不重复建） |
| `POST /v1/own/rename` | `credential`, `from`, `to` | `ok`（同目录 = rename，跨目录 = move，**异步**） |
| `POST /v1/own/copy` | `credential`, `from`, `to` | `ok` |
| `POST /v1/own/remove` | `credential`, `paths[]` | `ok`（送回收站；errno 132 → `SECURITY_VERIFICATION`+`verify_url`） |
| `POST /v1/own/search` | `credential`, `keyword`, `dir`, `recursion`, `page`, `num`, `order`, `desc` | `entries[]`, `total`（语义见分享文档 §7：模糊、`page/num` 无效、窗口约 500） |
| `POST /v1/own/exists` | `credential`, `items[]`(`name`,`size`,`md5`), `workers` | `matches`: `{found: {name: path}, unknown: [name…]}` |
| `POST /v1/own/info` | `credential`, `fs_ids[]` | `entries[]`（`_entry` + `dlink`, `thumbs`, `server_ctime`） |
| `POST /v1/own/recycle/list` | `credential`, `page`, `num`, `order`, `desc` | `entries[]`（含 `deleted_at`）, `total` |
| `POST /v1/own/recycle/restore` / `.../delete` | `credential`, `fs_ids[]` | `ok` |
| `POST /v1/own/recycle/clear` | `credential` | `ok` |
| `POST /v1/own/revision/list` | `credential`, `path`, `fs_id`, `page`, `num` | `entries[]`, `total` |
| `POST /v1/own/revision/revert` | `credential`, `fs_id`, `revision`, `path` | `ok`（覆盖式，不可逆） |
| `POST /v1/own/share/create` | `credential`, `paths[]`, `period_days`, `password`, `knowledge`, `auto_transfer`, `view_limit` | `share_url`, `share_id`, `password`, `is_knowledge`, `auto_transfer`（**没给码会自动生成 4 位**） |
| `POST /v1/own/share/list` | `credential` | `shares[]`：`share_url`, `share_id`, `title`, `path`, `password`, `period_days`, `created_at` |
| `POST /v1/own/share/cancel` | `credential`, `share_ids[]` | `ok`（幂等：不存在的 id 也回 ok） |
| `POST /v1/own/upload` | `credential`, `local_path`, `target_path` | `handle`（后续轮询 `GET`? 见 §4） |
| `POST /v1/own/download` | `credential`, `remote_path`, `dest_path` | `handle` |

### 2.4 上传/下载句柄

```text
GET  /v1/own/upload/<handle>            # 进度
POST /v1/own/upload/<handle>/cancel
GET  /v1/own/download/<handle>
POST /v1/own/download/<handle>/cancel
```

句柄只在本进程内有意义；进度字段：`state`, `bytes_done`, `bytes_total`, `speed_bps`, `error`。

---

## 3. 夸克适配器（`adapter-quark`）

manifest 当前声明 18 项能力：没有二维码登录（`account.qr`）与分享级自动转存
（`share.auto_transfer`）；`share.subscribe` 只支持只读（list/query），其它能力与百度对齐，
包括搜索、文件详情、回收站与历史版本。

| 端点 | 请求字段 | 响应/备注 |
|---|---|---|
| `POST /v1/account/check` | `credential` | `name`, `user_id`, `quota_total`, `quota_used` |
| `POST /v1/account/quota` | `credential` | `total`, `used` |
| `POST /v1/share/probe` | `credential`, `share_url`, `pwd` | `items[]` |
| `POST /v1/share/transfer` | `credential`, `share_url`, `pwd`, `remote_keys[]`, `target_dir`, `filters`, `rename` | `saved[]`, `skipped[]` |
| `POST /v1/share/subscribe/list` | `credential` | `items[]`, `total`（只读原生订阅列表） |
| `POST /v1/share/subscribe` | `credential`, `share_urls[]` | `action` 只能省略或 `query`（`items[]`, `skipped[]`）；其它 action 返回 `CAPABILITY_UNSUPPORTED` |
| `POST /v1/own/list` | `credential`, `path`, `page`, `page_size` | `entries[]`, `total`, `page`, `page_size`, `has_more`（无 `dirs_only`） |
| `POST /v1/own/meta` | `credential`, `paths[]` | `entries[]` |
| `POST /v1/own/mkdir` / `rename` / `copy` / `remove` | 同百度 | `ok` |
| `POST /v1/own/search` | `credential`, `keyword`, `dir`, `recursion`, `page`, `num`, `order`, `desc` | `entries[]`, `total`（条目带完整父路径；适配器单次最多 100 行，`num` 上限 100） |
| `POST /v1/own/exists` | `credential`, `items[]`（`name`,`size`,`md5`）, `workers` | `matches`: `{found: {name: path}, unknown: [name…]}`（能力门 `own.search`；忽略目录，按 name+size+md5 比对） |
| `POST /v1/own/info` | `credential`, `fs_ids[]` | `entries[]`（条目带完整父路径） |
| `POST /v1/own/share/create` | `credential`, `paths[]`, `period_days`, `password` | `share_url`, `share_id`, `password`（无 knowledge/auto_transfer） |
| `POST /v1/own/share/list` / `cancel` | 同百度 | `shares[]` / `ok` |
| `POST /v1/own/recycle/list` | `credential`, `page`, `num`（`order`/`desc` 接受） | `entries[]`（含 `deleted_at`）, `total` |
| `POST /v1/own/recycle/restore` | `credential`, `fs_ids[]` | `restored`（`file/recycle/recover`） |
| `POST /v1/own/recycle/delete` | `credential`, `fs_ids[]` | `deleted`（彻底删除，内部 `file/recycle/remove`；没有 `/purge` 路由） |
| `POST /v1/own/recycle/clear` | `credential` | `removed`（分页清空） |
| `POST /v1/own/revision/list` | `credential`, `path`, `fs_id`, `page`, `num` | `entries[]`, `total` |
| `POST /v1/own/revision/revert` | `credential`, `fs_id`, `revision`, `path` | `reverted` |
| `POST /v1/own/upload` / `download` | 同百度 | `handle`；句柄接口同 §2.4 |

## 4. core ↔ adapter 的调用面

core 侧只有一个入口：`src/pan/file-access.mjs` 的 `ownCall(provider, accountId, capability, path, body)`。
它在调用前做四件事（顺序固定）：账号存在 → 账号属于该 provider → 账号 `status==='ok'` → `registry.can(provider, capability)`，
最后才解密凭据。**所以「能力不支持」永远不会变成一次网盘请求。**

`registry` 每 60s 刷新一次 manifest；刷新失败只记日志，不影响已有能力（服务能起）。

错误分层（core 侧）：`AUTH_EXPIRED` / `RATE_LIMITED` / `ADAPTER_UNAVAILABLE` / `UPSTREAM_ERROR` /
`NOT_FOUND` / `CAPABILITY_UNSUPPORTED` / `NETWORK_ERROR`（DNS/TLS/超时归一，调度器 5/15/30/60 分钟退避）。

---

## 5. 已知限制

- 百度 `own.recycle.delete` 与 `own.remove` 可能要求人工安全校验（errno 132），适配器回
  `SECURITY_VERIFICATION` + `verify_url`；该链接一次性。
- 夸克 `share.subscribe` 只能列出/查询，不能用本适配器新增或取消原生订阅；
  另外单分片上传上限 10 MiB，超过时返回 `CAPABILITY_UNSUPPORTED`。
- 共享目录类端点（`sharedir/list`）只接受客户端身份，web Cookie 直连回 `errno -6`，本仓不使用。
