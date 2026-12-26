// Local preview harness for the UI: seeds a throwaway database with a few
// accounts, subscriptions, runs, downloads and tokens, then serves the real
// routes on http://127.0.0.1:8787 (password: preview).
//
// It exists so visual checks run against the production renderer instead of a
// mock page. Nothing here is imported by the app; the adapters are stubbed.
//
//   node scripts/ui-preview.mjs [--port 8787] [--keep]
//
// The temp directory is removed on exit unless --keep is passed (then the path
// is printed so screenshots can be reproduced).

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db/index.mjs";
import * as settings from "../src/db/repositories/settings.mjs";
import * as runItemsRepo from "../src/db/repositories/run-items.mjs";
import { hashPassword } from "../src/auth/crypto.mjs";
import { createServer } from "../src/web/server.mjs";
import { dashboardData } from "../src/web/views/dashboard.mjs";
import { createProviderRoutes } from "../src/web/routes/providers.mjs";
import { createAccountRoutes } from "../src/web/routes/accounts.mjs";
import { createSubscriptionRoutes } from "../src/web/routes/subscriptions.mjs";
import { createDownloadRoutes } from "../src/web/routes/downloads.mjs";
import { createRelayRoutes } from "../src/web/routes/relays.mjs";
import { createRunRoutes } from "../src/web/routes/runs.mjs";
import { createTokenRoutes } from "../src/web/routes/tokens.mjs";
import { createFileRoutes } from "../src/web/routes/files.mjs";
import { createSettingsRoutes } from "../src/web/routes/settings.mjs";
import { createAuditRoutes } from "../src/web/routes/audit.mjs";
import { createSearchRoutes } from "../src/web/routes/search.mjs";
import { createWebdavRoutes } from "../src/web/routes/webdav.mjs";

const args = process.argv.slice(2);
const portIndex = args.indexOf("--port");
const port = portIndex === -1 ? 8787 : Number(args[portIndex + 1]);
const keep = args.includes("--keep");
const PASSWORD = "preview";
const HOUR = 3600_000;
const now = Date.now();

const dir = mkdtempSync(join(tmpdir(), "pan-ui-preview-"));
mkdirSync(join(dir, "tmp"), { recursive: true });
const { db, close } = openDb({ path: join(dir, "hub.db") });
settings.set(db, "admin_password", hashPassword(PASSWORD));

const config = {
  appSecret: "p".repeat(40),
  dataDir: dir,
  sessionTtlMs: 12 * HOUR,
  port,
  adapterUploadRoot: "/uploads",
  uploadMaxBytes: 8 * 1024 * 1024,
};

const FILES = {
  "/": [
    { name: "纪录片", path: "/纪录片", is_dir: true },
    { name: "剧集", path: "/剧集", is_dir: true },
    { name: "planet.e01.mkv", path: "/planet.e01.mkv", is_dir: false, size: 3_492_544_512, modified_at: now - 6 * HOUR },
    { name: "planet.e02.mkv", path: "/planet.e02.mkv", is_dir: false, size: 3_402_233_856, modified_at: now - 26 * HOUR },
    { name: "notes.md", path: "/notes.md", is_dir: false, size: 4_096, modified_at: now - 72 * HOUR },
  ],
};

