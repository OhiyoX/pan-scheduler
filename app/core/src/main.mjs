import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.mjs";
import { openDb } from "./db/index.mjs";
import { decryptText, deriveKeys, hashPassword } from "./auth/crypto.mjs";
import * as settings from "./db/repositories/settings.mjs";
import { ensureChain } from "./db/repositories/audit.mjs";
import { prune } from "./maintenance/audit-retention.mjs";
import { cleanup } from "./maintenance/token-cleanup.mjs";
import { recover } from "./db/repositories/runs.mjs";
import { ProviderRegistry } from "./pan/registry.mjs";
import { ProviderClient } from "./pan/provider-client.mjs";
import { createRunner } from "./pipeline/runner.mjs";
import { createBatchWake } from "./pipeline/batch-wake.mjs";
import { createDownloadWorker } from "./pipeline/download-worker.mjs";
import { createRelayWorker } from "./pipeline/relay-worker.mjs";
import { createScheduler } from "./pipeline/scheduler.mjs";
import { createAccountChecker } from "./pan/account-check.mjs";
import { createIndexSweeper } from "./pipeline/index-sweeper.mjs";
import { createServer } from "./web/server.mjs";
import { dashboardData } from "./web/views/dashboard.mjs";
import { createProviderRoutes } from "./web/routes/providers.mjs";
import { createAccountRoutes } from "./web/routes/accounts.mjs";
import { createAccountRoutes as createMyAccountRoutes } from "./web/routes/account.mjs";
import { createSubscriptionRoutes } from "./web/routes/subscriptions.mjs";
import { createDownloadRoutes } from "./web/routes/downloads.mjs";
import { createRelayRoutes } from "./web/routes/relays.mjs";
import { createRunRoutes } from "./web/routes/runs.mjs";
import { createTokenRoutes } from "./web/routes/tokens.mjs";
import { createUserRoutes } from "./web/routes/users.mjs";
import { createOAuthAdminRoutes } from "./web/routes/oauth.mjs";
import { createSecurityRoutes } from "./web/routes/security.mjs";
import { createSessionRoutes } from "./web/routes/sessions.mjs";
import { createAuditRoutes } from "./web/routes/audit.mjs";
import { createFileRoutes } from "./web/routes/files.mjs";
import { createSettingsRoutes } from "./web/routes/settings.mjs";
import { createSearchRoutes } from "./web/routes/search.mjs";
import { createDavInternalHandler } from "./web/routes/dav-internal.mjs";
import { createWakeRoutes } from "./web/routes/wake.mjs";
import { createWebdavRoutes } from "./web/routes/webdav.mjs";
import { syncUsersFile } from "./web/webdav-users.mjs";
import { sweepUploads } from "./util/upload.mjs";
import { createNotifier } from "./util/notify.mjs";
import { info, warn, error, log } from "./util/log.mjs";

const config = loadConfig();
const { db, close } = openDb({ path: join(config.dataDir, "hub.db") });

// A database written before the hash chain existed gets one backfill here; a
// later write would also do it lazily, but doing it at boot makes the head
// valid before any request can read /audit.
const sealed = ensureChain(db);
if (sealed > 0) info("audit.chain.backfilled", { rows: sealed });

// users.json is derived from webdav_credentials. Rewrite it at boot so a crash
// between a credential commit and its file write cannot leave the gateway
// trusting a user the table dropped (or missing one it still has) -- the next
// credential change may never come. An export that fails here stops the boot:
// starting with a file that disagrees with the table is the worse failure.
try {
  syncUsersFile(db, config);
} catch (err) {
  error("webdav.users.boot_export_failed", { error: err });
  throw err;
}

// 上传先落到 <dataDir>/tmp；adapter 通过 ADAPTER_UPLOAD_ROOT 看到同一个目录。
const uploadDir = join(config.dataDir, "tmp");
mkdirSync(uploadDir, { recursive: true });
try {
  const removed = await sweepUploads(uploadDir);
  if (removed > 0) info("uploads.swept", { removed });
} catch (err) {
  warn("uploads.sweep_failed", { error: err.message });
}

// 首次启动用 ADMIN_PASSWORD 初始化管理员密码；之后只认库里已存的 scrypt 哈希。
if (!settings.get(db, "admin_password")) {
  if (!config.adminPassword) throw new Error("ADMIN_PASSWORD is required on first boot");
  settings.set(db, "admin_password", hashPassword(config.adminPassword));
  info("admin.password.initialized");
}

const recovered = recover(db);
if (recovered.runs || recovered.downloads || recovered.relays) info("runs.recovered", recovered);

// 适配器可以先于本服务启动；首次刷新失败只记录，HTTP 仍会起来。
const registry = new ProviderRegistry({
  config,
  db,
  clientFactory: (provider) => new ProviderClient(provider),
});
try {
  await registry.refresh();
} catch (err) {
  warn("providers.refresh_failed", { error: err.message });
}

