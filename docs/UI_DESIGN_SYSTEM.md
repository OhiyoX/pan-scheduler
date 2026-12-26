# 网盘调度器 UX/UI 设计系统

| 字段 | 值 |
| --- | --- |
| 标题 | 网盘调度器 UX/UI 设计系统 |
| 产品 | **网盘调度器**（代码名 `pan-scheduler`） |
| 日期 | 2026-10-31（2026-12-24 视觉焕新；2026-12-25 Clean Slate 色板、移动顶栏、底 sheet 拖拽把手与长文本换行；移动端触控/工具条/搜索历史/唤醒层级修订；2026-12-26 表格行焦点与固定列高亮修正及过渡统一） |
| 状态 | **已批准硬约束** |
| 绑定效力 | HARD CONSTRAINTS：偏离必须写显式「例外」（原因 + 范围）；Agent / PR 默认以本文验收 |
| 相关路径 | 实现 `app/core/src/web`（Node 24 SSR + vanilla JS）；界面截图 `docs/media/`；历史结构原型 `docs/ui-proto/` |
| 本文路径 | `docs/UI_DESIGN_SYSTEM.md` |

本文是 pan-scheduler Web 管理端的 UX/UI **硬合同**。你实现、评审、改原型时，以本文为验收默认依据。

---

## 1. 效力与真源

### 1.1 冲突时谁赢

| 冲突类型 | 赢家 | 说明 |
| --- | --- | --- |
| 色板 / 字号 / 字重 / 间距 / 52px 顶栏 / 组件解剖 / IA 分组 / 抽屉与表单分流 / 文案用词 | **本文** | 视觉与交互硬约束 |
| 安全、CSRF、鉴权、凭据存储、审计、路径穿越、adapter 契约、数据模型 | **接口与架构文档** `docs/api-http.md`、`docs/api-mcp.md`、`docs/api-adapter.md` | 安全与数据优先 |
| 静态高保真外观与页面结构 | **`docs/ui-proto/`** | 历史结构参考；2026-12-24 后颜色/圆角/阴影/动效以本文 §4 为准 |
| 原型 README 与本文已冻结决策不一致 | **本文** | README「待决」已由用户批准冻结；见 §1.3 |

安全要求与视觉/IA 冲突时：架构赢，但你必须在 PR 里登记「例外」，说明安全原因与 UI 替代方案（例如禁用写入而不是静默隐藏）。

### 1.2 如何登记「例外」

偏离本文任何 MUST / 必须 / 禁止 规则时，你必须在 PR 描述中增加一节：

```text
## UI 设计系统例外
- 规则：§x.y / 「原文摘要」
- 范围：文件或路由列表
- 原因：一句话
- 替代：用户看到什么、如何恢复合规
```

无「例外」节的偏离视为验收失败。临时调试开关不算例外；合入前必须移除。

### 1.2.1 现役例外登记簿

以下偏离已获准并保持有效；新增条目必须写清「规则 / 范围 / 原因 / 替代」，关闭时移入 §1.2.2。

| 规则 | 范围 | 原因 | 替代 |
| --- | --- | --- | --- |
| §3.5 `subscriptions/:id` → 抽屉；§4 详情分列为抽屉 | `src/web/views/subscriptions.mjs` 详情路由 `/subscriptions/:id` | 用户明确要求整页 tab：内容浏览（目录、面包屑、当前目录内筛选）塞不进 560px 抽屉 | 仍是「列表 → 详情」同一 IA；详情为整页三 tab（文件 / 设置 / 原生订阅），默认「文件」，客户端翻页并同步 `?tab=`，三面板均服务端渲染、无 JS 也能读全 |

### 1.2.2 已关闭的例外

- **§10.11 服务商延迟 / 检查**：已由 `POST /api/v1/providers/:provider/check` 提供真实 `latencyMs`，卡片显示「延迟」与「版本 vN」。
- **§10.10 账号检查 / 重新登录**：已由 `POST /api/v1/accounts/:id/check` 提供；失败置 `auth_error`、抽屉切换到「重新登录（更新 Cookie）」，「重新登录」复用扫码 / 更新 Cookie 抽屉。
- **§7.6 移动端系统返回关闭 sheet**：抽屉持有自己的历史条目，`popstate` 关闭；深链先落基线条目再 push。

### 1.3 与原型、架构的关系

- **视觉 token** 经 2026-12-24「深流仪表盘（Deep Current）」焕新，2026-12-25 按用户反馈调整为 **Clean Slate** 色板：浅色回到干净白（`#f7f7f8` 画布/侧栏、`#ffffff` 卡片、`#f4f4f5` 输入），深色用中性石墨（`#101318` / `#14171d`），冰蓝只作信号色，选中态恢复中性不染蓝。双主题色板、圆角/阴影/动效 token 以本文 §4 为准；旧 `ui-proto` 色板仅作历史参考。产品信息架构与业务流是 pan-scheduler 自有的。
- **`docs/ui-proto/`** 是静态高保真历史结构参考。原型使用 hash 路由 `#/...` 仅作设计参考；色板与圆角以本文新 token 为准。**禁止**把 `docs/ui-proto/index.html` 当作生产 UI 对外提供。
- **生产实现**目标：Node 24 SSR + vanilla JS，位于 `src/web`。Shell **禁止**引入 Vue / React / Element Plus 等组件库皮肤，**禁止**依赖 CDN 字体完成首屏。生产路由使用 SSR 规范 URL；路由**名称**与本文稳定对齐，具体 path 映射在接线时与 `src/web` 对齐（见 §3.5 接线检查）。
- 架构文档中「夸克不显示回收站」指 **不得调用**未声明的 recycle API。UI 侧已冻结为：**导航入口保留 + capability-disabled 横幅**（见 §2、§8）。两者不冲突：门禁在调用层，诚实在展示层。

### 1.4 已冻结决策（禁止再当 TBD）

以下四项已获用户批准，本文与实现必须遵守：

1. 顶栏 **账号上下文切换**：扁平账号列表 + **全部**（禁止服务商→账号两级菜单）。
2. **新建订阅**：整页 `#/subscriptions/new`（生产等价 SSR 路径）。**查看 / 编辑详情**：桌面右抽屉、移动底 sheet。
3. **缺失能力**：导航入口保持可见，页面内显示 capability-disabled 横幅与中文说明。禁止永久隐藏入口。
4. **令牌 scopes** 与当前服务端意图对齐：`read` / `subscribe` / `download` / `admin`。接线时必须对照 live 服务端枚举做核对（§13 接线检查），但设计侧不再开放第四套命名。

---

## 2. 产品原则

下列原则是约束，不是口号。违反即验收失败。

### 2.1 密度（Linear 式）

你必须保持高信息密度：默认控件高 `--item`（32px）、页头 52px、字号刻度仅 13/14/16/20。禁止为「呼吸感」扩大字号或把行高做成松散消费级布局。

### 2.2 中文为主文案

界面主文案必须是中文。技术 id、路径、错误码、token 前缀用 `mono` 次要文字。禁止把英文 key 当作唯一可读标签（例如只显示 `AUTH_EXPIRED` 而无中文主句）。

### 2.3 能力门禁只来自服务端 manifest

你必须通过核心计算的 `can(provider, capability)`（或等价 API）决定可写操作是否可用。禁止在前端按服务商名称硬编码「夸克没有 X」以外的发明能力。展示层可以对已知缺失给出说明文案，但门禁真源仍是 manifest。

### 2.4 危险操作可审计且需确认

删除配置、撤销令牌、取消分享、清空回收站、删除账号等破坏性操作必须：

1. 先经确认模态（需要 type-to-confirm 的见 §7）；
2. 由服务端执行并写入审计；
3. 禁止仅用 `window.confirm` 或纯前端假成功。

### 2.5 渐进增强

SSR 提供的核心管理任务在无 JS 时仍须可达（登录、列表只读、关键表单 POST，以接线阶段实际 SSR 覆盖为准）。JS 增强抽屉、toast、快捷键、轮询进度。禁止把唯一写路径做成「仅客户端 fetch 且无 SSR 回退」而不在验收中标注范围。

### 2.6 状态诚实

- 不可用 ≠ 0。指标缺失显示 **不可用** 或 **—**，禁止填假 `0`。
- 未知 ≠ 正常。健康未检、adapter down、Cookie 过期必须用警告/失败状态，禁止绿点装好。
- 能力不支持 ≠ 空列表装成「没有数据」。用横幅说明原因。

### 2.7 单一活动导航

同一时刻侧栏 / 底栏只有一个主导航项为 `.on`。详情抽屉打开时，列表路由仍为活动项。

### 2.8 密钥只展示一次

新建 MCP/API 令牌后，明文只在模态中展示一次，提供复制。刷新、返回列表、再次打开详情都禁止恢复明文。只展示 `prefix` 与状态。

