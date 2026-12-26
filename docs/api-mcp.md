# MCP 工具

传输端点：`POST /mcp`（Streamable HTTP），鉴权用 **Bearer 令牌**。两种来源都可用：

- **静态令牌**（`bp_...`）：在 `/tokens` 页签发，库里只存 SHA-256；角色 `agent` / `admin`。
- **OAuth 访问令牌**（`oa_...`）：客户端走 `/authorize` + `/token` 获取，1 小时有效；刷新令牌 30 天、严格轮换。

每次调用写审计（`actor` = 令牌 label 或 `用户名@oauth:<client>`）；拒绝写 `mcp.deny` 并带原因。
授权可收窄到「只允许这些工具」甚至「还要求参数匹配」，见 [`src/mcp/authorize.mjs`](../app/core/src/mcp/authorize.mjs)。

工具定义在 [`src/mcp/defs.mjs`](../app/core/src/mcp/defs.mjs) 与 [`src/mcp/server.mjs`](../app/core/src/mcp/server.mjs)，共 **71** 个。带 `confirm` 的工具是**破坏性/花钱**类，
必须传 `confirm: true` 或 `confirm: "<精确值>"`（如逗号连接的路径/fs_id/分享 id），否则拒绝。

命名约定：`list_*`/`get_*` 只读；`create_*`/`update_*`/`run_*` 改状态；`*_recycle`/`remove`/`rename`/`cancel_*`
要 `confirm`。凭据永远不出现在返回值里。

---

## 0. 授权模型（scope / 工具策略 / 时间窗 / 账号隔离）

一次调用按下面的顺序判定；任一层拒绝就返回 `403 GRANT_DENIED`（`message` 带原因），
工具函数不会执行。`tools/list` 只列出「按名字」允许的工具。

### 0.1 Scope

| scope | 内容 |
|---|---|
| `mcp.read` | 只读工具（`list_*`、`get_*`、搜索、预览、健康检查等） |
| `mcp.write` | 其余写工具（创建、修改、转存、下载、删除、分享…） |

- 用户有 scope 上限（`/users`）；同意页只能请求「客户端想要的 ∩ 用户上限」，不能多给。
- 刷新只能收窄，不能扩权；用户上限在换码/刷新时重新读库，改了立即生效。
- 静态令牌没有 scope 列，保持原有「全部工具」语义；`role=admin` 的静态令牌可调 admin-only 工具。

### 0.2 工具策略（tool policy）

四类可配置层：**用户**（`users.tool_policy_json`）、**客户端**（OAuth client）、
**OAuth 令牌**（`oauth_tokens`）与**静态令牌**（`tokens.capabilities_json`）。
同一调用命中多层时取**交集**（AND）；静态令牌只有它自己这一层。

```json
null                                             // 该层不限制（[] 同义，兼容存量）
["search_drive", "list_recycle"]                  // 只允许这些工具
[{"tool": "list_files", "args": {"accountId": 2}}] // 还要求参数匹配
```

- 参数规则的值可以是数组，任何一个相等即命中；比较按字符串（`2` 与 `"2"` 同一个资源）。
- `null` / `[]` = 该层不限制；非数组、坏 JSON = **fail closed**（该层拒绝），不会变成全放行。
- admin-only 工具：`list_audit`、`create_account`、`upload_account_credential`、
  `toggle_account_status`、`start_account_login`、`get_account_login`；不向非管理员出现在 `tools/list`。
- 改用户/客户端/令牌策略后，下一次调用立即生效（每次调用重新读库）。

### 0.3 时间窗

用户、客户端、令牌、静态 key 都可以配时间窗；配了的每一层都必须放行（AND）。

```json
{
  "tz": "Asia/Shanghai",
  "days": [1, 2, 3, 4, 5],
  "start": "09:00",
  "end": "22:00",
  "from": "2026-11-01T00:00:00Z",
  "until": "2026-12-01T00:00:00Z"
}
```

- `days` 用 1=周一 … 7=周日；`start`/`end` 跨午夜按两段判断（`22:00–06:00` 覆盖整晚）。
- `from`/`until` 是绝对生效区间，可省略；`tz` 默认 `Asia/Shanghai`。
- 空对象 `{}` 或 `null` = 不限时；格式错误 = fail closed。
- **admin 不受时间窗限制**（设计和现有静态 admin 令牌一致）；scope 与工具策略仍生效。
- 窗外调用返回 `GRANT_DENIED`，审计 `mcp.deny` 带原因；窗一开同一令牌立刻可用。

