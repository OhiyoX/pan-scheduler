# WebDAV 网关

把一个或多个网盘账号挂成 WebDAV：Infuse、rclone、Finder、Windows 资源管理器这类「通用 WebDAV 客户端」
用 Basic Auth 连上来，读写走的是选定的网盘账号与根路径，**不复制数据、不占本地空间**。
一个凭据可以只绑定一个账号，也可以选择「所有网盘」，在同一个虚拟根下访问全部账号。

- 容器：`webdav`（Python + WsgiDAV，`webdav/`），默认只把端口发布到
  `127.0.0.1:${WEBDAV_PORT:-5278}`；对外由边缘 nginx 发布 `<公网域名>/dav/`。
  边缘 nginx 在别的机器上时才用 `WEBDAV_BIND`（见 §3「发布地址」）：它是**私网地址**，
  这个端口永远不直接对公网开放。
- 核心那半边在 [`src/web/routes/dav-internal.mjs`](../app/core/src/web/routes/dav-internal.mjs)：
  容器用共享令牌 `WEBDAV_INTERNAL_TOKEN` 调 `POST /internal/dav`，核心再翻成一次 `own.*` 适配器调用。
- 部署接线：[`deploy/nginx-webdav.conf`](../deploy/nginx-webdav.conf)（443 上的 `/dav/`）、
  [`deploy/nginx-webdav-http.conf`](../deploy/nginx-webdav-http.conf)（80 全量 301 到 https）、
  [`deploy/install-nas.sh`](../deploy/install-nas.sh)（生成令牌、建 `.webdav` 目录、健康检查）。

---

## 1. 端点与凭据

| 事项 | 规则 |
|---|---|
| 端点 | `https://<公网域名>/dav/<用户名>/`（`/webdav` 页面「新建凭据」后直接给出可复制的这一行） |
| 认证 | HTTP Basic Auth，用户名 + 密码；没有 OAuth、没有匿名访问 |
| 账号 | 每个凭据绑定**一个**网盘账号（状态必须是 `ok`），或选择「所有网盘」；凭据不是本地存储账号 |
| 根路径 | 单账号凭据建时选或填，默认 `/`；点「浏览网盘目录」可在选定账号里逐层选，客户端看到的就是那一层，根之外既看不到也点不到。全盘凭据的根固定为虚拟根 `/` |
| 密码 | 32 随机字节（base64url 43 位）；数据库同时保存 scrypt 哈希和 AES-GCM 加密副本，可在 `/webdav` 凭据列表点「查看密码」再次查看；弹窗默认遮罩，点眼睛图标才显示明文。`APP_SECRET` 变更后旧副本无法解密，轮换一次即可 |
| 只读 | 勾了只读的凭据，`PUT/DELETE/MKCOL/MOVE/COPY/PROPPATCH/LOCK/UNLOCK` 一律 `403` |
| 吊销 | 删除该行并重写 `users.json`，旧密码立即失效；其它凭据不受影响 |
| 派生文件 | `/data/webdav/users.json` 由数据库生成（启动时重写、每次变更后重写），**没有明文密码**，也没有可解密的密码副本；只有 scrypt 哈希、根路径与只读标记 |

新建流程：登录后台 → `/webdav` → 填用户名（小写字母/数字开头，3–32 位，可含 `.` `_` `-`）、
选账号、点「浏览网盘目录」选根路径（也可直接填），按需勾只读 → 提交。页面随后显示端点、用户名、密码；密码之后仍可在凭据列表点「查看密码」查看，不必当场抄下；新建结果和弹窗都默认遮罩。

### 1.1 一个凭据访问所有网盘

在「网盘账号」里选 **所有网盘（全部账号）**，根路径会自动固定为 `/` 并隐藏。客户端仍然只配置一次
`/dav/<用户名>/`，根目录下每个账号显示为一个**账号文件夹**：

```
/dav/allmedia/
├── 百度 · 主号/
│   ├── 电影/
│   └── 照片/
└── 夸克 · 备份/
    └── 动画/
```

规则：

