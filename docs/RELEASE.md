# 发版规则

**一句话**：每个版本都必须能自己说出「我是哪个版本、哪次提交、什么时候构建、什么时候部署」，并且静态资源靠 URL 里的事实换新——而不是靠谁记得按 Ctrl+Shift+R。

## 1. 版本号

- `package.json` 的 `version` 就是发版号，发一次升一次：修 bug = patch，新功能 = minor，破坏性 = major。
- 页脚、登录页、`/settings`、`/version` 都读同一个值，不另抄一份。
- MR/部署消息里写 `vX.Y.Z`，不要只写「新版本」。

## 2. 提交哈希与构建时间

- `deploy/install-nas.sh` 每次部署把 `RELEASE_COMMIT`（默认当时检出的
  `git rev-parse HEAD`，可由同名环境变量覆盖）与 `RELEASE_BUILD_TIME`（默认当时的毫秒时间戳，
  可由 `RELEASE_BUILT_AT` 覆盖）写进远端 `.env`。
- `docker-compose.yaml` 的 `app` 服务在 `environment` 里把它们映射为运行时环境变量
  `GIT_COMMIT` 与 `BUILD_TIME_MS`，由只读挂载的 `app/core/src/build-info.mjs` 读取。
  镜像构建不传提交或时间，Dockerfile 也没有 `ARG`。
- 缺 `GIT_COMMIT` 时回落到检出目录的 `git rev-parse HEAD`（本地/预览）；都没有就写 `unknown`——
  **不编一个短 hash 冒充**。

## 3. 发布时间 vs 部署时间

两个不同的时刻，都要有：

| 名字 | 来源 | 含义 |
| --- | --- | --- |
| 发布时间（构建） | 部署脚本写入 `.env` 的 `RELEASE_BUILD_TIME`，经 compose 成为运行时 `BUILD_TIME_MS`（毫秒时间戳） | 这份产物是什么时候打出来的 |
| 部署时间 | 应用启动时记录（`deployedAt`） | 当前进程是什么时候起来的 |

缺 `BUILD_TIME_MS` 时界面写「未标注」，不显示伪造日期。

## 4. 必须破坏缓存

- 页面里所有静态资源都走 `assetUrl()`（`src/build-info.mjs`）：`/assets/app.css?v=<sha256 前 10 位>`，哈希取自**实际要发送的字节**。
- 带 `?v=` 的响应：`cache-control: public, max-age=31536000, immutable`；手工输入的裸 `/assets/app.css` 仍是 `no-cache`。
- 后果：新构建 = 新 URL，新 URL 一定被重新下载。**发版后不需要任何人手动强刷**；谁还需要强刷，说明资源链路上有没带哈希的东西，按 bug 处理。
- 修改 `app.css` / `app.js` 后，`assetCss` / `assetJs` 必须变化——这是 `test/integration/release-identity.test.mjs` 钉住的。

## 5. 部署消息必须写这四项

```
版本：v2.1.0
提交：3a84ee2b0c9d…（全 hash）
发布时间：2026-11-01 20:40 +08:00
部署时间：2026-11-01 20:42 +08:00
```

## 6. 任何人 10 秒内能自查

```bash
curl -s https://pan.example.com/version
```

```json
{
  "version": "2.1.0",
  "commit": "3a84ee2b0c9d…",
  "buildTime": 1793536000000,
  "deployedAt": 1793536920000,
  "assetCss": "573f114f4c",
  "assetJs": "a91b0c77de"
}
```

验收口径：

1. `/version` 的 `commit` == 部署消息里声明的 commit；
2. 页面 HTML 里 `<link href="/assets/app.css?v=…">` 的哈希 == `assetCss`（`app.js` 同理）；
3. 浏览器里打开的是哪个版本，页脚「v2.1.0 · 3a84ee2」和 `/version` 一致。

## 7. 界面上的落点

- 页脚：`v<版本> · <短提交>`，鼠标悬停给出版本、全 hash、构建时间、部署时间。
- 登录页左下角：同上（没登录也能看出这是哪一版）。
- `/settings` → 关于：版本、全 hash、构建时间、部署时间四行。
- `/version`：机器可读的同一份事实，公开、`no-store`（部署脚本和告警用它，不需要登录）。