### 2.9 禁止假可点的「计划中」按钮

`.fut` / 计划能力可以标注，但必须一眼可辨为非活动，且可隐藏（`body.nofut`）。禁止上线后仍发起假 POST 或看起来像主 CTA 的占位按钮。

### 2.10 一个称呼

全文与产品内对同一概念只用一个中文名（见 §9 命名表）。禁止同页混用「任务/作业/运行」指同一实体而不加限定。

---

## 3. 信息架构

### 3.1 产品名与品牌

| 用途 | 文案 |
| --- | --- |
| 产品全名 | **网盘调度器** |
| 侧栏短标记 | `pan`（小写，次要色） |
| 文档/仓库名 | `pan-scheduler` |

侧栏品牌条结构：logo + **网盘调度器** + `pan`。高度 `--hh`（52px）。

### 3.2 四组导航（必须恰好这四组）

1. **工作台**：概览、运行、下载、中转  
2. **网盘**：文件、分享、回收站  
3. **订阅与账号**：订阅、账号、服务商  
4. **系统**：令牌、设置  

组标题用 `.sec-h`（13px、`--tx3`）。导航项 `.ni` 高 32px；当前项 `.on`。计数角标可选（进行中下载、活跃订阅等），用 tabular 数字、`--tx3`。

### 3.3 顶栏：账号上下文切换

- 控件：`.ctx-switch`，高 28px。
- 菜单内容：**全部** + 扁平账号列表（展示 `服务商短名 · 账号名`）。
- **禁止**服务商→账号两级展开。
- 上下文过滤文件浏览器及「与账号相关的列表」；**不**取代页面内必须显式选账号的控件（例如文件页的账号选择、新建订阅的源/目标账号）。
- 无选中账号时标签为 **全部账号**。

### 3.4 移动端（≤720px）

- 隐藏侧栏。
- 底栏 `.mnav` 五键，顺序固定：**概览** / **下载** / **文件** / **订阅** / **更多**。
- **更多** 打开完整导航菜单（含全部路由）+ 主题切换 + 退出登录。
- 当前路由不在前四键时，**更多** 为 `.on`。
- 选中项文字 `--tx`、图标 `--accent-tx`（与侧栏选中一致）；压按项背景 `--hover`、图标轻缩（`no-preference` 下）；图标与背景状态用 `--dur-1` 过渡。

### 3.5 路由表（设计名稳定）

| 设计路由名 | 原型 hash（仅参考） | 页面类型 | 深链详情 |
| --- | --- | --- | --- |
| `login` | `#/login` | 整页登录卡 | — |
| `overview` | `#/overview` | 整页 | — |
| `runs` | `#/runs` | 列表 | `runs/:id` → 抽屉 |
| `downloads` | `#/downloads` | 列表 | `downloads/:id` → 抽屉 |
| `relays` | `#/relays` | 列表 | `relays/:id` → 抽屉 |
| `files` | `#/files` | 浏览器 | 路径状态在页内 |
| `shares` | `#/shares` | 列表 | `shares/:id` → 抽屉 |
| `recycle` | `#/recycle` | 列表 | — |
| `subscriptions` | `#/subscriptions` | 列表 | `subscriptions/:id` → **整页 tab**（例外，见 §1.2.1） |
| `subscriptions/new` | `#/subscriptions/new` | **整页表单** | 禁止改回抽屉 |
| `accounts` | `#/accounts` | 列表 | `accounts/:id` → 抽屉 |
| `providers` | `#/providers` | 卡片/列表 | — |
| `tokens` | `#/tokens` | 列表 | `tokens/:id` → 抽屉 |
| `settings` | `#/settings` | 整页 | — |

**接线检查（非设计 TBD）：** 生产 SSR 的具体 path（例如 `/app/subscriptions` vs `/subscriptions`）与本文路由名的映射表在 `src/web` 接线时补齐。映射不得改变上表「整页 vs 抽屉」分流与中文导航名。

原型 hash 路由器不是运行时。生产必须使用 SSR 规范 URL；深链打开详情时：若落在对应列表路由，则打开抽屉/sheet 并高亮行。

### 3.6 键盘导航快捷键（`g` 前缀）

| 序列 | 目标 |
| --- | --- |
| `g` `o` | 概览 |
| `g` `r` | 运行 |
| `g` `d` | 下载 |
| `g` `y` | 中转 |
| `g` `f` | 文件 |
| `g` `h` | 分享 |
| `g` `e` | 回收站 |
| `g` `s` | 订阅 |
| `g` `a` | 账号 |
| `g` `p` | 服务商 |
| `g` `k` | 令牌 |
| `g` `g` | 设置 |

焦点在 `input` / `textarea` / `select` 时忽略（`Esc` 仍可失焦）。详见 §7.8。

---

## 4. 视觉 token

实现必须与 `docs/ui-proto` CSS 变量 **逐字一致**。禁止另起一套同义变量名。

### 4.1 字体

```css
--font: Inter, "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", system-ui, -apple-system, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
--mono: "JetBrains Mono", "SF Mono", ui-monospace, "Cascadia Mono", Menlo, Consolas, "Liberation Mono", "Sarasa Mono SC", "Noto Sans Mono CJK SC", "Microsoft YaHei", monospace;
```

- 首屏禁止依赖 CDN 字体；系统栈必须可读。
- Mono 用于 id、路径、错误码、密钥预览、版本号。
- `--mono` 里的拉丁等宽字体都不含 CJK，**必须在 `monospace` 之前给出 CJK 无衬线落点**（Sarasa Mono SC / Noto Sans Mono CJK SC / Microsoft YaHei）。否则中文在 mono 上下文回落到系统的等宽 CJK 字体（Windows 即宋体），§4.1.1 会被悄悄破坏——中文目录名、含中文的路径是主要受害处。


### 4.1.1 禁止 serif（硬约束）

- UI 正文字体栈 `--font` **必须以** `sans-serif` 结尾；代码字体栈 `--mono` **必须以** `monospace` 结尾。
- **禁止**使用通用族 `serif`，以及任何衬线字体作为界面字体，包括但不限于：Georgia、Times / Times New Roman、`Noto Serif`、`Source Han Serif`、宋体 / SimSun、仿宋 / FangSong、楷体用作正文 UI（标题装饰也不要）。
- **禁止**在自定义 `font-family` 中把衬线体写在无衬线回退之前，导致系统回退到衬线。
- `button` / `input` / `textarea` / `select` 必须继承 `--font`（或显式 `var(--font)`）；`code` / `kbd` / `pre` / `.mono` 使用 `--mono`。
- 验收：在未安装 Inter / PingFang 的环境下，计算样式的 `font-family` 仍落在无衬线或等宽族，不得出现 `serif` / 宋体。
- 验收（逐字）：在 mono 上下文里渲染中文（如 `/纪录片/星球`、`/我的转存`），实际字形必须是无衬线。只看 `font-family` 字符串不够——栈里没有 CJK 时浏览器仍在回退。

### 4.2 间距刻度（仅此集合）

| Token | 值 |
| --- | --- |
| `--s1` | 4px |
| `--s2` | 8px |
| `--s3` | 12px |
| `--s4` | 16px |
| `--s6` | 24px |
| `--s8` | 32px |

**禁止**在该刻度外使用任意间距，下列除外：

- 1px 边框；
- focus 环 inset / offset `2px`；
- 进度条高度 6px、配额条 4px、状态点 6px 等本文写明的非间距尺寸。

### 4.3 Chrome 尺寸

| Token | 值 | 用途 |
| --- | --- | --- |
| `--hh` | 52px | 侧栏品牌条、页顶栏、抽屉头（三者同高） |
| `--item` | 32px | 导航项、默认控件高度 |
| `--r` | 8px | 控件默认圆角（按钮 / 输入 / 导航项） |
| `--r2` | 12px | 卡片 / 表格容器 / 菜单 / toast / 空态徽章 |
| `--r3` | 16px | 模态 / 移动抽屉顶角 |
| `--ease` | `cubic-bezier(.22,.8,.28,1)` | 标准过渡 |

**禁止**把上述三处 chrome 做成非 52px；`--hh:52px` / `--item:32px` 保持不变。

**动效 token（2026-12-24）**：`--dur-1:120ms`（按压/颜色反馈）、`--dur-2:180ms`（菜单/浮层/Toast）、`--dur-3:240ms`（模态/页面/View Transition）、`--dur-4:320ms`（较长内容入场上限）；缓动 `--ease` 如上，另加 `--ease-out:cubic-bezier(.16,1,.3,1)` 与 `--ease-in-out:cubic-bezier(.65,0,.35,1)`。

### 4.4 字号与字重（仅此集合）

