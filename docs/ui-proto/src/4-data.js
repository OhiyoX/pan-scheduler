<script>
/* Pan Scheduler (网盘调度器) — UI prototype
   Mock data only. Baidu + Quark multi-cloud pan: watch shares → incremental transfer → relay → NAS download.
   No real credentials / tokens. */
"use strict";
const NOW = new Date("2026-10-31T17:20:00+08:00");
const VERSION = "0.9.2-proto";
const H = 3600e3, D = 24 * H, M = 60e3;
const ago = (ms) => new Date(NOW - ms).toISOString();

const PROVIDERS = [
  { id: "baidu", name: "百度网盘", short: "百度", color: "baidu",
    caps: { files: 1, shares: 1, recycle: 1, download: 1, relay: 1, subscribe: 1 },
    health: "ok", latencyMs: 186, lastCheck: ago(4 * M), api: "pcs.baidu.com" },
  { id: "quark", name: "夸克网盘", short: "夸克", color: "quark",
    caps: { files: 1, shares: 1, recycle: 0, download: 1, relay: 1, subscribe: 1 },
    health: "amber", latencyMs: 940, lastCheck: ago(6 * M), api: "drive.quark.cn",
    healthNote: "分享解析偶发超时" },
];

const ACCOUNTS = [
  { id: "acc_bd_01", provider: "baidu", label: "主号 · 家庭", username: "hiyo_home",
    status: "ok", vip: "SVIP", usedBytes: 1.82e12, totalBytes: 5e12,
    cookiesFresh: true, lastCheck: ago(12 * M), createdAt: ago(120 * D),
    note: "日常转存与订阅" },
  { id: "acc_bd_02", provider: "baidu", label: "备用 · 下载", username: "hiyo_dl",
    status: "amber", vip: "普通", usedBytes: 4.1e11, totalBytes: 2e12,
    cookiesFresh: false, lastCheck: ago(2 * D), createdAt: ago(45 * D),
    note: "Cookie 将过期，需重新登录" },
  { id: "acc_qk_01", provider: "quark", label: "夸克主号", username: "hiyo.qk",
    status: "ok", vip: "SVIP", usedBytes: 6.4e11, totalBytes: 2e12,
    cookiesFresh: true, lastCheck: ago(8 * M), createdAt: ago(60 * D),
    note: "中转目标 / 夸克订阅" },
];

const SUBSCRIPTIONS = [
  { id: "sub_01", name: "示例纪录片合集", status: "active", cron: "0 */6 * * *", cronLabel: "每 6 小时",
    source: { provider: "baidu", kind: "share", url: "https://pan.baidu.com/s/1xAbCdEf", pwd: "a1b2", title: "自然纪录片·2026" },
    target: { provider: "baidu", accountId: "acc_bd_01", path: "/转存/纪录片" },
    mode: "native", lastRun: ago(3 * H), nextRun: ago(-3 * H), lastResult: "ok", lastAdded: 2, createdAt: ago(30 * D) },
  { id: "sub_02", name: "夸克→百度 中转：开源镜像", status: "active", cron: "30 2 * * *", cronLabel: "每天 02:30",
    source: { provider: "quark", kind: "share", url: "https://pan.quark.cn/s/qk9f2a", pwd: "", title: "OSS mirrors" },
    target: { provider: "baidu", accountId: "acc_bd_01", path: "/中转/开源" },
    mode: "relay", lastRun: ago(14 * H), nextRun: ago(-10 * H), lastResult: "ok", lastAdded: 0, createdAt: ago(18 * D) },
  { id: "sub_03", name: "自动模式 · 课程资料", status: "paused", cron: "0 9,21 * * *", cronLabel: "每天 09:00 / 21:00",
    source: { provider: "baidu", kind: "share", url: "https://pan.baidu.com/s/1CourseX", pwd: "edu8", title: "CSAPP 课件" },
    target: { provider: "baidu", accountId: "acc_bd_01", path: "/学习/CSAPP" },
    mode: "auto", lastRun: ago(5 * D), nextRun: null, lastResult: "skipped", lastAdded: 0, createdAt: ago(40 * D) },
  { id: "sub_04", name: "临时分享 · 失效测试", status: "error", cron: "0 * * * *", cronLabel: "每小时",
    source: { provider: "baidu", kind: "share", url: "https://pan.baidu.com/s/1DeadLink", pwd: "xxxx", title: "（分享已失效）" },
    target: { provider: "baidu", accountId: "acc_bd_02", path: "/临时" },
    mode: "native", lastRun: ago(55 * M), nextRun: ago(-5 * M), lastResult: "error", lastError: "分享不存在或已取消", lastAdded: 0, createdAt: ago(7 * D) },
];