- 文件夹名取账号名称，去掉 `/`、`\`、NUL 和控制字符；重名时追加 ` (账号id)`，再冲突追加 `-2`、`-3`。
  账号改名后文件夹名会跟着变，客户端里的旧路径会失效；要稳定路径请先固定账号名。
- 所有账号都会列出，包括状态不是 `ok` 的账号。进入不可用账号会得到上游的 `401`/`409`，而不是让根目录突然少一项；
  根目录少一项会被同步客户端误判成「本地这一份被删除了」。
- 账号文件夹本身是挂载点：不能上传文件到根、不能删除/改名/移动/复制根或账号文件夹，也不能用 `MKCOL` 新建顶层目录。
- 进入某个账号文件夹后，读写、建目录、上传、复制、移动、删除与单账号凭据完全一样，并且只落在该账号。
- **跨账号 MOVE/COPY 会被拒绝（`403`）**：两个账号之间没有服务器端复制语义；需要搬文件时先下载再上传。
- 账号增删会自动反映到根目录；账号列表在网关缓存 10 秒，最迟 10 秒生效。
- 内部导出 `users.json` 里，全盘凭据用 `scope: "all"`，不携带 `provider`/`accountId`；单账号凭据的结构保持不变。
- 数据库迁移 `015` 在启动时自动执行；旧凭据全部变成 `scope: "account"`，密码和根路径不变。
- 回滚必须先恢复升级前的数据库备份，再回退代码。只回退代码会让旧版遇到 `account_id` 为空的全盘行，
  导出和运行都不完整；不要把“回退镜像”当成完整回滚。

---

## 2. 客户端示例

curl（注意 `PROPFIND` 必须带 `Depth`）：

```bash
BASE=https://pan.example.com/dav/alice
curl -fsS -u alice:'<密码>' -X PROPFIND -H 'Depth: 1' "$BASE/"      # 列目录（207）
curl -fsS -u alice:'<密码>' -X OPTIONS -i "$BASE/" | grep -i '^dav:'  # 看 DAV 头
curl -u alice:'<密码>' -T ./movie.mkv "$BASE/电影/movie.mkv"        # 上传
curl -u alice:'<密码>' -o movie.mkv "$BASE/电影/movie.mkv"          # 下载
```

rclone（`vendor = other` 就是通用 WebDAV）：

```bash
rclone config create pan webdav url=https://pan.example.com/dav/alice/ \
  vendor=other user=alice pass="$(rclone obscure '<密码>')"
rclone lsd pan:            # 列根目录
rclone copy ./photos pan:/照片 --progress
```

Infuse / 其它通用 WebDAV 客户端：协议选 **WebDAV**，地址填 `https://pan.example.com/dav/alice/`，
用户名、密码同上；不要选「WebDAV (HTTP)」或「安全 WebDAV (HTTPS)」以外的变体，
也不需要填端口（走 443）。

---

## 3. HTTPS 是硬要求

Basic Auth 的密码是可逆的 base64，**明文 HTTP 等于公开密码**。因此：

- 网关按 `X-Forwarded-Proto`（没有该头时按连接自身的 scheme）判定，**明文一律 `403`**：
  `WebDAV Basic Auth requires HTTPS (set WEBDAV_ALLOW_HTTP=1 to allow plain HTTP)`。
- 直连容器端口（`127.0.0.1:5278`）也算明文，所以「绕过 nginx」不会变成一条登录捷径。
- 80 端口的请求在 [`deploy/nginx-webdav-http.conf`](../deploy/nginx-webdav-http.conf) 里
  301 到 https，客户端的密码不会先发出去一次。
- 唯一例外是局域网调试：容器环境变量 `WEBDAV_ALLOW_HTTP=1`（compose 里默认 `0`）。
  只在私网、临时排障时打开；公网必须保持关闭。
- 认证失败有限流（默认每客户端地址 5 次 / 5 分钟，`WEBDAV_AUTH_MAX_FAILURES` 可调），
  超限回 `429` + `Retry-After`。所以密码填错时不要拿脚本猛试。

### 发布地址：`WEBDAV_BIND`（默认回环）

`docker-compose.yaml` 里的端口写法是
`"${WEBDAV_BIND:-127.0.0.1}:${WEBDAV_PORT:-5278}:8080"`：

| 部署形态 | 设置 |
|---|---|
| 边缘 nginx 与网关在**同一台**机器（默认、推荐） | 什么都不改，发布在 `127.0.0.1:5278` |
| 边缘 nginx 在另一台机器 | 在 `.env` 里写 `WEBDAV_BIND=<本机私网地址>`：例如 nginx 在 `10.0.0.3`、网关（NAS）在 `10.0.0.2` → `WEBDAV_BIND=10.0.0.2`，同时把 nginx 的 `proxy_pass` 指向 `http://10.0.0.2:5278/` |