| 用途 | 字号 / 行高 | 字重 |
| --- | --- | --- |
| 正文默认 | 14px / 20px | 400 |
| 元信息 / 表头 / 标签 / toast | 13px | 400（节标题 h3 可用 600） |
| 页面标题（页顶栏） | 16px / 24px | 600 |
| 登录标题、统计大数 | 20px / 28px | 600 |
| 分区标题（`.dsec > h3`、侧栏组） | 13–14px | 600 或组标题 400+`--tx3` |

**字重仅允许 400 与 600。** 禁止 500/700。禁止 12/15/18 等刻度外字号（图标几何尺寸除外）。

数字统计使用 `font-variant-numeric: tabular-nums`。

### 4.5 深色主题 `:root, [data-theme=dark]`（2026-12-25 Clean Slate：中性石墨）

| Token | 值 |
| --- | --- |
| `--bg` | `#101318` |
| `--side` | `#101318` |
| `--pane` | `#14171d` |
| `--elev` | `#1b1f27` |
| `--field` | `#191c23` |
| `--line` | `#23272f` |
| `--line2` | `#2e333d` |
| `--hover` | `rgba(255,255,255,.035)` |
| `--sel` | `rgba(255,255,255,.065)` |
| `--tx` | `#e6e8eb` |
| `--tx2` | `#a0a6b0` |
| `--tx3` | `#8b95a3` |
| `--tx4` | `#5c646f` |
| `--accent` | `#3a84ee` |
| `--accent-tx` | `#82c4ff` |
| `--accent-bg` | `rgba(58,132,238,.14)` |
| `--accent-fill` | `#2f6fe4` |
| `--accent-fill-hover` | `#255fd0` |
| `--focus` | `#82c4ff` |
| `--ok` | `#4cc38a` |
| `--ok-bg` | `rgba(76,195,138,.12)` |
| `--amber` | `#ffb454` |
| `--amber-bg` | `rgba(255,180,84,.12)` |
| `--danger` | `#f07070` |
| `--danger-bg` | `rgba(240,112,112,.10)` |
| `--danger-fill` | `#c93b3b` |
| `--shadow` | `0 16px 48px rgba(0,0,0,.5), 0 4px 12px rgba(0,0,0,.28), 0 0 0 1px var(--line2)` |
| `--shadow-sm` | `0 1px 2px rgba(0,0,0,.35), 0 0 0 1px var(--line)` |
| `--scrim` | `rgba(0,0,0,.55)` |

### 4.6 浅色主题 `[data-theme=light]`（及 `prefers-color-scheme:light` 下的 `:root:not([data-theme])`）

2026-12-25 Clean Slate 修正：按用户反馈恢复原来的干净白画布/侧栏（`#f7f7f8`）、纯白卡片与中性灰输入，不用蓝灰整页底；选中态用中性灰而不是蓝色底。

| Token | 值 |
| --- | --- |
| `--bg` | `#f7f7f8` |
| `--side` | `#f7f7f8` |
| `--pane` | `#ffffff` |
| `--elev` | `#ffffff` |
| `--field` | `#f4f4f5` |
| `--line` | `#ececee` |
| `--line2` | `#dfdfe3` |
| `--hover` | `rgba(0,0,0,.03)` |
| `--sel` | `rgba(0,0,0,.055)` |
| `--tx` | `#17181b` |
| `--tx2` | `#5c6068` |
| `--tx3` | `#68707d` |
| `--tx4` | `#b9bdc5` |
| `--accent` | `#2f74e0` |
| `--accent-tx` | `#1d5fc9` |
| `--accent-bg` | `rgba(47,116,224,.10)` |
| `--accent-fill` | `#2f6fe4` |
| `--accent-fill-hover` | `#255fd0` |
| `--focus` | `#2f6fe4` |
| `--ok` | `#0f7b63` |
| `--ok-bg` | `rgba(15,123,99,.10)` |
| `--amber` | `#9a5800` |
| `--amber-bg` | `rgba(180,110,5,.11)` |
| `--danger` | `#b42323` |
| `--danger-bg` | `rgba(180,35,35,.07)` |
| `--danger-fill` | `#b42323` |
| `--shadow` | `0 16px 48px rgba(0,0,0,.14), 0 4px 12px rgba(0,0,0,.06), 0 0 0 1px var(--line2)` |
| `--shadow-sm` | `0 1px 2px rgba(0,0,0,.05), 0 0 0 1px var(--line)` |
| `--scrim` | `rgba(20,20,25,.32)` |

双主题 token 必须在 `:root,[data-theme=dark]{`、`[data-theme=light]{` 与 `@media (prefers-color-scheme:light)` 的 `:root:not([data-theme]){` 三处同时定义且保持深浅各自一致。对比度目标：正文/次要文字/状态文字对 `--bg`、`--pane` 与 `--field` ≥ 4.5:1；白色按钮文字对 `--accent-fill` / `--danger-fill` ≥ 4.5:1；`--focus` 对 `--bg` / `--pane` / `--field` ≥ 3:1。主按钮 hover 用 `--accent-fill-hover`，**禁止** `filter: brightness()` 降对比度。

### 4.7 主题行为

- 在 `html` 上设置 `data-theme="dark"` 或 `data-theme="light"`。
- 持久化用户偏好（`localStorage` 键建议 `pan-scheduler.theme`）。
- 快捷键 `t` 切换；切换后同步所有主题按钮的图标（sun/moon）、`aria-label` 与 `title`。
- 同步 `meta[name=theme-color]`：深色 `#101318`，浅色 `#f7f7f8`。
- 浅色主题恢复干净白：画布/侧栏 `#f7f7f8`、卡片纯白 `#ffffff`、输入 `#f4f4f5`，不整页染蓝；选中态为中性灰，蓝色只作左侧信号条、图标、焦点与主按钮等信号色。
- 无偏好时可读 `prefers-color-scheme`。
- 切换不再弹 toast（可见结果不需要口头通知）；支持 `document.startViewTransition` 且非 reduced-motion 时用根快照 240ms 淡入。

### 4.8 焦点

```css
:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
```

焦点描边跟随元素自身的 `border-radius`，**禁止**在通用 `:focus-visible` 里写 `border-radius`（会把 `<tr>` 等元素临时改成圆角，产生被裁切的奇怪边框）。禁止去掉可见焦点。鼠标点击可不显示 `:focus-visible`，键盘必须显示；抽屉关闭归还到可点行的程序焦点在鼠标操作时加 `data-quiet-focus` 静默，键盘关闭保留。表格表头等易被裁切的区域可用 `outline-offset:-2px`；表格行用单元格 inset 方角框（见 §6.6）。输入/选择/搜索 focus 用 `--accent` 边框 + 3px 柔和 `--focus` 外环；placeholder 用可读的 `--tx3`。

### 4.9 图标

- 默认 16×16，描边约 1.6；xs 12px。
- 移动底栏图标 20px。
- 禁止填充式插画图标；状态点除外（6px 圆点 `.dot`）。
- Logo 允许品牌色填充（原型 `#logo`）。

### 4.10 视觉禁止项

- 任何 serif / 衬线字体（见 §4.1.1）。

- 禁止 chrome 使用渐变背景。
- 禁止极光、霓虹、紫色渐变、发光光晕、玻璃堆叠；阴影只用中性多层阴影 + 发丝内描边（无彩色光晕）。
- 禁止用 Element Plus / Ant Design 等第三方 UI 套件决定 shell 外观。
- 禁止 CDN 字体作为首屏必依赖。
- 禁止刻度外字号/字重。
- 禁止非 52px 的侧栏品牌条 / 页顶栏 / 抽屉头。
- 禁止 `transition: all`；新增动效只动 `transform` / `opacity`（进度条与主题过渡等必要处除外，不新增宽度/高度动画）。

### 4.11 表面层级、形状与动效

