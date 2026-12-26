# 本服务的 HTTP 接口

两个面：**页面**（服务端渲染，POST 后 303 + `?done=<code>`）与 **JSON API**（`/api/v1/*`，给脚本/前端）。
另有 OAuth 2.1 端点（`/authorize`、`/token` 等）与 `/healthz`、`/version`、`/mcp`。

- 所有 HTML 路由都在 [`src/web/routes/`](../app/core/src/web/routes)，注册顺序即匹配顺序（`match(path)` 命中即用）。
- 反馈码表在 [`src/web/feedback.mjs`](../app/core/src/web/feedback.mjs)：`?done=` 只在表里有的才说人话，未知码记
  `web.feedback_unknown` 并回中性文案（防止静默成功）。

---

## 1. 鉴权与提交约定

| 事项 | 规则 |
|---|---|
| 会话 | `POST /login`（`username`/`password`，可选 `next`）→ `HttpOnly` Cookie；管理员启用 TOTP 时先拿一次性 `bp_preauth` 并 302 `/login/otp`；`POST /logout` 吊销当前会话。未登录访问页面 → `302 /login` |
| CSRF | 所有写操作校验 `csrf`（表单字段或 `x-csrf-token` 头）；失败 → `403` + 说明页 |
| 结果回执 | 写操作成功一律 `303` 到源页面并带 `?done=<code>`；失败按错误类型 4xx/502 |
| 防枚举 | 登录失败限流（按 IP），超限 `429` |
| 缓存 | 页面 `cache-control: no-store`；静态资源见 §5 |

---

## 2. 页面路由

### 2.1 概览与队列

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 工作台（账号/订阅/队列/告警） |
| GET | `/runs` · `/runs/:id` · `/api/v1/runs` | 运行记录；列表支持 `sub`、`status`；`:id` 是逐文件明细页（`run_items`） |
| GET | `/downloads` · `/api/v1/downloads` | 下载队列；`state`、`provider`、`account`、`sub` |
| POST | `/downloads/:id/retry` · `/cancel`（及 `/api/v1/...` 同名） | 重排/取消 |
| GET | `/relays` · `/api/v1/relays` | 中转队列 |
| POST | `/relays/:id/retry` · `/cancel`（及 `/api/v1/...`） | 重排/取消 |

### 2.2 网盘文件

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/files` | 目录浏览（`provider`、`account`、`path`、`dirs_only`） |
| POST | `/files/mkdir` · `/files/rename` · `/files/copy` · `/files/remove` | 目录/文件操作（破坏性操作要 `confirm`） |
| POST | `/files/download` | 远端文件 → 下载队列 |
| POST | `/files/share` | 建分享（`paths`、`period_days`、`password`(4 位字母数字，留空自动生成)、`knowledge`、`auto_transfer`） |
| POST | `/files/upload` | `multipart/form-data` 上传（先落 `<dataDir>/tmp` 再交适配器） |
| GET | `/api/v1/uploads` | 上传句柄进度（前端轮询） |
| GET | `/shares` · `/api/v1/shares` | 自己的分享列表 |
| POST | `/shares/cancel` | 取消分享（`share_id`） |
| GET | `/recycle` | 回收站 |
| POST | `/recycle/restore` · `/recycle/purge` | 还原 / 彻底删除 |

### 2.3 搜索与索引

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/search` | `q`、`provider`、`account`、`only=unrecorded`、`tab=index`；命中即写 `drive_index` 与 `drive_queries`，结果每页 50 条，按 MD5 → 保存路径 → 同名同大小 标注；百度约 500 行窗口打满会标记不完整，夸克适配器单次最多返回 100 行 |
| POST | `/search/sweep` | 用「订阅名 + 目标目录末段」跑一轮（最多 24 个关键词，跳过单字符与泛化容器名，串行 + 400ms 间隔），在首个声明 `own.search` 的健康账号上执行（百度与夸克均声明），写索引与审计 |

搜索索引是**已发起查询的并集**，不是全盘扫描：百度 `/api/search` 是模糊单窗口（约 500 行）且忽略翻页；夸克 `/file/search` 支持分页，但适配器单次最多返回 100 行；失败的查询记为失败而非 0 结果。完整说明（含目录选择器与限制）：[SEARCH_AND_DIRECTORIES.md](SEARCH_AND_DIRECTORIES.md)（英文）。

