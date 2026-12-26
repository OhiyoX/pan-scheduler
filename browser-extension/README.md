# 网盘调度器 Cookie 助手（Chrome/Edge）

从本机已登录的百度网盘/夸克网盘读取 Cookie，复制到剪贴板，或直接填入
pan-scheduler 的 `/accounts` 表单（只填入，不自动提交）。

## 安装

1. 打开 `chrome://extensions`（Edge 为 `edge://extensions`）。
2. 开启「开发者模式」。
3. 选择「加载已解压的扩展程序」，指向本目录 `browser-extension/`。

## 使用

1. 在同一浏览器登录 `pan.baidu.com` / `pan.quark.cn`。
2. 点击扩展图标，设置调度器地址（默认 `http://localhost:5277`）和账号名
   （默认 `main`）。
3. 「复制 Cookie」：把 Cookie 字符串复制到剪贴板，可粘贴到账号表单或
   `account-bootstrap`。
4. 「填入账号页」：打开调度器的 `/accounts`，选择服务商、填入账号名与 Cookie，
   **由你在页面确认后提交**。

只读取 adapter 需要的 Cookie 名（百度 `BDUSS` 等，夸克 `__puus` 等），按
`pan.*` 主机优先去重，并跳过已过期项。

## 权限说明

- `cookies` + 百度/夸克域名：读取登录态。
- `tabs`、`scripting`：打开并填入 `/accounts`。
- `storage`：保存调度器地址与账号名。
- `clipboardWrite`：复制 Cookie。
- 自定义调度器地址首次使用时请求该 origin 的访问权限。

Cookie 只在浏览器与调度器页面之间传递；扩展没有任何外部服务端，不发送到
第三方。填入后请自行确认再提交。