- **表面阶梯**：`--bg` 画布（`.main` / `.content`）→ `--pane` 顶栏/卡片/表格/列表/抽屉（`.bar` / `.tw` / `.list` / `.stat` / `.drawer`）→ `--elev` 菜单/模态/Toast/Pick 面板 → `--field` 输入/搜索/表头/内嵌区。
- 卡片/统计卡/表格容器使用 `--shadow-sm` 与边线；模态/菜单/抽屉/Toast 使用 `--shadow`。统计卡 hover 抬升 1px 并加深边线；`.seg` 选中片用 `--elev` + `--shadow-sm`。
- **按压**：`prefers-reduced-motion: no-preference` 下 `.btn` / `.ibtn` / `.ni` 按压缩放 `.98`，`.seg` 按下位移 1px；`--dur-1`。
- **减少动效**：所有新增空间位移/缩放/循环动画必须放在 `no-preference` 或提供 `prefers-reduced-motion: reduce` 覆盖；reduce 下菜单/模态/Toast/抽屉（含关闭态 `.drawer:not(.on)` 与 `.scrim`）过渡与忙碌旋转停止、View Transition `animation:none`，保留内容可见与颜色反馈。
- **View Transitions**（渐进增强）：`prefers-reduced-motion: no-preference` 下 `::view-transition-old/new(root)` 240ms 淡入，名为 `content` 的局部快照 180–240ms 淡入/轻微位移；reduce 下 `animation:none`。不支持时走原有 `.page` 淡入与骨架。
- **原生 `<dialog class="modal">`**：用 `showModal()` 获得焦点陷阱/ Esc / 返回焦点；`dialog.modal[open]` 圆角 `--r3`（16px）、`--elev` 表面与 `--shadow`，`::backdrop` 用 `--scrim`；入场过渡只挂在 `[open]` 上并可淡入，关闭即时（避免清空内容后闪现空壳）；不写死 `display` 覆盖关闭态；`@starting-style` / `allow-discrete` 渐进增强。旧 `.modal` 类可见性切换与 `#mscrim` 依赖移除。
- **菜单**：`.menu` 以 `transform-origin: top left`（由脚本按触发点设置）做 transform/opacity 入场，`--dur-2`；过渡只挂在 `.menu.on`，关闭即时清除（不留空盒）；`aria-expanded` 与焦点同步。
- **忙碌按钮**：`.is-busy` 保留标签与宽高，`aria-busy=true`；有图标时 `::before` 旋转小圆环占据原图标位置，无图标（如登录）时小圆环以内联 flex 项紧贴在标签前并同步收缩水平 padding（padding 差值等于圆环+间距），绝不贴按钮左边缘。**复制反馈**成功后 `[data-copied="1"]` 图标短暂显示 `--ok` 勾选。

---

## 5. 布局与响应

### 5.1 桌面

- 外壳：CSS grid，左侧栏宽 **232px** + 主区。
- `.page` 最大宽度 **1120px**；宽页 `.page.wide` **1280px**。
- 页内边距 `--s6`（24px）。
- 主区纵向：顶栏 `.bar`（52px）+ 可滚动 `.content`。

### 5.2 ≤1100px

- `.stats` 改为 2 列。
- 策略/编辑器类双栏（`.ped`）改为堆叠。

### 5.3 ≤720px（移动）

- 单列；隐藏侧栏；显示 `.mnav`。
- 表格改为 `.mcards` / `.mc` 卡片列表。
- 抽屉改为底 sheet：高度 `92dvh`，顶圆角 `--r3`（16px）与真实顶部短把手按钮（可见 36×4px 胶囊，56×44px 触控区，`touch-action:none`），自下而上滑入；按住把手可向下跟手拖动，松手不足阈值回弹，超过阈值或快速下滑收起（见 §6.10）。
- 模态贴近底部并避开底部安全区（`top:auto; bottom:calc(16px + env(safe-area-inset-bottom))`）；原生 `<dialog>` 的 `::backdrop` 用 `--scrim`。
- 顶栏动作放入 `.bar-actions`：桌面靠右；≤720px 顶栏保持 `--hh`（52px）**单行**：标题（`.ttl.ell`）吃剩余宽度并在自身范围省略、计数不缩；账号切换 `[data-ctx-slot]` 与 `.bar-actions` 固定在右，单行不换行、垂直居中，左右内边距 `--s4` 与 `.page` 对齐。隐藏 `.crumbp` 面包屑前缀；订阅页「从原生订阅导入」在手机只显示「导入」（`<span class="hide-m">从原生订阅</span>导入`，`aria-label` 保留全称）。≤360px 改为 `--s3` 内边距、`--s1` 间距并隐藏上下文切换图标，避免横向溢出。
- `.mnav` 高度 `calc(56px + env(safe-area-inset-bottom))`；主区预留底部 padding，内容滚动容器加 `scroll-padding-bottom` 避开底栏。
- Toast 抬到底栏上方：`bottom: calc(56px + env(safe-area-inset-bottom) + 12px)`。
- 顶栏与页内边距均为 `--s4`（16px），保持左右边缘对齐。
- 统计卡仍可 2 列，间距 `--s2`；移动卡片 `.mcards` 使用 `--pane` 表面与边界，保留 44px 触控目标。
- 表单控件 16px（`.inp` / `.inp.sm` / `.sel` / `.sel.sm` / `.pick-btn` / `.pick.sm .pick-btn` / `.search input` / `textarea.inp` / `.dir-browser .dir-search`），避免 iOS Safari 聚焦自动缩放；输入高度仍按 44px 触控目标（`.pick-btn` 显示值 16px 与 `.inp` 一致；`.pick-panel .mi` 仍 13px）。
- 工具条：`downloads` / `relays` / `runs` 带订阅筛选 `.toolbar:has(> .subpick)` 时隐藏 `.grow` 占位，`.subpick` 固定基准 220px、靠左；`[data-count-label]` 靠右（`margin-left:auto`）；`.subpick .pick` 填满 220px，面板选项不被压成省略号。
- 筛选/搜索：所有带计数的标签条（含审计 `audit-result`）换行显示，不把最后一个筛选滑出屏幕；搜索页「最近的查询」与其它列表一样，手机隐藏 `data-search-table`（`.tw.hide-m`）显示 `.recent-cards` 链接卡片（关键词、状态、返回/服务端总数、时间、扫描标记），桌面保留表格。
- 唤醒页：任务与目标合并为一张平面卡（`.wake-task-group` 为表面/边线/阴影，内部 `.wake-task` 与 `.wake-sub` 去掉自身卡片边框和阴影）；`.wake-children` 在手机改为任务卡内的分隔区（去左边线，顶部细分隔线），目标摘要有更宽的行宽；`新建事件任务` / `新建唤醒目标` 用虚线卡（展开时恢复实面和阴影）。
- 设置页窄屏：`外观` 行在 ≤360px 换行（按钮落到文字下方），`版本` 行复制按钮保持与版本文字同一行；`.kv .row` 间距 `--s1`。
- `@media (pointer:coarse)`：命中区一律 ≥44px：`.ibtn::after`（44×44）、`.checkbox-hit::after`（44×44，卡片/表格勾选不重排也不撑开）、`.filenav .ni::after`（44px 高）、`.crumbs a::after`（44px 高）、`.reveal-code`（44px 高，负 margin 不改变行高）、`.seg button` / `.seg a` 最小宽 44px、`.pick-panel .mi` 最小高 44px、`.chk` / `.checkbox` 最小高 44px 并居中、`.wake-advanced > summary` 最小高 44px、`.dir-row` / `.dir-name` / `.dir-enter` / `.crumb` 最小高 44px（`.dir-enter` 最小宽 44px）；`.btn` / `.inp` / `.sel` / `.search` / `.pick-btn` / `.ctx-switch` / `.seg` 按钮 / `.menu .mi` 仍最小高 44px（桌面密度不变）。
- 触控反馈与降级：`html` 关闭默认点击高亮，`a` / `button` / `summary` / `label` 设 `touch-action:manipulation`；`.mc.click` 压按背景 `--sel`、`no-preference` 下轻缩 `.995`；`.mnav` 压按背景 `--hover`、图标轻缩 `.92`；`prefers-reduced-motion:reduce` 下卡与底栏过渡/缩放全部取消，保留颜色反馈。

### 5.4 抽屉与层级

| 元素 | 规则 |
| --- | --- |
| 桌面抽屉 | 宽 560px，`max-width: 100vw`，自右侧滑入 |
| 移动 sheet | 见上 |
| scrim / drawer | z-index 约 40 / 41 |
| menu | 约 45 |
| modal（原生 `<dialog>`，`::backdrop` 在 top layer） | `z-index` 51 |
| toast | 60 |
| mnav | 30 |

抽屉头 52px；身体分区 `.dsec`；底部操作区；危险区 `.danger-zone`。

---

## 6. 组件目录

每个组件给出：用途、解剖、尺寸、状态、必做、禁止。

### 6.1 按钮 `.btn`

**用途：** 触发命令。

**解剖：** 可选图标 `.i`（14px）+ 标签。

**尺寸：**

| 变体 | 高度 | 其他 |
| --- | --- | --- |
| 默认 | 32px | padding 水平 `--s3` |
| `.sm` | 28px | padding `--s2` |
| `.ibtn` | 28×28 | 仅图标 |
| 登录主按钮 | 40px | 全宽 |

**变体：**

| 类 | 外观 |
| --- | --- |
| 默认 | `--elev` 底 + `--line2` 边 |
| `.primary` | `--accent-fill` 填充、白字、字重 600；hover 用 `--accent-fill-hover`，不用 brightness 滤镜 |
| `.danger` | `--danger-fill` 填充、白字、字重 600 |
| `.danger-o` | 危险描边、透明底 |
| `.ghost` | 无边、次要色字 |

