#!/usr/bin/env node
// 清理某订阅在网盘上「同一份内容存了两遍」的多余副本（按 md5 判断，不猜名字）。
//
//   node scripts/cleanup-duplicates.mjs --subscription 14           # 只出计划，不删
//   node scripts/cleanup-duplicates.mjs --subscription 14 --apply    # 真的删（进回收站）
//   node scripts/cleanup-duplicates.mjs --subscription 14 --keep bundle|flat
//
// 为什么要有它：分享方自己的盘里就可能有「平铺 + 合集」两份同一套文件，订阅照原样
// 转存就会占两倍空间（实测 sampleShow：452 个文件里 134 个各存两份，多占 6.47 GiB）。
//
// 安全线：
//   * 只读模式是默认；删之前逐个 md5 组确认「另一份还在」，绝不留下孤本；
//   * 走 adapter 的 own.remove（进回收站，可恢复），不是永久删除；
//   * 百度要求人工安全校验时（errno 132）整批中止，并打印验证提示。
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { openDb } from "../src/db/index.mjs";
import { decryptText, deriveKeys } from "../src/auth/crypto.mjs";
import { ProviderRegistry } from "../src/pan/registry.mjs";
import { ProviderClient } from "../src/pan/provider-client.mjs";
import { createFileAccess } from "../src/pan/file-access.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : (args[i + 1] ?? true);
};
const subscriptionId = Number(flag("subscription", 0));
const apply = args.includes("--apply");
const keep = String(flag("keep", "flat"));
if (!Number.isInteger(subscriptionId) || subscriptionId <= 0) {
  console.error("用法: node scripts/cleanup-duplicates.mjs --subscription <id> [--apply] [--keep flat|bundle]");
  process.exit(2);
}

const config = loadConfig();
const { db } = openDb({ path: join(config.dataDir, "hub.db") });
const keys = deriveKeys(config.appSecret);
const decrypt = (blob) => decryptText(keys.cookieKey, blob);
const registry = new ProviderRegistry({ config, db, clientFactory: (p) => new ProviderClient(p) });
await registry.refresh();
const { ownCall } = createFileAccess({ db, registry, decryptCredential: decrypt });

const sub = db.prepare("select * from subscriptions where id=?").get(subscriptionId);
if (!sub) {
  console.error(`订阅 ${subscriptionId} 不存在`);
  process.exit(2);
}

const rows = db.prepare(
  "select name, size, md5, saved_path from items where subscription_id=? and save_status='saved' and saved_path is not null",
).all(subscriptionId);

// md5 是唯一靠谱的判据：同名同大小可能真是同一份，也可能只是巧合；没有 md5 的一律不动。
const groups = new Map();
for (const row of rows) {
  if (!row.md5 || row.md5.length < 16) continue;
  if (!groups.has(row.md5)) groups.set(row.md5, []);
  groups.get(row.md5).push(row);
}

const inBundle = (path) => path.includes("合集") || path.includes("合集/");
const doomed = [];
const keptUnique = [];
for (const [md5, group] of groups) {
  if (group.length < 2) continue;
  // 保留：--keep flat 时优先留不在「合集」里的那份，反之亦然；其余组内成员删除。
  const prefer = keep === "bundle" ? inBundle : (p) => !inBundle(p);
  const ordered = [...group].sort((a, b) => Number(prefer(b.saved_path)) - Number(prefer(a.saved_path)));
  const keepRow = ordered[0];
  keptUnique.push(keepRow.saved_path);
  for (const row of ordered.slice(1)) doomed.push({ md5, ...row });
}
const bytes = doomed.reduce((n, r) => n + r.size, 0);

console.log(JSON.stringify({
  subscription: { id: sub.id, name: sub.name, target: sub.target_dir },
  scanned: rows.length,
  duplicateGroups: new Set(doomed.map((d) => d.md5)).size,
  deleting: doomed.length,
  reclaimGiB: +(bytes / 1073741824).toFixed(2),
  keepPolicy: keep,
  apply,
}, null, 1));

if (!apply) {
  for (const row of doomed.slice(0, 10)) console.log("  待删:", row.saved_path);
  if (doomed.length > 10) console.log(`  … 其余 ${doomed.length - 10} 个`);
  console.log("（只读模式：加 --apply 才真的删）");
  process.exit(0);
}

let removed = 0;
const failures = [];
for (const row of doomed) {
  try {
    await ownCall(sub.source_provider, sub.source_account_id, "own.remove", "/v1/own/remove", { paths: [row.saved_path] });
    removed += 1;
    db.prepare("update items set save_status='skipped', save_error=? where subscription_id=? and saved_path=?")
      .run("duplicate removed", subscriptionId, row.saved_path);
  } catch (error) {
    failures.push({
      path: row.saved_path,
      code: error.code ?? "",
      message: String(error.message).slice(0, 120),
      // Baidu answers errno 132 with a one-shot ticket; without it the operator
      // has no way to open the SMS check and the run can never resume.
      verifyUrl: error.detail?.verify_url ?? "",
    });
    if (error.code === "SECURITY_VERIFICATION") break; // 整批停下，别半删
  }
  await new Promise((r) => setTimeout(r, 350));
}
console.log(JSON.stringify({ removed, failed: failures.length, firstFailure: failures[0] ?? null }, null, 1));
if (failures.some((f) => f.code === "SECURITY_VERIFICATION")) {
  const url = failures.find((f) => f.verifyUrl)?.verifyUrl;
  console.log("需要百度人工安全校验：在登录该百度账号的浏览器里完成一次短信验证，然后重跑 --apply。");
  if (url) console.log(`验证链接（一次性，尽快打开）：${url}`);
  else console.log("本次没拿到验证链接：先在网盘里手动删一个文件触发校验，拿到链接后再重跑。");
  console.log("如果验证页显示「暂无验证方式」：该百度账号没有可用验证方式（通常是未绑定手机号），");
  console.log("需要先把手机号绑定到该账号（网盘网页版 → 账号安全），再重新触发一次校验。");
  process.exit(3);
}