两条硬规则：

- 只填**私网**地址；**不要**填 `0.0.0.0`，也不要把 5278 映射到公网。网关自己做 Basic Auth，
  密码只是可逆的 base64，公网明文或直连暴露等于公开密码。
- 改回默认只要删掉这一行（compose 会回落到 `127.0.0.1`）。`WEBDAV_ALLOW_HTTP` 与它无关，
  保持默认 `0`：跨机器也一样是 https 到 nginx。

---

## 4. PROPFIND 只接受 Depth 0 或 1

`Depth: infinity` 会让服务端递归整块网盘，代价是几千次适配器调用，所以直接拒绝：

- 接受：`Depth: 0`（只问资源本身）、`Depth: 1`（资源 + 直接成员）。
- 拒绝：`Depth: infinity`，以及**不带 `Depth` 头**（RFC 4918 §9.1 规定缺省等于 `infinity`）
  → `403` + `<D:propfind-finite-depth/>`。
- 后果：`ls -R`、`rclone copy --fast-list` 这类想一次性递归列全树的客户端会被拒；
  用逐目录列举（rclone 默认逐层、Infuse 逐层）即可。
- `DELETE` 集合时 `Depth: infinity`（或缺省）是允许的：那是删除，不是遍历。

`PROPPATCH` 只接受 `Depth: 0`；其它值 `400`。

---

## 5. 已知协议偏差：`COPY` / `MOVE` 回 `204`

RFC 4918 说复制/移动到**新**目标应回 `201 Created`；这个网关对 `COPY` 和 `MOVE` 一律回
**`204 No Content`**，新建与覆盖都一样。原因在 WsgiDAV 4.4：`_copy_or_move` 在 provider 自己
处理复制/移动时写死了 `HTTP_NO_CONTENT`，算出来的 `success_code` 没用上（我们的 provider 正是自己处理）。

- 204 只在 provider 处理成功后才回：`webdav/tests/test_middleware.py` 的 `GatewayStackTest` 断言 MOVE 之后核心收到改名
  （源 `/hello.txt` 变成 `/hi.txt`）、COPY 之后核心收到复制；失败回 4xx/5xx，不会伪装成 204。
- rclone、Finder、Windows 资源管理器、Infuse 都接受 `201` 和 `204`；自己写脚本请按「2xx = 成功」判断，
  不要只认 `201`。烟测脚本对这两步同时接受 `201` 与 `204`，其它状态才算失败。
- 若要严格 `201`，需要包一层 WsgiDAV 或打补丁；当前不做（没有客户端因此出错）。
- 其余与 RFC 一致：`PUT` 新建 `201`、`MKCOL` `201`、`DELETE` `204`、`LOCK` `200` + `Lock-Token`
  （锁只存在容器内存里，见 §7）。

---

## 6. 磁盘与生命周期

| 方向 | 落点 | 什么时候消失 |
|---|---|---|
| 上传（`PUT`） | 容器写 `/data/tmp/webdav/<uuid>`（容器内 `/spool/webdav`，宿主 `data/tmp/webdav`），fsync 后交给核心 → 适配器上传 | 上传结束（成功或失败）立即删 |
| 下载（`GET`） | 核心先把整份文件抓到 `<DOWNLOADS_HOST_PATH>/.webdav/`（容器内 `/downloads/.webdav`），再把路径交给容器 | 响应结束时（`close()` 删掉本机副本）；若是没人关闭的句柄，最多 **1 小时** 后由 `FETCH_TTL` 定时器**只删路径**（不清算仍在读的句柄） |
| 崩溃残留 | 上面两个目录里比 24 小时还旧的临时文件 | 核心**启动时**扫一遍删掉（不在请求路径上跑） |

注意几点：

- `/downloads` 对其余部分是**只读**的，只有 `.webdav` 子树可写，`install-nas.sh` 会建这个目录并交给 `1002:10`。
- 上传下载都**要经过核心与适配器**，所以在 `GET` 时首字节要等适配器把整份文件抓完；
  网盘 → NAS 的那一段由 `downloader` 承担，WebDAV 只是一种「远程挂载」的入口。