**状态：** hover、`:disabled`（opacity .45）、loading（`.is-busy`）时禁用并保留原标签与宽高、设 `aria-busy=true`：有图标时用 `::before` 旋转小圆环替换原图标；无图标时圆环与标签成为内联 flex 组合（padding 相应缩小以保持按钮外框不变），不贴左边缘。按下 `.98` 缩放仅在 `no-preference` 下生效。

**必做：** 主行动每视图通常一个 `.primary`。破坏性最终确认用 `.danger`。

**禁止：** 移动卡片上放置全宽红色危险主按钮作为首屏 CTA；破坏性入口放在 ⋯ 菜单，再进确认框。禁止同时两个同等权重的 primary。

### 6.2 标签 `.tag` 与状态 `.st`

**用途：** 枚举属性、状态、过滤芯片。

**尺寸：** 高 20px，字 13px，圆角 4px。

**变体：** 默认 / `.acc` / `.ok` / `.amber` / `.danger`。

**状态行：** `.st` = 6px `.dot` + 文字。颜色不单独传达意义。

**Provider pill：** `.provider-pill.baidu` / `.quark`（短名或中文名）；浅色主题有专用色。

**必做：** 能力关闭的标签可用虚线边（`.cap-off`）。

**禁止：** 用标签代替按钮。

### 6.3 搜索框

**用途：** 过滤当前列表。

**解剖：** 左侧搜索图标 + `input`；可清空。

**尺寸：** 高度对齐 32px 工具栏。

**必做：** 快捷键 `/` 聚焦；防抖约 180ms 再过滤。

**禁止：** 全局搜索跳到无关模块而不说明范围。

### 6.4 分段控件 `.seg`

**用途：** 互斥过滤（全部 / 运行中 / …）。

**解剖：** 容器 padding 2px；按钮高 26px；选中 `.on` 用 `--elev` 底 + `--shadow-sm`；按下 1px 回弹仅在 `no-preference` 下生效。

**必做：** 选项文案用 §9 状态词。

**有界才进 `.seg`（硬约束）：** 分段控件的宽度必须与数据量无关。选项只能是代码里的枚举（状态、结果、付费周期…），**不许**把订阅名、账号、路径这类会增长的值渲染成一枚一枚的 chip —— 25 个订阅就是 25 个 chip，名字还是内容标题（`[示例字幕组]国日双语中字demo_title_93_1080p.m+k+v`），一行放不下、看起来也不像分类。无界维度用**固定宽度的选择器** + URL 状态：

- 三个列表页同一套：`/runs` 的 `?status=`（全部/失败/部分成功/成功/运行中，永远 ≤5）与 `/downloads`、`/relays` 的 `?state=` 走 `.seg`；`?sub=` 走工具栏里的 `select`（`subPicker()` / `data-subpick`，GET 表单，无 JS 也能提交；换订阅时把当前 `state` 作为隐藏字段带上，两个轴叠加）；
- 订阅轴在**服务端**过滤（首屏即筛好），状态轴留在客户端就地切换（有界、切换不花一次往返）；状态计数按已选订阅重算，行上不再重复挂 `sub-*` flag；
- `?sub=` / `?status=` 是真实 URL 状态，**服务端**过滤（首屏即筛好，可分享），状态计数按另一组已选的筛选计算（分组 AND，与 §6.4 的分面一致）；
- 选择器受 `max-width` 约束并省略长名（`title` 给全名）。

**禁止：** 用分段控件做导航跨路由。

### 6.5 输入、选择、复选

| 控件 | 高度 | 说明 |
| --- | --- | --- |
| `.inp` / select 默认 | 32px | 边框 `--line2`，底 `--field`，圆角 `--r`（8px） |
| 小尺寸 | 28px | 工具栏内；coarse 指针下最小高度 44px |
| 复选行 | 行高约 32 | 标签可点 |

**焦点与占位：** 输入/选择/搜索 focus 用 `--accent` 边框 + 3px 柔和 `--focus` 外环；`::placeholder` 用可读的 `--tx3`（不是最低对比的 `--tx4`）。

**`.fld`：** label（13 `--tx2`）+ 控件 + 可选 `small` mono 说明。

**Chips / mode picker：** 传输模式等用卡片式单选（标题 + 说明），选中态边框 accent。

**必做：** 错误时字段级说明，不单靠 toast。

**禁止：** placeholder 当作唯一标签。

### 6.6 表格 `.tbl`

**用途：** 桌面密集列表。

**解剖：**

- 表格容器 `.tw` 为 `--pane` 表面 + `--r2`（12px）圆角 + `--shadow-sm`；`th` 高 36px，13px，`--tx3`，字重 400，表头底 `--field`；
- 可排序表头：`th` 保留 `aria-sort` / `data-sort`，内为真实 `<button type="button" class="sorth">` 填满表头并继承字体/对齐；排序指示由 `aria-sort` 驱动 CSS 几何箭头（`content:""` + border 三角），不使用 `↕` 文本；`:focus-visible` 用 `--focus`。
- `td` 垂直居中，底边 `--line`；可点行 hover 轻微表面变化并在首格加 2px 冰蓝左侧信号。
- 行高亮与固定列一致：`@property --row-tint` 注册为 `<color>` 且 `inherits:true`；行（`tr`）用 `background-color: var(--row-tint, transparent)` 并 `transition: --row-tint .1s`，`hover` 设 `--row-tint: var(--hover)`、`.cur` 设 `--sel`、`.fail` 设 `--danger-bg`；固定列 `.stick` 用不透明 `background-color: var(--pane)` 叠一层 `linear-gradient(var(--row-tint, transparent), ...)`。禁止在行与固定列各铺一次半透明底色（会叠色），也禁止 hover 覆盖失败行的危险底；过渡必须走同一个被继承的注册变量，不能只在行上动画而让固定列瞬变（不支持 `@property` 的浏览器两者都瞬变，速度仍一致）。
- 行焦点（`tr:focus-visible`）不画全局 outline（会被 `.tw` 的圆角裁切并被固定列盖住）：取消行 outline，在各 `td` 上画 2px inset `--focus` 方角框（中间格上下，首格补左，末格补右）；鼠标关闭抽屉返还焦点时 `data-quiet-focus` 静默，键盘关闭可见。
- 主从名：`.nm` 主文字 + 次行 13 mono/muted；
- 行末 `.act` 宽 48px 放 ⋯；
- 底部分页器（页码 tabular）。

**时间列格式（硬约束）：** `YYYY-MM-DD HH:mm`（Asia/Shanghai，与抽屉、审计一致）。**只有日期的时间是缺陷** —— 运行记录里一整列 `2026-11-01` 连读两遍，等于没给「什么时候」。起止成对时第二行同一天只写 `→ HH:mm`（只有时分是新增信息），跨天才写全；未结束写「进行中」，**不写 0 / 1970**。完整时间戳仍进抽屉。

**状态：** `tr.click` 可点；`tr.cur` 当前抽屉行；`tr.fail` 危险底；`tr.dim` 弱化。

**必做：** 行点击打开详情抽屉；行内操作进 ⋯ 菜单，避免每行堆多个按钮。

**列宽可调：** `th` 右缘 10px 是拖拽把手（`role="separator"`、可聚焦）。拖动改宽、双击复位、`←/→` 微调 16px（`Shift` 64px）；宽度按「路径 + 列标题」记在本机，刷新后保持；拖宽后表格整体变宽由 `.tw` 横向滚动，**不许把邻列挤成「每…」**。抓把手不得触发排序。≤720px 表格隐入 `.mcards`，把手一并隐藏。

**禁止：** 在 ≤720px 强行横向挤压表格；改用 `.mcards`。

### 6.7 移动卡片 `.mcards` / `.mc`

**用途：** 移动端列表替代表格。

**解剖：** 主列 `.b`（标题 + meta 行）+ 可选状态 + ⋯。

**必做：** 点击卡片主体打开 sheet；失败态 `.fail`；卡片组 `.mcards` 使用 `--pane` 表面/边界/`--shadow-sm`，点击态可见（压按背景 `--sel` + `no-preference` 轻缩 `.995`，reduce 下只保留背景），单卡片最小高度 44px。

**禁止：** 卡片上直接放危险实心大按钮。

### 6.8 统计卡 `.stats` / `.stat`

**用途：** 概览指标。

**解剖：** 标题行（图标+名）+ `.n` 20/28 w600 tabular + 描述 `.d`；卡面 `--pane` + `--shadow-sm` + 边线。

**必做：** 可点击跳到对应列表；警告描述用 `.w`（amber）；描述 `.d` 正常换行（`word-break:keep-all; overflow-wrap:anywhere`，不截断；300px 级窄屏提示可完整读到）；hover 抬升 1px 并加深边线（reduce 下不位移）。