// A tiny inline PNG: enough for the drawer to show an <img> and for the poll to
// resolve, without reaching the network.
const QR_STUB = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const client = {
  // The provider page's 检查 button calls this; a stub without it would blank
  // the capability list on every preview check.
  async manifest() {
    return {
      display_name: "百度网盘",
      capabilities: [
        "own.list", "own.share", "own.upload", "own.recycle", "own.search",
        "own.rename", "own.copy", "own.remove", "own.download", "own.mkdir",
        "share.probe", "share.transfer", "account.check", "account.qr",
      ],
    };
  },

  async call(method, path) {
    if (path === "/v1/own/list") { await new Promise((r) => setTimeout(r, 3000)); return { ok: true, entries: FILES["/"], total: FILES["/"].length }; }
    if (path === "/v1/own/search") {
      return {
        ok: true,
        total: 3,
        entries: [
          { path: "/来自：小飞机/豆瓣高分电影 [莫娣 2016].mkv", name: "豆瓣高分电影 [莫娣 2016].mkv", size: 2_222_000_000, is_dir: false, mtime: now - 30 * 24 * HOUR },
          { path: "/来自：小飞机/[豆瓣高分][猎杀时刻 2021][1080p].mkv", name: "[豆瓣高分][猎杀时刻 2021][1080p].mkv", size: 6_800_000_000, is_dir: false, mtime: now - 30 * 24 * HOUR },
          { path: "/Books/tushu/豆瓣高评分小说.rar", name: "豆瓣高评分小说.rar", size: 21_700_000, is_dir: false, mtime: now - 3 * 365 * 24 * HOUR },
        ],
      };
    }
    if (path === "/v1/own/share/list") {
      return {
        ok: true,
        shares: [
          { share_id: "sh-1", share_url: "https://pan.baidu.com/s/1AbCdEf", password: "k3m9", created_at: now - 2 * HOUR, period_days: 7 },
          { share_id: "sh-2", share_url: "https://pan.baidu.com/s/1GhIjKl", created_at: now - 30 * HOUR, period_days: 0 },
        ],
      };
    }
    if (path === "/v1/own/recycle/list") {
      return { ok: true, entries: [{ name: "old.mkv", path: "/old.mkv", id: "k1", is_dir: false }] };
    }
    if (path === "/v1/account/qr/start") {
      return { token: "a".repeat(32), image: QR_STUB, expires_in: 180 };
    }
    if (path === "/v1/account/qr/poll") {
      return { status: "confirmed", credential: "preview-credential-rotated", display_name: "baidu" };
    }
    if (path === "/v1/account/check") {
      return { ok: true, quota_total: 2_199_023_255_552, quota_used: 1_530_000_000_000 };
    }
    return { ok: true };
  },
};

const registry = {
  can: (provider, capability) => provider === "baidu" || capability !== "own.recycle",
  get: () => client,
  list: () => [],
};

// Credentials are not decrypted in the preview, but a share's extract code has to
// come back as itself: the drawer and the detail page render it next to the
// link, and a placeholder there would hide the very thing being checked. Marked
// values are "pwd:<code>"; anything else is an account credential.
const decryptCredential = (value) => (String(value ?? "").startsWith("pwd:")
  ? String(value).slice(4)
  : "preview-credential");

// ---------------------------------------------------------------- fixtures
const insertProvider = db.prepare(
  "INSERT INTO providers(provider,display_name,manifest_json,status,last_seen_at,error,version) VALUES(?,?,?,?,?,?,?)",
);
// baidu reports a version, quark does not: the card must show v1 / 未上报.
insertProvider.run("baidu", "百度网盘", JSON.stringify({ capabilities: ["own.list", "own.share", "own.recycle", "own.upload", "account.qr"], version: "1" }), "ok", now - 40_000, null, "1");
insertProvider.run("quark", "夸克网盘", JSON.stringify({ capabilities: ["own.list", "own.share"] }), "ok", now - 120_000, null, null);

const insertAccount = db.prepare(`INSERT INTO accounts(provider,name,credential_enc,provider_meta_json,status,quota_total,quota_used,last_checked_at,created_at,updated_at)
  VALUES(?,?,?,?,?,?,?,?,?,?)`);
insertAccount.run("baidu", "main", "enc-baidu", "{}", "ok", 2_199_023_255_552, 1_530_000_000_000, now - 25 * 60_000, now - 30 * 24 * HOUR, now);
insertAccount.run("baidu", "backup", "enc-baidu", "{}", "auth_error", 2_199_023_255_552, 240_000_000_000, now - 3 * HOUR, now - 20 * 24 * HOUR, now);
insertAccount.run("quark", "quark-main", "enc-quark", "{}", "ok", 1_099_511_627_776, 210_000_000_000, now - 2 * HOUR, now - 10 * 24 * HOUR, now);