### 0.4 账号隔离（数据隔离）

隔离单位是网盘账号 `accounts.id`。用户和静态令牌的 `allowed_accounts_json` 有三种含义：

```json
null    // 不隔离：看全部账号
[]      // 没有任何账号：所有账号相关列表为空
[1, 3]  // 只看这两个账号
```

- 列表工具的 `total`、分页和搜索都只统计可见行；by-id 猜别人的 id 返回空/404。
- 订阅同时看源账号与目标账号：两者都在可见范围内才可见。
- 参数带 `accountId` 的工具（文件、分享、回收站、上传…）在调用前拒绝不可见账号。
- OAuth 每次调用实时读 `users.allowed_accounts_json`；管理员始终不受隔离限制。

---

## 1. 服务商与账号

| 工具 | 说明 |
|---|---|
| `list_providers` | 已配置服务商 + 持久化能力 + 实时可用性 |
| `get_provider` | 单个服务商 |
| `list_accounts` | 账号列表（**不含凭据**） |
| `get_account` | 单个账号（provider/状态/配额） |
| `check_account` | 用存量凭据向服务商核验，刷新配额与状态（凭据不出库；后台每 6 小时也会自动复检启用账号） |
| `check_provider` | 问适配器自己的健康 |
| `create_account` | 用 Cookie 建账号：**先核验再落库**，`confirm` = `provider:name` |
| `upload_account_credential` | 替换账号 Cookie：同样先核验，`confirm` = `provider:accountId` |
| `start_account_login` / `get_account_login` | 扫码登录：前者给一次性 token + 二维码，后者轮询；确认后凭据落到账号（可传 `accountId` 表示重登该账号） |
| `toggle_account_status` | 停用/恢复账号（不碰凭据） |
| `get_health` | 服务商健康 + 队列中/进行中的下载与中转计数 |

## 2. 订阅与运行

| 工具 | 说明 |
|---|---|
| `list_subscriptions` | 订阅列表（源/目标身份、模式、状态、下次运行） |
| `get_subscription` | 单个订阅 |
| `suggest_save_dirs` | 从本地已知目录索引（订阅保存 / 暂存目录、已保存 / 暂存条目的父目录、下载目的地的父目录；不爬盘）按目录名匹配度推荐目标目录（**整订阅级**建议；受账号隔离约束，返回 `{targetDir, rank}`） |
| `suggest_placement` | 按「文件与已有目录内容的相关性」给单个文件排候选（`score` + 逐信号 + `algorithm`，中性无评级） |
| `apply_placement` | 记录采纳：`targets` = `{remoteKey: dir}`，`confirm` 必须等于条目数，审计 `actor=agent` |
| `create_subscription` / `update_subscription` / `delete_subscription` | 增改删（删除要 `confirm: true`；保存会把出错停住的订阅解除停泊）。`tags` 是订阅标签数组，数量不限，用于页面筛选与唤醒作用域；`update_subscription` 传 `tags: []` 清空 |
| `run_subscription_now` | 立即跑一次 |
| `preview_subscription` | 只读预览分享内容，并标出哪些 key 已知 |
| `transfer_share_items` | 只转存指定 key（`confirm` = 逗号连接的 key；url/pwd/target 由订阅提供） |
| `subscription_item_action` | 按条目操作：`action: transfer\|download` + `keys` 和/或 `dirScopes`（分享内目录前缀，服务端按前缀展开）；`confirm` = keys 数 + scopes 数 |
| `native_subscription_action` | 在源账号的原生订阅里 add/cancel 这条分享 |
| `import_native_subscriptions` | 把源账号的原生订阅批量变成订阅；**`dryRun` 默认 true**，先给「会建 / 会跳过 + 原因」的清单 |
| `set_subscription_filters` | 只改 include/exclude 规则（传 `{}` 清空），不会顺手动到 cron/目录 |
| `preview_filters` | 用这条订阅**已发现**的条目跑一遍规则：逐条给 `allowed` 与命中的规则（`exclude_dirs` / `not_in_include_dirs` / `exclude_pattern` / `include_pattern_miss` / `apply_to_*_off`），**不写库、不调网盘** |

## 3. 运行记录与队列