**禁止：** 缺失指标显示 `0` 装成真实计数。

### 6.9 横幅 `.banner`

**用途：** capability-disabled、全局警告、信息提示。

**变体：** 默认/info（`.acc` 图标）、`.amber`、`.danger`。

**必做：** 能力缺失时保留页面并置顶横幅，中文说明原因；可附 mono 能力名作次要信息。

**禁止：** 用横幅代替确认模态来执行破坏性操作。

### 6.10 抽屉 / 底 sheet

**用途：** 查看与轻量编辑详情。

**解剖：**

1. 头 `.bar`：标题、次要元信息、关闭；
2. 身：若干 `.dsec`，`h3` 为 13px w600；
3. 足：次要按钮 + 主按钮；
4. 可选 `.danger-zone`：每行 `.dz` 说明 + 危险描边按钮。

**必做：** `role="dialog"` `aria-modal="true"`；`aria-label` 使用当前标题；Esc / scrim / 关闭按钮关闭；移动端系统返回关闭 sheet。打开时记录触发元素并给 `.app` / `.mnav` 加 `inert`，关闭时移除并归还焦点；`.dbody` 加 `overscroll-behavior:contain`。移动端顶角 16px 与顶部短把手——**把手必须是真实 `<button class="sheet-handle" type="button" data-sheet-handle aria-label="收起详情">`（桌面隐藏，移动 56×44px 触控区，可见 36×4px 胶囊，`touch-action:none`，`:focus-visible` 焦点环）**：按住把手向下拖动时 sheet 以 `translateY` 1:1 跟手（`max(0, dy)`，`.drawer.dragging` 关闭过渡）；松手不足阈值（`min(120px, 高度×25%)`）回弹，超过阈值或快速下滑（>0.5px/ms 且 ≥24px）走 `closeDrawer`；`pointercancel` / 失去捕获回弹；拖动后屏蔽尾随 click 避免误触。点击或键盘 Enter/Space 激活按钮同样收起。拖动收起的脏表单、历史条目、`inert` 与焦点归还必须复用 `closeDrawer` 的既有逻辑（先确认，不直接丢弃编辑）。

**必做（文字溢出）：** 抽屉正文禁止横向滚动：`.dbody` `overflow-x:hidden; overflow-wrap:anywhere`，`.kv` / `.ditem` 的长路径与错误必须换行（`.ditems` / `.ditem` `min-width:0`；`.st.danger` 在 `.ditem` / `.kv` / 运行详情卡片中 `white-space:normal; overflow-wrap:anywhere; max-width:100%; align-items:flex-start`）；长错误和路径完整显示，不裁切、不把抽屉内容顶出屏幕或产生向左滚动。

**禁止：** 把「新建订阅」放进抽屉。禁止抽屉内嵌无限层级新抽屉。

### 6.11 确认模态 `.modal`

**用途：** 破坏性或高影响确认。

**解剖：** 标题 16/24 w600；正文 14/22；可选后果列表 `ul`；可选 type-to-confirm（提示中 `code` 显示须匹配的名称）；右对齐操作按钮。

**结构与语义：** `#modal` 为原生 `<dialog class="modal" aria-labelledby="modal-title">`，统一用 `showModal()` 打开以获得焦点陷阱、Esc 与返回焦点；`::backdrop` 用 `--scrim` 并可淡入；关闭后清空内容并让浏览器归还焦点。移除旧 `.modal.on` 可见性切换与 `#mscrim` 依赖。圆角 `--r3`（16px）、`--elev` 表面与 `--shadow`；入场过渡只挂 `[open]`，关闭即时清空；移动端贴底并避开底部安全区 `bottom:calc(16px + env(safe-area-inset-bottom))`。文件操作 `<dialog class="dialog">` 的最终删除按钮用 `.btn.danger`，其它操作主按钮用 `.btn.primary`。

**必做：** 删除订阅/账号/令牌/中转配置等：用户必须输入与名称/标签完全一致的字符串后，确认按钮才启用。原生 `<dialog>` 用 `showModal()` 提供模态语义（隐式 dialog，不再手写 `role="alertdialog"`），标题用 `aria-labelledby="modal-title"` 关联；无 `showModal()` 的回退路径也必须支持 Esc 关闭。

**禁止：** 默认焦点落在危险确认按钮上；默认焦点在取消或输入框。

### 6.12 菜单 `.menu`

**用途：** 行操作与上下文切换。

**解剖：** 项高 32px；危险项 `.dz2`；`hr` 分隔；可禁用。

**必做：** 键盘上下可选（`.kb`）；Esc 关闭；点外部关闭；打开时触发按钮 `aria-expanded=true` 且焦点到首项，关闭时清除 `aria-expanded` 并在需要时把焦点还给触发按钮；`.menu` 入场用 transform/opacity（过渡只挂 `.menu.on`，关闭即时清空），`transform-origin` 跟随触发点，时长 `--dur-2`。

**禁止：** 菜单项超过一屏还不分组；把唯一主创建藏进菜单而页头无入口（列表页需要显式「新建」时）。

### 6.13 Toast `.toast`

**用途：** 轻量成功/失败反馈。

**位置：** 底居中；z-index 60；默认约 **3200ms**；移动端抬到底栏上方：`bottom: calc(56px + env(safe-area-inset-bottom) + 12px)`，并限制 `max-width` 不横向溢出。入场只用 opacity/transform `--dur-2`；reduce 下取消位移过渡。

**变体：** 默认成功图标 ok；`.err` 危险图标。

**必做：** 复制成功显示截断 mono 预览；失败必须 err toast。无 JS 时用 SSR flash 等价物。

**禁止：** 用 toast 承载需要决策的确认。

### 6.14 空状态 `.empty`

**用途：** 无数据。

**解剖：** 居中图标容器（40px 徽章，圆角 `--r2` 12px）+ 粗体标题 + 13px 说明 + 可选行动按钮。

**必做：** 区分「没有数据」与「能力不支持」（后者用横幅，不是空状态装没事）。

### 6.15 进度与配额

| 控件 | 高度 | 说明 |
| --- | --- | --- |
| `.prog` | 6px | 填充 `--accent`；可 `.ok` / `.amber` / `.danger` |
| `.quota` 条 | 4px | 账号容量 |

**必做：** 下载/中转运行中可见百分比或字节进度；暂停/失败有状态色。

### 6.16 面包屑 `.crumbs`

**用途：** 文件路径导航。

**解剖：** 段链接 + `.sep`；当前段非链或弱化。

**必做：** 根为 `/` 或「根目录」；点击段跳到该前缀路径。

### 6.17 上下文切换 `.ctx-switch`

见 §3.3。高度 28px；最大宽约 220px，溢出省略。

### 6.18 登录卡

- 居中；`.box` 宽 **360px**。
- 标题 20/28 w600 + 产品名。
- 主按钮全宽高 **40px**。
- 错误在表单内展示；锁定态禁用提交并说明。

### 6.19 快捷键面板 `.kbdp`

- 模态宽约 560px；两列快捷键表。
- 从 `?` 打开；移动单列。

### 6.20 计划中标记 `.fut`

- 紫色小 pill；虚线容器 `.futbox`。
- `body.nofut` 可隐藏。
- **禁止**看起来像可提交的主按钮；**禁止**绑定真实写接口。

---

## 7. 交互模式

### 7.1 列表 → 详情

1. 点击行（桌面）或卡片主体（移动）打开详情。
2. 桌面：右抽屉；移动：底 sheet。
3. URL 深链带 id（生产 SSR path + id；原型为 `#/route/id`）。
4. 打开时行加 `.cur`；关闭时若无 id 则回到列表 URL。

### 7.2 行菜单

⋯（`aria-label="更多操作"`）拥有：立即运行、暂停/恢复、重试、取消、删除、检查、复制链接等。菜单内危险项用 `.dz2`，仍须二次确认。

### 7.3 新建订阅

必须进入 **整页表单**（设计名 `subscriptions/new`）。字段包括：名称、分享链接与密码、源/目标服务商与账号、目标目录、中转目录（relay 时）、`transfer_mode`、`keep_source_copy`、cron/计划、下载选项等（与架构模型对齐）。

**禁止**用抽屉创建订阅。

### 7.4 破坏性确认

**两次确认的上限：一次对话框。** 凡是「一次性对话框 + 明确写出后果」就够用的操作，**不许多加一道勾选或手打**；手打只留给下表标了「匹配」的四类（不可撤销且影响面大）。原地可恢复的操作（删除文件进回收站、取消分享、取消下载任务、暂停计划）用 **plain 确认**：两个按钮、写清后果、焦点在取消。