const insertSub = db.prepare(`INSERT INTO subscriptions(
  source_provider,source_account_id,target_provider,target_account_id,name,share_url,pwd_enc,target_dir,
  transfer_mode,keep_source_copy,cron,download_enabled,download_subdir,dedupe_by_md5,enabled,status,status_reason,
  source_save_dir,next_run_at,last_run_at,created_at,updated_at)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

const SUBS = [
  {
    name: "示例纪录片 · 星球", source: 1, target: 1, mode: "native", dir: "/纪录片/星球",
    url: "https://pan.baidu.com/s/1AbCdEf", pwd: "8x4k", cron: "0 */6 * * *", enabled: 1, status: "active",
    reason: null, next: now + 2 * HOUR, last: now - 4 * HOUR,
  },
  {
    name: "剧集自动追更", source: 1, target: 3, mode: "relay", dir: "/剧集", sourceSave: "/中转",
    url: "https://pan.baidu.com/s/1GhIjKl", cron: "30 4 * * *", enabled: 1, status: "active",
    reason: null, next: now + 20 * HOUR, last: now - 5 * HOUR,
  },
  {
    name: "失效示例：旧番合集", source: 1, target: 1, mode: "auto", dir: "/旧番",
    url: "https://pan.baidu.com/s/1DeadLink", cron: "0 3 * * *", enabled: 1, status: "invalid",
    reason: "分享已失效（404）", next: now + 9 * HOUR, last: now - 15 * HOUR,
  },
  {
    name: "已暂停：季度合集", source: 3, target: 3, mode: "native", dir: "/季度",
    url: "https://pan.quark.cn/s/9zZzZz", cron: "0 5 * * 1", enabled: 0, status: "active",
    reason: null, next: null, last: now - 3 * 24 * HOUR,
  },
  {
    // Parked by the runner, not by the operator: the row has to say why.
    name: "已暂停：死链（runner park）", source: 1, target: 1, mode: "native", dir: "/死链",
    url: "https://pan.baidu.com/s/1Gone404", cron: "0 3 * * *", enabled: 0, status: "invalid",
    reason: "分享链接无效或已失效", next: null, last: now - 2 * 24 * HOUR,
  },
];

for (const sub of SUBS) {
  // A relay row must carry its staging dir, or saving it back fails validation.
  insertSub.run(sub.source === 3 ? "quark" : "baidu", sub.source, sub.target === 3 ? "quark" : "baidu", sub.target,
    sub.name, sub.url, sub.pwd ? `pwd:${sub.pwd}` : null, sub.dir, sub.mode, 0, sub.cron, 1, null, sub.dedupe ? 1 : 0,
    sub.enabled, sub.status, sub.reason, sub.sourceSave ?? null, sub.next, sub.last,
    now - 12 * 24 * HOUR, now);
}

const insertItem = db.prepare(`INSERT INTO items(subscription_id,remote_key,source_path,name,size,is_dir,first_seen_at,save_status,download_status,relay_status,local_path)
  VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
insertItem.run(1, "rk-1", "/planet.e01.mkv", "planet.e01.mkv", 3_492_544_512, 0, now - 4 * HOUR, "saved", "running", "disabled", null);
insertItem.run(1, "rk-2", "/planet.e02.mkv", "planet.e02.mkv", 3_402_233_856, 0, now - 4 * HOUR, "saved", "done", "disabled", "/downloads/planet.e02.mkv");
insertItem.run(2, "rk-3", "/剧集/ep01.mkv", "ep01.mkv", 1_073_741_824, 0, now - 5 * HOUR, "saved", "disabled", "uploading", null);

const insertIndex = db.prepare(`INSERT INTO drive_index(provider,account_id,path,name,remote_key,size,md5,is_dir,mtime,keyword,first_seen_at,last_seen_at)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
insertIndex.run("baidu", 1, "/来自：小飞机/豆瓣高分电影 [莫娣 2016].mkv", "豆瓣高分电影 [莫娣 2016].mkv", null, 2_222_000_000, null, 0, now - 30 * 24 * HOUR, "豆瓣", now - 30 * 24 * HOUR, now - 2 * HOUR);
insertIndex.run("baidu", 1, "/来自：小飞机/[豆瓣高分][猎杀时刻 2021][1080p].mkv", "[豆瓣高分][猎杀时刻 2021][1080p].mkv", null, 6_800_000_000, null, 0, now - 30 * 24 * HOUR, "豆瓣", now - 30 * 24 * HOUR, now - 2 * HOUR);
insertIndex.run("baidu", 1, "/Books/tushu/豆瓣高评分小说.rar", "豆瓣高评分小说.rar", null, 21_700_000, null, 0, now - 3 * 365 * 24 * HOUR, "豆瓣", now - 3 * 365 * 24 * HOUR, now - 2 * HOUR);

const insertDownload = db.prepare(`INSERT INTO downloads(item_id,provider,account_id,remote_path,state,bytes_done,bytes_total,speed_bps,attempts,local_path,error,updated_at)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
insertDownload.run(1, "baidu", 1, "/planet.e01.mkv", "running", 1_180_000_000, 3_492_544_512, 12_400_000, 0, null, null, now);
insertDownload.run(2, "baidu", 1, "/planet.e02.mkv", "done", 3_402_233_856, 3_402_233_856, null, 0, "/downloads/planet.e02.mkv", null, now - HOUR);
insertDownload.run(3, "baidu", 1, "/剧集/ep01.mkv", "failed", 0, 1_073_741_824, null, 3, null, "下载句柄过期（31066）", now - 2 * HOUR);

const insertRelay = db.prepare(`INSERT INTO relay_jobs(item_id,subscription_id,source_provider,source_account_id,target_provider,target_account_id,source_path,target_path,staging_path,state,bytes_done,bytes_total,attempts,error,updated_at)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
insertRelay.run(3, 2, "baidu", 1, "quark", 3, "/剧集/ep01.mkv", "/剧集/ep01.mkv", "/中转/ep01.mkv", "uploading", 734_003_200, 1_073_741_824, 0, null, now - 10 * 60_000);
insertRelay.run(1, 1, "baidu", 1, "quark", 3, "/planet.e01.mkv", "/纪录片/planet.e01.mkv", "/中转/planet.e01.mkv", "uploaded", 3_492_544_512, 3_492_544_512, 0, null, now - 3 * HOUR);

const insertRun = db.prepare(`INSERT INTO runs(subscription_id,trigger,started_at,finished_at,status,stats_json,error,detail_version)
  VALUES(?,?,?,?,?,?,?,1)`);
const RUNS = [
  [1, "cron", now - 4 * HOUR, now - 4 * HOUR + 92_000, "ok", { discovered: 8, newItems: 2, saved: 2, relayed: 0, skipped: 6, failed: 0 }, null],
  [2, "manual", now - 5 * HOUR, now - 5 * HOUR + 240_000, "partial", { discovered: 12, newItems: 1, saved: 1, relayed: 1, skipped: 10, failed: 1 }, "1 项转存失败：文件名过长"],
  [1, "cron", now - 10 * HOUR, now - 10 * HOUR + 61_000, "ok", { discovered: 6, newItems: 0, saved: 0, skipped: 6, failed: 0 }, null],
  [3, "cron", now - 15 * HOUR, now - 15 * HOUR + 8_000, "failed", { discovered: 0, newItems: 0, saved: 0, skipped: 0, failed: 0 }, "分享已失效（404）"],
];
const runIds = [];
for (const [subscriptionId, trigger, startedAt, finishedAt, status, stats, error] of RUNS) {
  runIds.push(Number(insertRun.run(subscriptionId, trigger, startedAt, finishedAt, status, JSON.stringify(stats), error).lastInsertRowid));
}

// 运行明细种子：让 /runs 的抽屉和 /runs/:id 在预览里也有真实内容。
runItemsRepo.record(db, runIds[0], {
  itemId: 1, remoteKey: "rk-1", name: "planet.e01.mkv", size: 3_492_544_512,
  sourcePath: "/planet.e01.mkv", outcome: "saved",
  savedPath: "/纪录片/星球/planet.e01.mkv", downloadId: 1,
});
runItemsRepo.record(db, runIds[0], {
  itemId: 2, remoteKey: "rk-2", name: "planet.e02.mkv", size: 3_402_233_856,
  sourcePath: "/planet.e02.mkv", outcome: "saved",
  savedPath: "/纪录片/星球/planet.e02.mkv", downloadId: 2,
});
runItemsRepo.record(db, runIds[1], {
  itemId: 3, remoteKey: "rk-3", name: "ep01.mkv", size: 1_073_741_824,
  sourcePath: "/剧集/ep01.mkv", outcome: "relayed",
  savedPath: "/中转/ep01.mkv", targetPath: "/剧集/ep01.mkv", relayId: 1,
});

// A handful of audit rows so the page has something to read in the preview: the
// shapes match what the routes actually write (keys, arrays, a long value).
const insertAudit = db.prepare(
  "INSERT INTO audit_log(actor, action, payload_json, result, created_at) VALUES(?,?,?,?,?)",
);
insertAudit.run("admin", "subscription.update", JSON.stringify({ subscriptionId: 2, dedupeByMd5: 1, name: "剧集自动追更" }), "ok", now - 6 * 60_000);
insertAudit.run("admin", "account.check", JSON.stringify({ accountId: 2, provider: "baidu", method: "api" }), "ok", now - 14 * 60_000);
insertAudit.run("token:MCP · Cursor", "mcp.call", JSON.stringify({ tool: "enqueue_download", args: { provider: "baidu", paths: ["/剧集/ep01.mkv", "/剧集/ep02.mkv"] } }), "denied", now - 26 * 60_000);
insertAudit.run("admin", "subscription.run", JSON.stringify({ subscriptionId: 3, error: "分享已失效（404）" }), "error", now - 40 * 60_000);
insertAudit.run("token:MCP · Cursor", "mcp.call", JSON.stringify({ tool: "list_subscriptions", args: { limit: 50, provider: "baidu" } }), "ok", now - 52 * 60_000);

const insertToken = db.prepare("INSERT INTO tokens(label,prefix,hash,role,created_at,last_used_at,revoked_at) VALUES(?,?,?,?,?,?,?)");
insertToken.run("MCP · Cursor", "psch_7fa2", "hash-preview-1", "agent", now - 20 * 24 * HOUR, now - 3 * HOUR, null);
insertToken.run("自动化 · 定时脚本", "psch_31bd", "hash-preview-2", "admin", now - 40 * 24 * HOUR, now - 2 * 24 * HOUR, null);
insertToken.run("旧令牌", "psch_09fe", "hash-preview-3", "agent", now - 90 * 24 * HOUR, null, now - 30 * 24 * HOUR);

// ---------------------------------------------------------------- server
const services = {
  routes: [
    ...createProviderRoutes(),
    ...createAccountRoutes({ registry }),
    ...createSubscriptionRoutes({ runner: { async run() {} } }),
    ...createDownloadRoutes(),
    ...createRelayRoutes(),
    ...createRunRoutes(),
    ...createTokenRoutes(),
    ...createFileRoutes({ db, registry, config, uploadDir: join(dir, "tmp"), decryptCredential }),
    ...createAuditRoutes(),
    ...createSearchRoutes({ db, registry, decryptCredential }),
    ...createSettingsRoutes(),
    ...createWebdavRoutes(),
  ],
  registry,
  decryptCredential,
  dashboard: dashboardData,
  runner: { async run() {} },
};

const app = createServer({ config, db, services });
const server = await app.listen(port);

console.log(`preview: http://127.0.0.1:${server.address().port}  user=admin password=${PASSWORD}`);
if (keep) console.log(`data dir kept at ${dir}`);

async function shutdown() {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  close();
  if (!keep) rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