| 工具 | 说明 |
|---|---|
| `list_runs` / `get_run` | 运行历史 |
| `list_downloads` / `retry_download` / `cancel_download` | 下载队列 |
| `list_relays` / `get_relay` / `retry_relay` / `cancel_relay` | 中转队列 |

## 4. 网盘文件

| 工具 | 说明 |
|---|---|
| `list_files` | 列目录（分页） |
| `get_file_meta` | 路径 → 元数据 |
| `file_info` | 单条完整元数据（含 `dlink`） |
| `search_drive` | 服务端实时搜索（百度 `/api/search` 为约 500 行模糊窗口；夸克 `/file/search` 支持分页但适配器单次最多返回 100 行；返回分页默认 20、最多 100，`total` 与服务商数字并用；不写入本地网页搜索索引） |
| `search_files` | 走目录遍历的文件名搜索（`depth` 控制层数，慢） |
| `sweep_search_index` | 触发一轮索引扫描（默认用订阅名与 `target_dir` 末段生成的 ≤24 个关键词，也可传入 `keywords`；只选声明 `own.search` 的账号并受账号隔离约束，百度与夸克均声明；返回 `provider/accountId/keywords/asked/failed/found`） |
| `mkdir` / `rename` / `copy` / `remove` | 目录与文件操作（后三个要 `confirm`；`remove` 的 `confirm` 必须等于逗号连接的路径） |
| `upload_local` / `get_upload_status` | 上传本地文件（仅 `UPLOAD_ROOTS` 之下）并轮询进度 |
| `enqueue_download` | 把网盘路径排进下载队列（`confirm` = 逗号连接路径） |

## 5. 分享

| 工具 | 说明 |
|---|---|
| `create_share` | 给网盘路径建分享（`confirm: true`；没给提取码会自动生成 4 位） |
| `list_shares` / `cancel_share` | 列出 / 取消（`confirm` = 逗号连接的 share id） |

## 5.1 批次唤醒

| 工具 | 说明 |
|---|---|
| `list_wake_tasks` / `add_wake_task` / `update_wake_task` / `delete_wake_task` | 事件任务：共享订阅/标签作用域、转存或下载触发、最少条目、skill 与消息模板 |
| `list_wakers` / `add_waker` / `update_waker` / `delete_waker` | 唤醒目标（`intercom` / `hermes` / `generic` HTTP），可挂任务并继承或覆盖字段 |
| `test_waker` / `list_wake_deliveries` | 发送测试唤醒 / 查看近 30 条投递结果与明细 |

## 6. 回收站与历史版本

| 工具 | 说明 |
|---|---|
| `list_recycle` | 回收站（`deleted_at` = 删除时间） |
| `restore_recycle` / `purge_recycle` / `clear_recycle` | 还原 / 彻底删除 / 清空（都要 `confirm`） |
| `list_revisions` / `revert_revision` | 版本历史 / 回滚（`confirm: true`，覆盖不可逆） |

---

## 7. include / exclude 规则

存储是 `subscriptions.filters_json`（无需迁移，列早就存在）：

```json
{
  "include_pattern": "\\.pdf$",
  "exclude_pattern": "\\b样品\\b",
  "include_dirs": ["/sampleShow/2026"],
  "exclude_dirs": ["/sampleShow/2026/广告"],
  "apply_to": { "transfer": true, "download": false }
}
```

- 判定对象是**分享内相对路径**，所以换 `target_dir` 后规则仍然成立。
- 优先级：`exclude_dirs` → `include_dirs` → `exclude_pattern` → `include_pattern`；`apply_to` 决定某条链路是否受这套规则约束。
- 一条规则都没有时全部放行（`no_filters`）。
- 正则写错**不会被当成全放行或全拦住**：`validateFilters` 在保存前拒绝，返回 `VALIDATION_ERROR` 且 `details` 指出字段。

典型用法（agent）：

```
preview_filters { subscriptionId: 12, filters: {...} }   // 先看会存哪些、被哪条规则挡掉
set_subscription_filters { id: 12, filters: {...}, confirm: "12" }
```

> 这两个工具存在的理由：规则原来写进数据库就生效，但**没有任何入口能写进去**（`validateFilters` 从没被调用过）。
> 现在表单与 MCP 走同一个校验器，且预览用的是真实条目。

## 8. 分页与响应大小

新增的列表工具用「一页 + 怎么拿下一页」的形状（`search_drive`、`list_audit`、`preview_filters`）：