| 操作 | 确认 | type-to-confirm |
| --- | --- | --- |
| 删除订阅 | 是 | 匹配订阅名称 |
| 删除账号 | 是 | 匹配账号显示名 |
| 撤销令牌 | 是 | 匹配令牌 label |
| 删除中转路由/配置 | 是 | 匹配名称 |
| 删除文件 / 文件夹（`own.remove`） | 是 | **否** —— 只进网盘回收站，抽屉/菜单里一次确认，正文写明「可在回收站恢复」 |
| 取消分享 | 是 | 否（plain；写明链接立即失效） |
| 移除下载任务 | 是 | 否（plain；写明本地文件是否保留） |
| 回收站永久删除 | 是 | **是**（不可恢复，逐字输入标识） |
| 暂停订阅 | 是 | 否（plain；写明已转存文件与已排队任务不受影响） |
| 启用订阅 / 立即运行 / 重试 | 否 | 否（一键，结果用 §7.5 反馈） |

行菜单里的危险项同样遵守这张表：菜单项本身就是入口，弹一次确认即可，**不再在对话框里追加勾选框**。

文案必须列出后果（已转存文件是否保留、客户端是否立即失效等）。

### 7.5 反馈

- 有 JS：toast。
- 生产无 JS：SSR flash / 重渲染消息条。
- 长时间操作：按钮禁用 + 进度（下载/中转）。

### 7.6 关闭与返回

- `Esc`：优先关 modal，再 menu，再 drawer。
- 移动 sheet：系统返回 / 底部把手下滑（拖动超过阈值、点击或键盘激活）与 Esc 一致（关闭详情，不退出 App）；脏表单先确认。
- 点 scrim 关闭抽屉（确认未保存见下）。

### 7.7 脏表单

抽屉内可编辑表单在有未保存更改时，关闭或切换行前必须警告（确认丢弃或保存）。整页新建订阅离开前同样警告。

### 7.8 快捷键

| 键 | 作用 |
| --- | --- |
| `g` 然后字母 | 导航（§3.6） |
| `/` | 聚焦搜索 |
| `n` | 当前页新建（订阅→新建页；账号/令牌→对应新建抽屉） |
| `t` | 主题 |
| `?` | 快捷键面板 |
| `Esc` | 关闭层 |

焦点在输入控件内时忽略导航快捷键。

### 7.9 复制

成功：toast「已复制」+ 截断 mono 预览（约 40 字 + 省略号）；复制按钮短暂进入 `[data-copied="1"]` 显示 `--ok` 勾选图标（约 1.6s 后恢复）。失败：err toast。禁止静默失败。

### 7.10 密钥展示

新建令牌成功 → 模态展示完整明文一次 + 复制按钮 + 明确「关闭后无法再次查看」。列表与详情只显示 prefix 与 scopes 标签。

### 7.11 下载 / 中转轮询 UX

- 进度条与速率/阶段文案可见。
- 暂停、继续、重试、取消在 ⋯ 菜单。
- 完成 toast；失败状态行 + 抽屉内错误主句与码。
- 轮询间隔与后端 worker 一致即可；UI 不假装实时到毫秒。

---

## 8. 能力、状态与错误 UX

### 8.1 能力真源

```text
can(provider, capability)  // 由核心根据 manifest 计算
```

UI / MCP / API 禁止自行发明能力。Adapter 未声明的能力不得调用；调用层返回 `CAPABILITY_UNSUPPORTED`。

### 8.2 不支持时的展示

- **导航入口保留**（例如夸克上下文的回收站）。
- 页面顶部 **amber 或 info 横幅**，中文说明，例如：**夸克** 未提供回收站能力（capability-disabled），列表仅显示其他可用服务商条目。
- 写操作按钮禁用并附原因；禁止假装提交成功。

### 8.3 服务商 / 账号异常

| 状况 | UI |
| --- | --- |
| Provider `down` | 服务商卡失败态；禁用写；订阅 run 失败码 `ADAPTER_UNAVAILABLE` |
| 账号 `auth_error` / Cookie 过期 | amber/danger；提示重新登录；相关订阅暂停或跳过写并明示 |
| 账号 `disabled` | 弱化；不可选为新任务目标 |

禁止在 down/auth_error 时仍显示全局「全部正常」。

### 8.4 指标缺失

显示 **不可用** 或 **—**。禁止用 `0` 填充未知配额、未知速度、未知失败数。

### 8.5 错误码映射

主句中文 + 次要 mono 码。至少覆盖：

| 码 | 主句方向 |
| --- | --- |
| `AUTH_EXPIRED` | 登录已失效，请更新该账号凭据 |
| `SHARE_INVALID` | 分享链接无效或已失效 |
| `RATE_LIMITED` | 请求过于频繁，请稍后重试 |
| `NOT_FOUND` | 资源不存在或已删除 |
| `CAPABILITY_UNSUPPORTED` | 当前服务商不支持该操作 |
| `UPSTREAM_ERROR` | 上游网盘返回错误 |
| `ADAPTER_UNAVAILABLE` | 服务商适配器不可用 |

### 8.6 传输模式文案

| 值 | 界面用词 |
| --- | --- |
| `auto` | **自动** |
| `native` | **原生** |
| `relay` | **中转** |

控件旁必须说明：`keep_source_copy` 对源盘中转副本的影响。夸克等无回收站时，删除/清理源副本必须额外警告 **不可恢复**。

### 8.7 Relay 阶段展示

使用与架构一致的阶段词，例如：排队中、下载中、上传中、完成、失败、已取消。禁止同一阶段多种叫法。

---

## 9. 文案、无障碍与安全展示

### 9.1 命名表（必须统一）

| 概念 | 用词 |
| --- | --- |
| 产品 | 网盘调度器 |
| 导航 | 概览、运行、下载、中转、文件、分享、回收站、订阅、账号、服务商、令牌、设置 |
| 上下文全部 | **全部** / **全部账号** |
| 移动第五键 | **更多** |
| transfer_mode | 自动 / 原生 / 中转 |
| 通用状态 | 正常、警告、失败、暂停、队列中、运行中、完成、已撤销、已禁用、不可用 |
| 订阅筛选 | 全部、运行中、已暂停、异常 |
| 下载筛选 | 全部、下载中、排队、完成、失败 |

### 9.2 主次信息

- 主标签：中文、`--tx` / `--tx2`。
- 技术细节：`mono` 13px、`--tx3` / `--tx4`。
- 服务商展示名：百度网盘、夸克；短名可用于 pill。

### 9.3 对比度与色觉

- 主文案与主 CTA 目标对比约 **4.5:1**。
- 状态必须 **点 + 文字**，禁止只靠色相。

### 9.4 焦点与触控

- 可见 `:focus-visible`（`--focus` 2px + 2px offset）。
- 桌面点击目标高度 ≥28–32px；底栏图标 20px 但仍满格可点。
- `@media (pointer:coarse)` 下图标按钮 `::after` 扩大命中区到 44px，主要按钮/输入/搜索/选择/账号切换/菜单项最小高度 44px。

### 9.5 ARIA

- 抽屉用 `role="dialog"`、`aria-modal="true"` 与 `aria-label`（标题）；原生模态 `<dialog>` 用 `showModal()` 的模态语义与 `aria-labelledby`，无需重复手写 `role`/`aria-modal`。
- 菜单可键盘操作。
- **禁止**把完整密钥放进 `title` / `aria-label`。

### 9.6 XSS 与泄密

- 一切用户/服务端字符串进 HTML 前转义。
- 日志、审计、截图、文档 **禁止**出现真实 Cookie、密码、令牌明文。
- 原型 mock 前缀不得被文档写成真实密钥。

---

## 10. 页面级约束

### 10.1 登录 `login`

- 仅管理密码（或现网等价鉴权）；整页居中卡。
- 失败错误内联；锁定态明示。
- 成功进入概览。
- 禁止在登录页展示业务数据。

### 10.2 概览 `overview`

- 统计卡：账号、订阅、下载、中转等（诚实数字）。
- 服务商健康；最近运行摘要 + 链到运行页。
- 异常用 amber 文案，不静默。

### 10.3 运行 `runs`

- 历史表/卡；行开抽屉看参数、结果、错误码。
- ⋯ 可提供有限操作（视后端）；无假按钮。

### 10.4 下载 `downloads`

- 分段过滤；进度条；轮询更新。
- 行开抽屉；暂停/继续/重试/取消在菜单。
- 本地路径 mono 展示。

### 10.5 中转 `relays`

- 源/目标服务商与账号、阶段、进度。
- 立即执行、删除配置走确认。
- 与 native 任务在文案上区分「中转」。

### 10.6 文件 `files`

- 显式账号选择 + 面包屑 + 列表/卡片。
- 操作按 `can(...)` 启用；缺能力横幅或禁用说明。
- 顶栏上下文可预过滤，但不去掉页内账号选择。