const FILES = {
  "baidu:acc_bd_01:/": [
    { id: "f1", name: "转存", type: "dir", size: 0, mtime: ago(3 * H), count: 12 },
    { id: "f2", name: "中转", type: "dir", size: 0, mtime: ago(14 * H), count: 4 },
    { id: "f3", name: "学习", type: "dir", size: 0, mtime: ago(5 * D), count: 8 },
    { id: "f4", name: "NAS同步", type: "dir", size: 0, mtime: ago(1 * D), count: 3 },
    { id: "f5", name: "readme.txt", type: "file", size: 2400, mtime: ago(20 * D) },
  ],
  "baidu:acc_bd_01:/转存": [
    { id: "f10", name: "纪录片", type: "dir", size: 0, mtime: ago(3 * H), count: 6 },
    { id: "f11", name: "临时", type: "dir", size: 0, mtime: ago(2 * D), count: 1 },
  ],
  "baidu:acc_bd_01:/转存/纪录片": [
    { id: "f20", name: "地球脉动 S01E01.mkv", type: "file", size: 4.2e9, mtime: ago(3 * H) },
    { id: "f21", name: "地球脉动 S01E02.mkv", type: "file", size: 3.9e9, mtime: ago(3 * H) },
    { id: "f22", name: "封面.jpg", type: "file", size: 1.2e6, mtime: ago(4 * H) },
  ],
  "quark:acc_qk_01:/": [
    { id: "q1", name: "来自分享", type: "dir", size: 0, mtime: ago(1 * D), count: 5 },
    { id: "q2", name: "中转暂存", type: "dir", size: 0, mtime: ago(14 * H), count: 2 },
    { id: "q3", name: "相册备份", type: "dir", size: 0, mtime: ago(10 * D), count: 40 },
  ],
};

const SHARES = [
  { id: "sh_01", provider: "baidu", accountId: "acc_bd_01", title: "家庭相册精选", url: "https://pan.baidu.com/s/1MyShare", pwd: "home", files: 28, expires: null, createdAt: ago(15 * D), views: 12 },
  { id: "sh_02", provider: "quark", accountId: "acc_qk_01", title: "临时分享 · 安装包", url: "https://pan.quark.cn/s/tmp99", pwd: "", files: 3, expires: ago(-2 * D), createdAt: ago(3 * D), views: 4 },
];

const RECYCLE = [
  { id: "rc_01", provider: "baidu", accountId: "acc_bd_01", name: "旧备份.zip", size: 8.4e8, deletedAt: ago(2 * D), remainDays: 8 },
  { id: "rc_02", provider: "baidu", accountId: "acc_bd_01", name: "草稿文件夹", type: "dir", size: 0, deletedAt: ago(6 * D), remainDays: 4 },
];

const DOWNLOADS = [
  { id: "dl_01", name: "地球脉动 S01E01.mkv", provider: "baidu", accountId: "acc_bd_01",
    path: "/转存/纪录片/地球脉动 S01E01.mkv", dest: "NAS://media/docs",
    status: "running", progress: 0.62, size: 4.2e9, speed: 12.4e6, etaSec: 128, startedAt: ago(8 * M) },
  { id: "dl_02", name: "OSS mirrors / golang-1.23.linux.tar.gz", provider: "baidu", accountId: "acc_bd_01",
    path: "/中转/开源/golang-1.23.linux.tar.gz", dest: "NAS://archive/oss",
    status: "queued", progress: 0, size: 1.4e8, speed: 0, etaSec: null, startedAt: null },
  { id: "dl_03", name: "课程 PDF 合集.zip", provider: "baidu", accountId: "acc_bd_01",
    path: "/学习/CSAPP/合集.zip", dest: "NAS://docs",
    status: "done", progress: 1, size: 2.1e8, speed: 0, etaSec: 0, startedAt: ago(2 * H), finishedAt: ago(90 * M) },
  { id: "dl_04", name: "失败重试样例.bin", provider: "quark", accountId: "acc_qk_01",
    path: "/来自分享/bad.bin", dest: "NAS://tmp",
    status: "error", progress: 0.18, size: 5e8, speed: 0, etaSec: null, startedAt: ago(1 * D), error: "目标磁盘空间不足" },
];