### 2.4 订阅

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/subscriptions` | 列表（`state=all/…`） |
| GET | `/subscriptions/dirs` | 目录选择器（`provider`、`account`、`path`、`refresh=1` 绕过缓存；每路径缓存 10 分钟；`dirs_only` 每页 100、最多 10 页，仍不完整返回 422 `LIST_TOO_LARGE` 且不缓存） |
| GET | `/subscriptions/new` · `/subscriptions/import` | 新建 / 从分享批量导入 |
| POST | `/subscriptions` · `/subscriptions/import` | 创建 |
| GET | `/subscriptions/:id` | 详情（`dir` 目录浏览、`items=all/new/failed/downloaded` 过滤） |
| POST | `/subscriptions/:id` | 更新（含 `include_pattern` 等规则） |
| POST | `/subscriptions/:id/toggle` | 暂停/启用 |
| POST | `/subscriptions/:id/preview` | 只读预览分享（不转存） |
| POST | `/subscriptions/:id/run` | 立即运行一次 |
| POST | `/subscriptions/:id/items/transfer` · `/items/download` | **多选**转存/下载（`remote_keys` JSON 数组，key 必须属于该订阅） |
| POST | `/subscriptions/:id/native` | 原生订阅同步开关 |
| POST | `/subscriptions/:id/delete` | 删除（要 `confirm`） |
| POST | `/subscriptions/:id/placement/suggest` | 重算归位建议（**只写建议列**，不改变落点） |
| POST | `/subscriptions/:id/placement/apply` | 采纳：`targets` = JSON `{remoteKey: dir}`，写 `save_target` + 审计 `placement.apply` |

### 2.5 账号 / 服务商 / 系统

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/accounts` | 账号列表（配额、最近检查、抽屉） |
| POST | `/accounts` | 新增（`cookie` 原文只入加密列，不回显） |
| POST | `/accounts/:id/cookie` | 更新 Cookie |
| POST | `/api/v1/accounts/:id/check` | 手动调 `account.check` 刷新配额/状态；后台账号检查器每 6 小时也会自动复检启用账号（停用账号跳过） |
| POST | `/api/v1/accounts/qr` | 发起扫码登录 |
| GET | `/api/v1/accounts/qr/:token` | 轮询扫码状态 |
| GET | `/providers` · `/api/v1/providers` | 服务商与能力 |
| POST | `/api/v1/providers/:provider/check` | 立刻刷新 manifest |
| GET | `/tokens` | 访问令牌 |
| POST | `/tokens` · `/tokens/:id/grants` · `/tokens/:id/revoke` | 创建 / 授权 / 吊销 |
| GET | `/audit` · `/api/v1/audit` | 审计日志（`result`、`actor`、分页） |
| GET | `/settings` | 设置（含 `关于`：版本/提交/构建/部署/资源哈希） |

### 2.6 用户、OAuth 应用、安全与会话（仅管理员）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/users` | 用户列表（scope 上限、状态、有效令牌数） |
| POST | `/users` | 新建用户：`username`、`display_name`、`password`、`scopes`、可见账号、工具权限、时间窗 |
| POST | `/users/:id` | 更新；只写提交了的字段（未提交的权限/账号保持不变） |
| POST | `/users/:id/password` · `/reset-password` | 重置密码；吊销该用户会话与全部 OAuth 令牌 |
| POST | `/users/:id/toggle` · `/enable` · `/disable` | 启用/停用；停用同时吊销会话与令牌 |
| POST | `/users/:id/delete` | 删除（`confirm_name` 必须等于用户名） |
| GET | `/oauth` | OAuth 客户端列表与有效令牌 |
| POST | `/oauth` | 手工新建客户端：`client_name`、`redirect_uris`、`auth_method`；`client_secret` 只显示一次 |
| POST | `/oauth/:id/grants` | 客户端级工具权限/时间窗上限 |
| POST | `/oauth/:id/revoke-tokens` · `/revoke` | 撤销该客户端全部令牌 |
| POST | `/oauth/:id/delete` | 删除应用（`confirm_name` 必须等于应用名） |
| POST | `/oauth/tokens/:id/grants` | 令牌级工具权限/时间窗；只能收窄 |
| GET | `/security` | TOTP 状态、恢复码数量、改管理员密码 |
| POST | `/security/totp/begin` | 生成待确认 secret 与 `otpauth://` URI（不落库） |
| POST | `/security/totp/enable` | 密码 + 验证码启用；返回 10 个恢复码（只显示一次） |
| POST | `/security/totp/disable` | 密码 + 验证码关闭 TOTP |
| POST | `/security/recovery` · `/security/recovery-codes` | 密码 + 验证码重新生成恢复码 |
| POST | `/security/password` | 改管理员密码（当前密码 + 新密码 ≥12；启用 TOTP 时再要验证码） |
| GET | `/sessions` | 全部会话（主体、创建、最近活动、过期、状态、UA） |
| POST | `/sessions/revoke` | 表单 `sid` 或 `sid_hash` 吊销单个会话 |
| POST | `/sessions/:sid_hash/revoke` | 路径方式吊销单个会话 |
| POST | `/sessions/revoke-subject` · `/revoke-user` | `subject`（`admin`/`user:<id>`）或 `user_id` 吊销该主体全部会话 |
| POST | `/sessions/revoke-others` | 吊销除当前会话外全部 |
| POST | `/sessions/revoke-all` | 吊销全部（含当前会话） |
| POST | `/audit/verify` | 从链头或锚点重算审计链，报告第一处不一致的 id |