### 10.7 分享 `shares`

- 列表 + 抽屉；复制链接；取消分享确认。
- 密码/期效如实显示；过期状态诚实。

### 10.8 回收站 `recycle`

- 入口始终在导航中。
- 无能力服务商：横幅说明；列表不伪装「空即干净」来自该服务商。
- 恢复/彻底删除需确认；无回收站服务商的删除警告不可恢复。

### 10.9 订阅 `subscriptions` 与新建

- 列表：搜索、分段过滤、⋯、行开抽屉（查看/轻编辑/运行/暂停/删除）。
- **新建：整页**。保存成功回列表并 toast。
- 抽屉危险区删除走 type-to-confirm。

### 10.10 账号 `accounts`

- 列表配额条、状态点。
- 抽屉：配额、检查、重新登录入口、删除 type-to-confirm。
- 新建可用抽屉或页内流程；凭据提交后不明文回显 Cookie。

### 10.11 服务商 `providers`

- 卡片：显示名、版本（adapter manifest 的 `version`，未上报则写「未上报」，不填 0）、健康、延迟（检查后实测）、能力清单（只读开关样式）。
- 检查健康；down 态禁用写入口指引。

### 10.12 令牌 `tokens`

- 列表：label、prefix、scopes 标签、状态、最后使用。
- 新建：选 scopes（`read` / `subscribe` / `download` / `admin`）→ 成功模态明文一次。
- 撤销：type-to-confirm。
- **接线检查：** 与 live 服务端枚举逐项核对后再绑 checkbox value。

### 10.13 设置 `settings`

- 主题；关于/版本 mono。
- 不放假的「即将上线」主按钮。

---

## 11. 禁止事项清单

- 使用 `serif` 或任何衬线字体（含宋体 / Noto Serif / Georgia / Times）作为 UI 字体。

- 禁止用 Vue/React 作为 shell 框架要求（实现锁定 SSR + vanilla）；禁止 Element Plus 等皮肤决定外观。
- 禁止把 `docs/ui-proto/index.html` 当生产页面提供。
- 禁止把原型 hash 路由当作生产唯一路由机制。
- 禁止永久隐藏因能力缺失而不支持的导航入口。
- 禁止前端发明 manifest 未声明的能力或假成功。
- 禁止指标未知时填 `0`。
- 禁止仅用客户端 confirm 完成须审计的服务端破坏性操作。
- 禁止新建订阅用抽屉；禁止详情列表改成强制整页（除非登记例外）。
- 禁止顶栏上下文做成服务商→账号两级。
- 禁止密钥刷新后重显明文。
- 禁止上线假 POST 的计划中按钮。
- 禁止 chrome 渐变、刻度外字号字重、非 52px 三处顶栏、CDN 字体首屏硬依赖。
- 禁止文档/截图含真实 Cookie、密码、token 明文。
- 禁止颜色单独表达状态。
- 禁止在移动卡片上放置全宽红色危险主 CTA。
- 禁止同义混用导航名与状态词（须遵守 §9 表）。

---

## 12. 验收清单

PR / Agent 合并前自检：

- [ ] 深色与浅色 token 齐全且与 §4 一致
- [ ] 侧栏品牌条、页顶栏、抽屉头均为 52px
- [ ] 字号仅 13/14/16/20，字重仅 400/600
- [ ] 间距仅用 s1–s8 刻度（及允许的例外）
- [ ] ≤720px：无侧栏、五键底栏、表格→卡片、抽屉→底 sheet
- [ ] 移动底 sheet 把手真实可拖动/回弹/收起（点击与键盘可用）；抽屉与运行卡片的长错误/路径换行且无横向滚动
- [ ] ≤720px：表单控件 16px；统计提示、审计筛选、搜索最近查询、工具条选择器不裁切；唤醒任务/目标平面成组；触控目标（复选、页签、面包屑、提取码、选择器、summary、目录浏览）≥44px；按压有反馈且 reduce 下取消位移
- [ ] 表格行高亮在固定列与普通列一致（不叠色、过渡同速）；失败行 hover 保留危险底；行焦点为方角 inset 框，无通用 `border-radius` 圆角；鼠标关闭抽屉后行焦点静默、键盘关闭可见
- [ ] 新建订阅为整页；详情为抽屉/sheet
- [ ] 删除订阅/账号/令牌/中转配置有 type-to-confirm
- [ ] 能力缺失：入口可见 + 横幅说明
- [ ] 顶栏上下文为扁平账号 + **全部**
- [ ] 令牌 scopes UI 为 read/subscribe/download/admin（并完成与服务端枚举核对）
- [ ] 无假可点 planned 主按钮
- [ ] 主文案中文；错误码有中文主句
- [ ] 焦点可见；对话层级可 Esc 关闭
- [ ] 密钥仅一次明文
- [ ] 状态点+文字；缺失指标非假 0
- [ ] 与 `docs/ui-proto` 截图对照：shell 色、密度、组件形态一致
- [ ] 未把 proto 当作生产入口
- [ ] SSR/无 JS：核心只读与关键写路径有说明或可达成（接线阶段标注覆盖范围）
- [ ] 对比度抽查主 CTA 与正文
- [ ] 如有偏离，PR 含「UI 设计系统例外」节

---

## 13. 变更流程

### 13.1 改设计

1. 同时更新本文与 `docs/ui-proto/`（视觉变更必须有原型或截图）。
2. 更新日期字段。
3. 若影响安全/数据契约，先改架构设计说明，再改本文。
4. 需要短期偏离：PR 登记例外，写明拆除条件。

### 13.2 效力边界（再声明）

- 安全 / CSRF / 凭据 / 审计 / adapter：**架构赢**。
- 视觉 / IA / 交互 / 文案用词：**本文赢**（除非安全强制例外）。
- 像素对照：**proto 赢**，但冻结决策以本文 §1.4 为准。

### 13.3 接线检查（开放项，非设计 TBD）

下列只允许在实现接线时核对，不重新开放产品决策：

1. 生产 SSR URL 与设计路由名的映射表。
2. 令牌 scope 枚举与 live 服务端完全一致（设计已定为 read / subscribe / download / admin）。
3. SSR 无 JS 覆盖的具体表单集合。

---

## 附录 A. 原型对照速查

| 主题 | 位置 |
| --- | --- |
| Token 与布局 CSS | `docs/ui-proto/src/1-head.html` |
| Shell 节点 | `docs/ui-proto/src/3-body.html` |
| Mock 与 scopes 示例 | `docs/ui-proto/src/4-data.js` |
| 页面渲染 | `docs/ui-proto/src/5-render.js` |
| 路由/抽屉/快捷键 | `docs/ui-proto/src/6-app.js` |
| 说明与有意差异 | `docs/ui-proto/README.md` |
| 截图 | `docs/ui-proto/screenshots/` |
| 当前界面截图 | `docs/media/` |

## 附录 B. z-index 与断点摘要

| 名称 | 值 |
| --- | --- |
| 移动底栏 | 30 |
| 抽屉 scrim / 抽屉 | 40 / 41 |
| 菜单 | 45 |
| 模态 scrim / 模态 | 50 / 51 |
| toast | 60 |
| 侧栏宽 | 232px |
| 页宽 | 1120 / wide 1280 |
| 抽屉宽 | 560px |
| 登录卡宽 | 360px |
| 断点 | 1100px、720px |

## 附录 C. 组件类名索引

`btn` `btn.primary` `btn.danger` `btn.danger-o` `btn.ghost` `btn.sm` `ibtn` `tag` `st` `dot` `seg` `fld` `inp` `tbl` `mcards` `mc` `stats` `stat` `banner` `drawer` `dsec` `danger-zone` `dz` `modal` `menu` `toast` `empty` `prog` `quota` `crumbs` `ctx-switch` `provider-pill` `fut` `futbox` `ni` `sec-h` `mnav` `page` `bar` `bar-actions` `sorth` `is-busy` `is-copied` `shell/app` `side` `main` `content` `kbdp` `login` `secret` `cap-off` `path-mono` `mono`

## 附录 D. 示例：capability-disabled 横幅

```html
<div class="banner amber">
  <!-- icon -->
  <div><b>夸克</b> 未提供回收站能力（capability-disabled），列表仅显示可用服务商的回收站条目。</div>
</div>
```

## 附录 E. 示例：type-to-confirm

确认删除账号时：

1. 标题：删除账号「某名称」？
2. 正文说明后果。
3. 提示：输入 `某名称` 以确认。
4. 输入框 `data-typeconf`；确认按钮在匹配前 `disabled`。
5. 确认按钮 `.btn.danger` 文案「删除账号」。

---

本文结束。实现以本文 + `docs/ui-proto` + `docs/api-*.md` 三者联检；冲突裁决见 §1。