- 一次传输等多久看**进度**，不看总时长：适配器连续 **10 分钟**没有报告新的字节数才判失败（`504`）；
  一直在传的大文件最多等 **6 小时**（`WEBDAV_TRANSFER_TIMEOUT_MS` 可调，写在 `.env` 里、app 容器经
  `env_file` 读到；合法范围 1 分钟 ~ 48 小时，
  超范围会被夹到范围内而不是变成「永不等」；`webdav` 容器的 `DAV_CORE_TIMEOUT` 在
  `docker-compose.yaml` 里固定为 `25200`（7 小时，高于 6 小时硬上限，否则容器这一侧会先超时；
  要越过 7 小时必须同时改这一项，改完必须重新部署）。超时那一刻适配器**仍在报告进度**时，临时文件/半成品
  **不会被删**（删了就把正在写的那一端弄坏），留给启动时的 24 小时清扫。
- 单个 `PUT` 的正文上限是 `DAV_MAX_UPLOAD_BYTES`（compose 默认 `2147483648` = 2 GiB，与核心的
  `UPLOAD_MAX_BYTES` 一致，可在 `.env` 里覆盖）；
  声明 `Content-Length` 超限直接 `413`，分块上传（没有声明长度）按实际写入字节数在写入过程中 `413`。
  被拒绝的请求不留临时文件。

---

## 7. 网盘自身的限制

| 现象 | 真实原因 | 怎么处理 |
|---|---|---|
| 删除返回 `403`，正文只有一句「该操作需要百度人工安全校验（短信验证码）」 | 百度删除（`/api/filemanager?opera=delete`）要求人工安全校验：errno 132 + authwidget，网盘侧给的消息就是这一句 | 到后台 `/files` 对同一路径重做这个操作，点出现的「去验证」完成短信校验，再回客户端重试；这不是网关 bug |
| 百度删除「成功」但在根目录还能看到 | 百度删除进**回收站**，可恢复 | 需要真删要走回收站彻底删除（`own.recycle`） |
| 夸克删除先确认 | 夸克是否提供回收站/历史版本以适配器 manifest 的 `own.recycle` / `own.revision` 能力为准，页面会按能力开关显示入口 | 客户端上先确认，再删 |
| `423 Locked` | 同一路径被另一客户端加了锁 | 解锁或等超时；锁只存在容器内存里，重启即清空 |
| 上传大文件很慢 | 每次 `PUT` 都是一次适配器上传 | 正常现象，看适配器日志确认进度 |
| `504` | 传输超时：适配器连续 10 分钟没有新字节，或超过 6 小时硬上限 | 多为网盘限速或网络中断；等一会重试。适配器仍在报告进度时核心**不删**半成品文件，启动时的清扫会处理 |
| `507` | 网盘配额不足；或者目录项超过列举上限（30 页 × 200 = 6000 项，见 §8） | 配额问题清配额；目录太大就在网盘侧拆成子目录，网关**不会**返回不完整的 207 |

关于上面那条 403，三个容易误解的点：

- **DAV 响应里没有 `SECURITY_VERIFICATION` 这个码。** 那是核心与页面层的错误码
  （`src/web/routes/dav-internal.mjs` 把适配器的码映射成 HTTP 403）；容器只把 `message` 转给 WsgiDAV，
  渲染成一张 HTML 错误页，所以客户端能看到的只有那句中文。
- **DAV 响应里也没有 `verify_url`。** 核心把一次性链接放在 `error.detail.verify_url` 里，但
  `webdav/pan_provider.py` 的 `CoreError` 只保留 status / code / message，`_dav_error` 也只转发 message，
  链接到不了客户端。能看到这个链接的只有后台 `/files`（「去验证」按钮）、订阅页的失败提示，
  以及 MCP 返回里的 `verifyUrl` 字段。
- **烟测脚本按这句中文（含「人工安全校验」）识别这类失败**，报成 provider 限制，但结论仍是失败。

`PROPPATCH` 的死属性与 `LOCK` 的锁**只存在 webdav 容器的内存里**（WsgiDAV 4.4 默认
`lock_storage: True` → `LockStorageDict`、`property_manager: True` → 内存 `PropertyManager`），
不写到网盘，也不跨重启。需要跨设备可靠的锁/属性时不要依赖这里。

---

## 8. 性能与缓存

- **目录列表缓存 10 秒**：每个目录一份（键是路径），最多 512 条记录、每次列举最多 30 页 × 200 条。
  目录项超过 6000 项时不会「截断后返回 207」：核心回 `507 LIST_TOO_LARGE`，容器把 `507` 交给客户端，
  因为截断的列表对同步客户端看起来就是「后面的都被删了」，它会照此传播删除。
  一个目录面板打开时的并发 `PROPFIND` 会被合并；`mkdir`/`put`/`delete`/`move`/`copy` 之后，
  受影响目录的缓存立即失效，所以「刚上传完看不到」不会超过一次写操作。