const RELAYS = [
  { id: "rl_01", name: "夸克→百度 · OSS mirrors", status: "idle",
    from: { provider: "quark", accountId: "acc_qk_01", path: "/中转暂存/OSS" },
    to: { provider: "baidu", accountId: "acc_bd_01", path: "/中转/开源" },
    lastRun: ago(14 * H), transferred: 3, bytes: 2.8e9 },
  { id: "rl_02", name: "百度→夸克 · 相册备份", status: "running",
    from: { provider: "baidu", accountId: "acc_bd_01", path: "/NAS同步/相册" },
    to: { provider: "quark", accountId: "acc_qk_01", path: "/相册备份" },
    lastRun: ago(20 * M), transferred: 12, bytes: 4.1e8, progress: 0.44 },
];

const RUNS = [
  { id: "run_101", kind: "subscription", refId: "sub_01", refName: "示例纪录片合集", status: "ok",
    startedAt: ago(3 * H), finishedAt: ago(3 * H - 4 * M), added: 2, skipped: 11, error: null, mode: "native" },
  { id: "run_100", kind: "relay", refId: "rl_01", refName: "夸克→百度 · OSS mirrors", status: "ok",
    startedAt: ago(14 * H), finishedAt: ago(14 * H - 22 * M), added: 0, skipped: 3, error: null, mode: "relay" },
  { id: "run_099", kind: "download", refId: "dl_03", refName: "课程 PDF 合集.zip", status: "ok",
    startedAt: ago(2 * H), finishedAt: ago(90 * M), added: 1, skipped: 0, error: null, mode: "nas" },
  { id: "run_098", kind: "subscription", refId: "sub_04", refName: "临时分享 · 失效测试", status: "error",
    startedAt: ago(55 * M), finishedAt: ago(54 * M), added: 0, skipped: 0, error: "分享不存在或已取消", mode: "native" },
  { id: "run_097", kind: "subscription", refId: "sub_02", refName: "夸克→百度 中转：开源镜像", status: "ok",
    startedAt: ago(38 * H), finishedAt: ago(38 * H - 18 * M), added: 1, skipped: 0, error: null, mode: "relay" },
  { id: "run_096", kind: "check", refId: "acc_bd_02", refName: "备用 · 下载", status: "amber",
    startedAt: ago(2 * D), finishedAt: ago(2 * D - 20e3), added: 0, skipped: 0, error: "Cookie 将在 3 天内过期", mode: "health" },
];

const TOKENS = [
  { id: "tok_mcp_01", label: "MCP · Claude Desktop", prefix: "psch_a91f", scopes: ["read", "subscribe", "download"],
    createdAt: ago(20 * D), lastUsed: ago(25 * M), status: "active" },
  { id: "tok_api_02", label: "CI 脚本", prefix: "psch_c22e", scopes: ["read"],
    createdAt: ago(9 * D), lastUsed: ago(3 * D), status: "active" },
  { id: "tok_old_03", label: "旧测试", prefix: "psch_00aa", scopes: ["read", "admin"],
    createdAt: ago(60 * D), lastUsed: null, status: "revoked" },
];

const MODE_LABEL = { native: "原生转存", relay: "跨盘中转", auto: "自动选择", nas: "NAS 下载", health: "健康检查" };
const SUB_ST = { active: ["运行中", "ok"], paused: ["已暂停", "off"], error: ["异常", "danger"] };
const DL_ST = { running: ["下载中", "acc"], queued: ["排队", "off"], done: ["完成", "ok"], error: ["失败", "danger"], paused: ["暂停", "amber"] };
const RUN_ST = { ok: ["成功", "ok"], error: ["失败", "danger"], amber: ["警告", "amber"], running: ["进行中", "acc"] };
const KIND_LABEL = { subscription: "订阅", relay: "中转", download: "下载", check: "检查" };
</script>
