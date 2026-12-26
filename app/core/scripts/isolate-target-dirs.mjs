// 给「所有订阅都写 /我的转存」这种平铺目标目录做隔离：用本机已有的目录索引
// （dir-suggest 的 collectDirs + rankDirs）按订阅名模糊匹配最相关的目录。
//
// 不扫网盘：候选目录全部来自数据库里已存的路径，一次查询即可。
// 优先用「该订阅已存条目所在目录」，其次用名称模糊匹配；两样都没有就不动（不猜）。
// 默认只读；APPLY=1 才写库。
//
// 为什么用「已存条目所在目录」当证据、而不是名称模糊匹配：试运行里「老友记」被
// 模糊匹配到「幻视任务/4K」，纯名称不足以指路；而「这条订阅的 452 个文件就在这个
// 目录里」是硬证据。改名后 target_dir = 该目录，分享里的相对路径接在后面，正好等于
// 已存路径 —— 今后写入落在原地，不会产生第二份（已用 verify 核对 24/24 全部前缀匹配）。
import { join } from "node:path";
import { loadConfig } from "./src/config.mjs";
import { openDb } from "./src/db/index.mjs";
import { collectDirs, rankDirs } from "./src/domain/dir-suggest.mjs";
import * as subsRepo from "./src/db/repositories/subscriptions.mjs";

const config = loadConfig();
const { db } = openDb({ path: join(config.dataDir, "hub.db") });
const dryRun = process.env.APPLY !== "1";

// 只有「所有订阅共用的顶层目录」才算需要隔离；已经有自己目录的不动。
const FLAT = new Set(["/", "/我的转存"]);
const candidates = collectDirs(db).filter((dir) => !FLAT.has(dir));
console.log(JSON.stringify({ knownDirs: candidates.length, dryRun }));

const topParent = (subscriptionId) => {
  const counts = new Map();
  const rows = db.prepare(
    "SELECT saved_path FROM items WHERE subscription_id=? AND saved_path IS NOT NULL",
  ).all(subscriptionId);
  for (const row of rows) {
    const path = String(row.saved_path);
    const cut = path.lastIndexOf("/");
    if (cut <= 0) continue;
    // 只要顶层那一层：/我的转存/<这一层>/...
    const rest = path.slice(1).split("/");
    if (rest.length < 2) continue;
    const top = `/${rest[0]}/${rest[1]}`;
    if (FLAT.has(top)) continue;
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0];
  return best ? { dir: best[0], count: best[1] } : null;
};

const plan = [];
let skippedInactive = 0;
let skippedNoEvidence = 0;
for (const sub of subsRepo.list(db)) {
  if (!FLAT.has(sub.target_dir)) continue;
  // 已停车/失效的订阅不会再运行，改它的目录只会制造噪声。
  if (sub.status !== "active") { skippedInactive += 1; continue; }
  const own = topParent(sub.id);
  const ranked = rankDirs(candidates, sub.name, { limit: 3 });
  // 只接受「有实据」的建议：内容确实存在这个目录里。纯名称模糊匹配容易指到
  // 别人家的目录（试运行里「老友记」就被指到「幻视任务/4K」），一律不采用。
  if (!own) { skippedNoEvidence += 1; plan.push({ id: sub.id, name: sub.name, from: sub.target_dir, to: null, own, ranked }); continue; }
  plan.push({ id: sub.id, name: sub.name, from: sub.target_dir, to: own.dir, own, ranked });
}

for (const entry of plan) {
  const why = entry.own ? `已存 ${entry.own.count} 条于此` : `名称模糊匹配 ${JSON.stringify(entry.ranked)}`;
  console.log(`#${entry.id} ${String(entry.name).slice(0, 20)} ${entry.from} -> ${entry.to ?? "(保持不动)"}   ${why}`);
}
console.log(JSON.stringify({
  needIsolation: plan.length,
  withEvidence: plan.filter((entry) => entry.to).length,
  skippedInactive,
  skippedNoEvidence,
  without: plan.filter((entry) => !entry.to).map((entry) => entry.id),
}));

if (dryRun) process.exit(0);

let changed = 0;
for (const entry of plan) {
  if (!entry.to || entry.to === entry.from) continue;
  subsRepo.update(db, entry.id, { target_dir: entry.to });
  changed += 1;
}
console.log(JSON.stringify({ changed }));