### 2.7 非管理员：`/account`

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/account` | 自己的身份、scope 上限、可见账号、OAuth 授权、会话 |
| POST | `/account/password` | 改密（当前密码 + 新密码 ≥12）；吊销该账号全部旧会话并换发当前会话 |
| POST | `/account/sessions/revoke` | 吊销自己的其他会话 |
| POST | `/account/grants/revoke` | 撤销自己的一条 OAuth 授权（`family`） |

路由门禁：非管理员只能访问 `/account`、`/account/*`、`/logout`、`/authorize`、`/assets/*`、
`/healthz`、`/version` 与 OAuth 端点；其他路径 `302 /account`。管理页面（`/users`、`/oauth`、
`/security`、`/sessions`、`/audit` 等）只给 `admin`。

---

## 3. OAuth 2.1 授权服务器与基础端点

| 端点 | 说明 |
|---|---|
| `GET /.well-known/oauth-protected-resource` · `/mcp` | RFC 9728 资源元数据：`resource` = `${PUBLIC_BASE_URL}/mcp`、`authorization_servers`、`scopes_supported` |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 元数据：`issuer`（来自配置，不从请求 Host 猜）、`/authorize`、`/token`、`/register`、`/revoke` |
| `POST /register` | RFC 7591 动态注册：`client_name`、`redirect_uris`（最多 5 个）、`token_endpoint_auth_method`（`none`/`client_secret_post`）；每 IP 10 次/小时，客户端总数上限 200 |
| `GET /authorize` | 授权码 + PKCE（只支持 `S256`）。未登录先 302 `/login?next=…`；登录后显示同意页。只接受已注册的精确 redirect URI，`resource` 省略时用 canonical `/mcp`，给了必须相等 |
| `POST /authorize` | 同意/拒绝。`csrf` + 服务端签名的 `request`（10 分钟、绑定会话）；客户端不能改 redirect/scope/PKCE |
| `POST /token` | `authorization_code`（带 `code_verifier`）或 `refresh_token`；访问令牌 1 小时，刷新令牌 30 天并严格轮换，重用会吊销整个 family |
| `POST /revoke` | RFC 7009 撤销访问或刷新令牌；无论令牌是否存在都回 200 |

| 基础端点 | 说明 |
|---|---|
| `GET /healthz` | `{"status":"ok"}`，容器 healthcheck 用 |
| `GET /version` | `{"version","commit","buildTime","deployedAt","assetCss","assetJs"}`，公开、`no-store`；**这是「上线了吗」的唯一答案** |
| `POST /mcp` | MCP 传输端点（OAuth 或静态 Bearer 令牌），见 [`api-mcp.md`](./api-mcp.md) |

OAuth 端点统一 `cache-control: no-store`、`pragma: no-cache`；JSON 不接受 `callback`。
`/register`、`/token`、`/revoke` 与 `/authorize` 的请求体上限由 `OAUTH_FORM_BYTES` 控制（默认 16 KiB）。
JSON 错误都带 RFC 6749 错误码，不暴露内部异常。

---

## 4. 反馈码（`?done=`）

分类列出（完整表见 `feedback.mjs`）：`sub.*`（创建/更新/删除/暂停/恢复/运行/预览/原生订阅）、
`items.transfer|saved|download`、`account.*`、`token.*`、`mkdir|rename|copy|remove|purge|restore|share|share.cancel|download|upload`、
`retry|cancel`、`search.sweep`。**新增写操作必须同时加反馈码**，否则界面只会说「操作已完成」。

---

## 5. 静态资源与缓存

- `/assets/app.css?v=<sha256 前 10 位>`、`/assets/app.js?v=…`：URL 携带**所服务字节**的哈希，
  带 `?v=` 的响应 `public, max-age=31536000, immutable`；裸路径仍 `no-cache`。
- 哈希按 `(mtime,size)` 记忆，所以开发时改文件 URL 也会变，不会看到旧缓存。
- 页面里的资源 URL 由 `src/build-info.mjs` 的 `assetUrl()` 生成；`/version` 的 `assetCss/assetJs` 就是这两个哈希。

---

## 6. 错误与话术

| 状态 | 场景 |
|---|---|
| `400/422` | 表单校验失败（字段级错误回填） |
| `403` | CSRF 失败 / 能力不支持 |
| `404` | 资源不存在 |
| `413` | 上传或字段过大 |
| `502` | 上游（网盘/适配器）失败——**永远不要把原始异常直接贴到页面**，用 `FAILURE_COPY` 里的作者话术 |

已知的上游特例：`errno 115`（无提取码分享被拒，已由适配器自动补 4 位码）、
`errno 132`（删除要人工校验，给一次性链接）、`NETWORK_ERROR`（DNS/TLS/超时，退避重试）。