const notifier = createNotifier({ webhookUrl: config.notifyWebhookUrl, log: warn });
const keys = deriveKeys(config.appSecret);
const decryptCredential = (blob) => decryptText(keys.cookieKey, blob);
// 批次唤醒：背景攒批，静默 90 秒后判一次。它只是旁听者，坏了也不影响调度。
const batchWake = createBatchWake({
  db, log, decryptToken: (blob) => decryptText(keys.wakerKey, blob),
});

const runner = createRunner({ db, registry, notifier, decryptCredential, log, batchWake });
const downloads = createDownloadWorker({
  db, registry, notifier, downloadRoot: config.downloadRoot, decryptCredential, log, batchWake,
});
const relays = createRelayWorker({
  db, registry, notifier, downloadRoot: config.downloadRoot, decryptCredential, log, batchWake,
});
const scheduler = createScheduler({ db, runner, log });
// 账号检查以前只有「点一下」这一个入口，于是 /accounts 的「最近检查」会永远停在
// 最后一次手点的时间。这个 checker 每 6 小时把过期的账号过一遍（语义与
// POST /api/v1/accounts/:id/check 一致）。
const accountChecker = createAccountChecker({
  db, registry, decryptCredential, notifier, log,
});
// The drive index grows from searches, not from a crawl; this is the slow
// background part of it (a few keywords every few hours).
const indexSweeper = createIndexSweeper({ db, registry, decryptCredential, log });

const internalDav = createDavInternalHandler({ db, config, registry, decryptCredential });

const routes = [
  ...createProviderRoutes(),
  ...createAccountRoutes(),
  ...createMyAccountRoutes(),
  ...createSubscriptionRoutes({ runner }),
  ...createDownloadRoutes(),
  ...createRelayRoutes(),
  ...createRunRoutes(),
  ...createTokenRoutes(),
  ...createWakeRoutes(),
  ...createUserRoutes(),
  ...createOAuthAdminRoutes(),
  ...createSecurityRoutes(),
  ...createSessionRoutes(),
  ...createAuditRoutes(),
  ...createSettingsRoutes(),
  ...createSearchRoutes({ db, registry, decryptCredential }),
  ...createWebdavRoutes({ config }),
  ...createFileRoutes({
    db, registry, config, uploadDir, decryptCredential,
  }),
];

const app = createServer({
  config,
  db,
  services: {
    routes, registry, notifier, runner, decryptCredential, accountChecker,
    dashboard: dashboardData, internalDav,
  },
});
const server = await app.listen(config.port);
info("server.started", { port: config.port });

scheduler.start();
indexSweeper.start();
accountChecker.start();

// Retention and credential cleanup share one hourly tick, but not one error
// path: a broken audit chain must not stop expired credentials being deleted.
function runMaintenance() {
  try {
    const pruned = prune(db, { days: config.auditRetentionDays });
    if (pruned.removed > 0) info("audit.pruned", pruned);
  } catch (err) {
    error("audit.prune_failed", { error: err.message });
  }
  try {
    const cleaned = cleanup(db);
    if (Object.values(cleaned).some((count) => count > 0)) info("tokens.cleaned", cleaned);
  } catch (err) {
    error("tokens.cleanup_failed", { error: err.message });
  }
}
runMaintenance();
const maintenanceTimer = setInterval(runMaintenance, 60 * 60 * 1000);
maintenanceTimer.unref();

const refreshTimer = setInterval(() => {
  registry.refresh().catch((err) => error("providers.refresh_failed", { error: err.message }));
}, 60_000);

// 两个 worker 各自串行处理自己的队列；tick 内部已兜底，这里只记录漏网异常。
const downloadTimer = setInterval(() => {
  downloads.tick().catch((err) => error("download.tick", { error: err.message }));
}, 5000);
const relayTimer = setInterval(() => {
  relays.tick().catch((err) => error("relay.tick", { error: err.message }));
}, 5000);

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  info("server.stopping", { signal });
  scheduler.stop();
  batchWake.stop();
  accountChecker.stop();
  indexSweeper.stop();
  clearInterval(refreshTimer);
  clearInterval(downloadTimer);
  clearInterval(relayTimer);
  clearInterval(maintenanceTimer);
  server.closeAllConnections?.();
  server.close(() => {
    try {
      close();
    } finally {
      process.exit(0);
    }
  });
  // 保险：连接迟迟不关时也要退出。
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

process.on("unhandledRejection", (reason) => {
  error("unhandledRejection", { error: reason });
  process.exit(1);
});

process.on("uncaughtException", (err) => {
  error("uncaught", { error: err });
  process.exit(1);
});