- **文件属性缓存**：文件大小/修改时间查询先走列表缓存，未命中再回退父目录列表（同样 10 秒）。
- **还没有直链/流式优化**：`GET` 不做 302 到网盘直链，也不做边下边播；首字节 = 适配器下载完成的时间。
  Infuse 这类播放器会因此起播慢、拖进度条也会重新走一次完整下载（Range 只是在已抓到的本机文件上切片）。
  这是已知限制，不是配置项。
- 反向代理侧：`proxy_request_buffering off`、`proxy_buffering off`、`client_max_body_size 0`、
  `proxy_read_timeout 21600s` / `proxy_send_timeout 21600s`——这两个值必须覆盖核心的 6 小时硬上限
  （21600 秒），比它短就会由 nginx 先掐断一次合法的大文件传输；`proxy_connect_timeout` 保持 30 秒。
  卡住的传输由核心在「10 分钟无进展」时判失败，不靠 nginx 超时。

---

## 9. 页面暂不显示 `lastUsed` / `enabled`

`webdav_credentials` 表里有 `enabled` 与 `last_used_at` 两列，但：

- `/webdav` 页面**不展示**它们，也没有「停用」开关；
- 目前**没有任何认证路径写入 `last_used_at`**（每次请求都写一次会把审计/数据库变成热点）。

这是控制器裁决的延后项（deferred），不是漏做：需要「停用而不删密码」时再补一个字段语义与写入点。
在那之前，唯一的开关是「吊销」（删行）或「只读」。

---

## 10. 审计

WebDAV 的写操作会落到 `audit_log`，动作名以 `webdav.` 开头：

| 动作 | 触发 |
|---|---|
| `webdav.credential.create` / `.rotate` / `.revoke` / `.reveal` | 后台 `/webdav` 建/轮换/吊销凭据，或点「查看密码」 |
| `webdav.put` | `PUT` 上传（记路径与字节数） |
| `webdav.mkdir` | `MKCOL` |
| `webdav.delete` | `DELETE` |
| `webdav.move` / `webdav.copy` | `MOVE` / `COPY`（记目标路径） |

不记录的东西：密码、`Authorization` 头、文件内容、spool 临时文件名、适配器令牌。
`PROPFIND`/`GET`/`HEAD`/`OPTIONS`/`LOCK` 这类读操作与协议内务不写审计；
唯一例外是管理员主动「查看密码」，写 `webdav.credential.reveal`，payload 只有凭据 id 与用户名。

---

## 11. 烟测脚本

`app/core/scripts/webdav-smoke.mjs`（零依赖，Node 24）跑一遍方法矩阵，用真实凭据但**只动自己建的目录**：

```bash
WEBDAV_URL=https://pan.example.com/dav/alice/ \
WEBDAV_USER=alice WEBDAV_PASS='<密码>' \
node app/core/scripts/webdav-smoke.mjs
```

- 步骤：`OPTIONS`（看 `DAV` 头）→ `PROPFIND` Depth 0 / 1 / 缺省（应 `403`）→ `MKCOL` →
  `PUT` 1 MiB → `HEAD` → `GET`（sha256 比对）→ Range `GET`（`206`，忽略 Range 的服务器会明确写
  `200 fallback`）→ `COPY` / `MOVE`（`201` 或 `204` 都算成功，见 §5）→ `PROPPATCH`（死属性写回读）→ `LOCK`/`UNLOCK`
  （解析 `Lock-Token`）→ `DELETE`。
- 测试目录是凭据根下的 `smoke-<时间戳>-<随机>/`，`finally` 里删；`--keep` 可保留现场。
- 网盘拒绝的操作（例如百度删除要短信校验）按**失败**逐行报出，不静默通过；退出码 `1`。
- 缺环境变量、`WEBDAV_URL` 内嵌凭据、纯 http 却没开 `WEBDAV_ALLOW_HTTP=1` → 退出码 `2`。
- 密码只用来拼 Basic 头；不打印密码，也不打印 `Authorization` / `Lock-Token`。
- 输出一行一步（方法、状态、短说明），不出 XML，适合在手机上看。
