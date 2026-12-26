# 网盘调度器 · UI 原型

这是 **pan-scheduler**（百度 + 夸克多网盘调度）Web 管理端的高保真静态重设计原型。视觉与交互沿用项目设计规范：

- 4px 栅格 · 间距 4/8/12/16/24/32
- 字号只用 **13 / 14 / 16 / 20**，字重只用 **400 / 600**；**禁止 serif**（UI 仅 sans-serif，代码仅 monospace）
- 页头 / 侧栏品牌条 / 抽屉头：**52px**
- `data-theme` 深浅两套 token（accent / amber / danger）
- Linear 式密度；桌面左侧栏，≤720px 底栏 + 卡片 + 底抽屉
- 行点击开右抽屉（桌面）/ 底 sheet（移动）；⋯ 菜单承载行操作
- 危险操作：实心主按钮 / 描边 / 危险描边 → 确认框；删除需 **type-to-confirm**
- Toast 反馈；中文文案；技术 key 仅出现在 mono 次要文字
- Hash 路由 `#/...`；单文件 `index.html`；无 Vue/React/构建/外链 CDN
- 全部 mock 数据；`?dev=1` 提供主题 / 空状态等辅助

> **仅作设计参考，未接入服务端。** 不要把原型里的 Cookie / 令牌前缀当成真实密钥。

## 怎么打开

```bash
# 直接用浏览器打开（推荐）
xdg-open docs/ui-proto/index.html
# 或任意静态服务器
python3 -m http.server -d docs/ui-proto 8765
```

窗口宽度 ≤ 720px 时自动切到移动端布局。深浅色：侧栏 / 设置中的主题按钮，或快捷键 `t`。

重新拼接单文件：

```bash
cd docs/ui-proto
cat src/1-head.html src/2-css.html src/3-body.html src/4-data.js src/5-render.js src/6-app.js > index.html
```

## 路由表

| Hash | 完成度 | 说明 |
| --- | --- | --- |
| `#/login` | 可交互 | 管理密码登录卡（原型任意非空密码） |
| `#/overview` | 可交互 | 账号/订阅/下载/中转指标、服务商健康、最近运行 |
| `#/runs` | 可交互 | 运行历史；行开抽屉 |
| `#/downloads` | 可交互 | 队列 + 进度条；后台模拟轮询推进 `running` 任务 |
| `#/relays` | stub+ | 中转路由列表；可「立即执行」并模拟进度 |
| `#/files` | 可交互 | 账号选择 + 路径面包屑 + 目录表/卡；进入文件夹 |
| `#/shares` | stub+ | 分享列表 + 抽屉；可复制链接 |
| `#/recycle` | stub+ | 回收站；夸克 capability-disabled 横幅 |
| `#/subscriptions` | 可交互 | 筛选/搜索/⋯菜单；抽屉内运行/暂停/删除 |
| `#/subscriptions/new` | 可交互 | 整页创建表单（cron / 模式 / 来源 / 目标） |
| `#/accounts` | 可交互 | 列表 + 抽屉（配额、检查、删除 type-to-confirm） |
| `#/providers` | stub+ | 服务商卡片 + 能力开关只读展示 + 检查 |
| `#/tokens` | stub+ | MCP/API 令牌；新建时弹明文一次 |
| `#/settings` | stub | 主题 + 关于占位 |

深链示例：`#/subscriptions/sub_01`、`#/accounts/acc_bd_01`、`#/downloads/dl_01`。

### Dev 参数（需 `?dev=1`）

| 参数 | 作用 |
| --- | --- |
| `theme=light\|dark` | 强制主题 |
| `empty=<route>` | 指定路由显示空状态 |
| `lock=1` | 登录页锁定态 |
| `kbd=1` | 启动时打开快捷键面板 |
| `account=<id>` | 文件页初始账号 |

例：`index.html?dev=1&theme=light#/overview`

## 信息架构（相对现网 SSR 的改动）

现网扁平导航（概览 / 文件 / 分享 / 回收站 / 订阅 / 账号 / 服务商 / 下载 / 中转 / 运行 / 令牌）重排为四组：

1. **工作台** — 概览、运行、下载、中转（调度执行面）
2. **网盘** — 文件、分享、回收站（按服务商能力显示 disabled）
3. **订阅与账号** — 订阅、账号、服务商
4. **系统** — 令牌、设置（stub）

全局：顶栏 **账号/服务商上下文切换**、退出、产品名「网盘调度器」。

### 有意差异（相对现网 Element Plus / Vue SSR）

| 点 | 现网倾向 | 原型 |
| --- | --- | --- |
| 视觉 | Element Plus 组件密度 | Admin/Message 设计体系，更紧、无 EP 皮肤 |
| 导航 | 单层列表 | 分组侧栏 + 移动底栏五键 |
| 详情 | 多为整页或 Modal | 行 → 右抽屉 / 底 sheet；删除二次确认 |
| 新建订阅 | 视实现而定 | 独立 `#/subscriptions/new` 整页 |
| 能力缺失 | 常隐藏入口或报错 | 保留入口 + `capability-disabled` 横幅（如夸克回收站） |
| 主题 | 视实现而定 | `data-theme` + `t` 快捷键，与 Admin 一致 |

## 目录

| 路径 | 说明 |
| --- | --- |
| `index.html` | 可离线打开的单文件（= `src/` 六段拼接） |
| `src/1-head.html` | `<head>` + 全部 CSS token / 布局 |
| `src/2-css.html` | `</style></head>` 闭合 |
| `src/3-body.html` | SVG 图标 sprite + 外壳节点 |
| `src/4-data.js` | Mock：服务商/账号/订阅/文件树/下载/中转/运行/令牌 |
| `src/5-render.js` | 各页与共享渲染助手 |
| `src/6-app.js` | 路由、抽屉、菜单、确认框、快捷键、下载模拟、dev 参数 |
| `screenshots/` | 可选截图（未强制） |

## 从 Admin 借了什么 / 产品自有什么

**借用（刻意 1:1）：** token 色板与命名、52px 顶栏、侧栏 `ni` / `sec-h`、表格+移动 `mcards`、抽屉/scrim/modal/menu/toast、危险区与 type-to-confirm、hash 路由与 `?dev=1` 约定、快捷键 `g …` / `t` / `?`。

**产品自有：** 四组 IA、账号上下文切换、传输模式（原生/中转/自动）、分享→订阅→中转→NAS 下载链路、服务商 capability、文件面包屑浏览器、下载进度模拟轮询、夸克/百度 provider pill。

## 待决问题

1. **上下文切换粒度**：顶栏是「账号」还是「服务商→账号」两级？原型为扁平账号列表 +「全部」。
2. **订阅编辑**：整页 vs 抽屉 —— 原型新建用整页、查看用抽屉；是否统一？
3. **夸克回收站**：永久 hidden 还是始终显示 disabled 说明？原型选后者。
4. **MCP 令牌 scopes** 最终枚举需与服务端对齐（现为 read / subscribe / download / admin）。
5. **现网 SSR 字段名** 未做逐字段对照表；落地前应用真实 `src/web` 模型再扫一遍 parity。