> 存量工具（`list_downloads` / `list_relays` / `list_runs` 等）仍返回裸数组、另有 `limit` 参数；
> 统一它们是破坏性改动，等有真实调用方需要分页时再做，不在这轮里偷偷改。

```json
{ "total": 508, "returned": 20, "offset": 0, "hasMore": true, "nextOffset": 20, "entries": [...] }
```

`search_drive` 尤其是这样：百度 `/api/search` 忽略 page/num、一次回约 500 行，夸克适配器每次调用最多返回 100 行，早先的实现会把整窗塞给调用方。
现在默认一页 20（上限 100），`total` 仍报服务商的数字；夸克若 `total` 大于 `returned`，说明还有未返回的结果。

## 9. 授权收窄示例（静态令牌与 OAuth 同一格式）

```json
{"tools": ["search_drive", "list_recycle"]}
{"tools": [{"tool": "search_drive", "args": {"accountId": 2}}]}
```

第一种只放这些工具；第二种额外要求参数匹配（资源级授权）。未列出的工具在令牌层就被拒，
不会到适配器。静态令牌存 `tokens.capabilities_json`，OAuth 的用户/客户端/令牌三层用同样的数组格式。

## 10. 覆盖表：每条 Web 路由的 MCP 出口

这张表由 `test/unit/mcp-capability-surface.test.mjs` 守着：**新增一条路由而没有 MCP 出口（或没有写出排除理由）时测试会红**。

| 路由 | MCP |
|---|---|
| `GET/POST /subscriptions` | `list_subscriptions` / `create_subscription` |
| `GET/POST /wake/tasks` | `list_wake_tasks` / `add_wake_task` / `update_wake_task` / `delete_wake_task`（事件任务：一组 waker 共享的 scope、skill、模板） |
| `GET/POST /subscriptions/:id` | `get_subscription` / `update_subscription` |
| `/subscriptions/:id/toggle` | `update_subscription(enabled)` |
| `/subscriptions/:id/preview`、`/run`、`/delete` | `preview_subscription`、`run_subscription_now`、`delete_subscription` |
| `/subscriptions/:id/items/:action` | `subscription_item_action` |
| `/subscriptions/:id/native` | `native_subscription_action` |
| `POST /subscriptions/import` | `import_native_subscriptions`（dry-run 优先） |
| `/subscriptions/dirs`、`/placement/*` | `suggest_save_dirs`、`suggest_placement`、`apply_placement` |
| `GET /runs`、`/api/v1/runs` | `list_runs`、`get_run` |
| `/downloads/*`、`/relays/*` | `list_downloads`/`retry_download`/`cancel_download`、`list_relays`/`get_relay`/`retry_relay`/`cancel_relay` |
| `/files/*`、`/shares/*`、`/recycle/*` | `list_files`、`mkdir`、`rename`、`copy`、`remove`、`enqueue_download`、`create_share`、`cancel_share`、`upload_local`、`get_upload_status`、`list_recycle`、`restore_recycle`、`purge_recycle`、`clear_recycle`、`list_revisions`、`revert_revision` |
| `/search`、`/search/sweep` | `search_drive`、`sweep_search_index` |
| `/providers`、`/api/v1/providers/:p/check` | `list_providers`、`check_provider` |
| `/accounts`、`/accounts/:id/cookie`、`/accounts/:id/disable`、`/api/v1/accounts/:id/check`、`/api/v1/accounts/qr*` | `create_account`、`upload_account_credential`、`toggle_account_status`、`check_account`、`start_account_login`、`get_account_login` |
| `/api/v1/audit` | `list_audit` |
| HTML 页面（`/files`、`/runs`、`/audit`、`/settings`…） | 无工具：页面本身没有独立的数据操作（`/settings` 是静态说明页） |

**明确排除**（用户边界：MCP 不能管理 MCP 自身）：

| 路由 | 为什么 |
|---|---|
| `GET/POST /tokens`、`/tokens/:id/grants`、`/tokens/:id/revoke` | 签发/扩权/吊销 MCP 令牌＝agent 可以给自己或别人授权。有一条单测断言这类工具**不存在**。 |

## 11. 与 HTTP 的分工

同一个能力两条入口：页面/前端走 `/api/v1/*` 与页面路由（见 [`api-http.md`](./api-http.md)），
脚本/agent 走 MCP。两边共用 `createFileAccess` 的能力门与审计，所以**权限行为一致**；
差别只是 MCP 多一层令牌授权与 `confirm` 约定。
