import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb, SCHEMA_VERSION } from "../../src/db/index.mjs";
import { ConfigError } from "../../src/util/errors.mjs";

function dbPath(prefix = "hub-db-") {
  return join(mkdtempSync(join(tmpdir(), prefix)), "hub.db");
}

test("initializes schema once and enables pragmas", () => {
  const path = dbPath();
  const first = openDb({ path });
  assert.equal(first.db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
  first.db.prepare("INSERT INTO settings(key,value) VALUES(?,?)").run("k", "v");
  first.close();
  const second = openDb({ path });
  assert.equal(second.db.prepare("SELECT value FROM settings WHERE key='k'").get().value, "v");
  assert.equal(second.db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  second.close();
});

test("db init is idempotent and creates every table", () => {
  const path = dbPath("hub-db-idem-");
  const first = openDb({ path });
  const tableNames = (db) =>
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name);
  const expected = [
    "accounts",
    "admin_preauth",
    "audit_log",
    "dir_cache",
    "downloads",
    "drive_index",
    "drive_queries",
    "items",
    "oauth_clients",
    "oauth_codes",
    "oauth_tokens",
    "providers",
    "relay_jobs",
    "run_items",
    "runs",
    "sessions",
    "settings",
    "subscriptions",
    "tokens",
    "users",
    "wake_deliveries",
    "wake_tasks",
    "wakers",
    "webdav_credentials",
  ];
  assert.deepEqual(tableNames(first.db), expected);
  const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all();
  const downloadPath = columns(first.db, "downloads").find((column) => column.name === "local_path");
  assert.equal(downloadPath.notnull, 0);
  // Migration 002: a manual download has no subscription item behind it.
  const downloadItem = columns(first.db, "downloads").find((column) => column.name === "item_id");
  assert.equal(downloadItem.notnull, 0);
  assert.equal(SCHEMA_VERSION, 19);
  // Migration 010: a suggestion and the decision that follows it are separate facts.
  for (const name of ["placement_dir", "placement_score", "placement_reason", "placement_algorithm", "save_target", "save_target_by", "save_target_at"]) {
    assert.ok(columns(first.db, "items").some((column) => column.name === name), `items.${name} exists`);
  }
  const placementMode = columns(first.db, "subscriptions").find((column) => column.name === "placement_mode");
  assert.equal(placementMode.notnull, 1);
  assert.match(String(placementMode.dflt_value), /suggest/, "the default mode proposes and decides nothing");
  assert.ok(columns(first.db, "drive_queries").some((column) => column.name === "order_algorithm"));
  // Migration 012: per-run detail, and a marker that separates a new run with
  // zero results from an old run that kept no per-item record at all.
  assert.ok(tableNames(first.db).includes("run_items"), "migration 012 adds run_items");
  assert.ok(columns(first.db, "runs").some((column) => column.name === "detail_version"));
  assert.ok(columns(first.db, "run_items").some((column) => column.name === "download_id"));
  // Migration 013: one row is one Basic-Auth user of the WebDAV gateway, bound
  // to one provider account and a root path inside it.
  assert.deepEqual(columns(first.db, "webdav_credentials").map((column) => column.name), [
    "id", "username", "password_hash", "password_enc", "scope", "provider",
    "account_id", "root_path", "read_only", "enabled", "created_at", "updated_at",
    "last_used_at",
  ]);
  const webdavRoot = columns(first.db, "webdav_credentials").find((column) => column.name === "root_path");
  assert.equal(webdavRoot.notnull, 1);
  assert.equal(webdavRoot.dflt_value, "'/'", "the whole drive is the default root");
  const webdavEnabled = columns(first.db, "webdav_credentials").find((column) => column.name === "enabled");
  assert.equal(webdavEnabled.dflt_value, "1", "a new credential is usable");
  assert.ok(
    first.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='ix_webdav_credentials_account'").get(),
    "migration 013 indexes the account a credential points at",
  );
  const checked = columns(first.db, "subscriptions").find((column) => column.name === "last_checked_at");
  assert.ok(checked, "migration 003 adds subscriptions.last_checked_at");
  assert.ok(columns(first.db, "providers").some((c) => c.name === "version"), "migration 004 adds providers.version");
  // Migration 007: the directory picker's cache.
  assert.ok(tableNames(first.db).includes("dir_cache"), "migration 007 adds dir_cache");
  const dedupe = columns(first.db, "subscriptions").find((c) => c.name === "dedupe_by_md5");
  assert.ok(dedupe, "migration 005 adds subscriptions.dedupe_by_md5");
  assert.equal(dedupe.notnull, 1);
  assert.equal(dedupe.dflt_value, "0");
  assert.ok(columns(first.db, "tokens").some((c) => c.name === "capabilities_json"), "migration 006 adds token capabilities");
  assert.ok(columns(first.db, "tokens").some((c) => c.name === "window_json"), "migration 006 adds the token time window");
  const relayHandle = columns(first.db, "relay_jobs").find((column) => column.name === "handle");
  assert.equal(relayHandle.notnull, 0);
  // Reopening a database that is already current must be a no-op.
  first.close();
  const second = openDb({ path });
  assert.equal(second.db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
  assert.deepEqual(tableNames(second.db), expected);
  second.close();
  // Third open must be a no-op as well.
  const third = openDb({ path });
  assert.equal(third.db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
  assert.equal(third.db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  third.close();
});

test("a v1-shaped database is rejected with an actionable ConfigError", () => {
  const path = dbPath("hub-db-v1-");
  const legacy = new DatabaseSync(path);
  // The v1 Flask schema never had a provider column; the file also reports
  // user_version=0, which is exactly what a fresh v2 file reports.
  legacy.exec(`CREATE TABLE accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    credential TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ok',
    quota_total INTEGER,
    quota_used INTEGER,
    compat_json TEXT NOT NULL DEFAULT '{}',
    last_checked_at TEXT,
    created_at TEXT NOT NULL
  )`);
  legacy.exec("PRAGMA user_version=0");
  legacy.close();

  assert.throws(
    () => openDb({ path }),
    (error) => error instanceof ConfigError
      && error.code === "CONFIG_ERROR"
      && /v1/.test(error.message)
      && /DATA_DIR/.test(error.message)
      && /legacy/.test(error.message),
  );

  // The v1 file is left untouched: no v2 tables and the old version remain.
  const check = new DatabaseSync(path);
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, 0);
  assert.equal(
    check.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name='providers'").get().c,
    0,
  );
  const columns = check.prepare("PRAGMA table_info(accounts)").all().map((column) => column.name);
  assert.ok(!columns.includes("provider"));
  check.close();
});

test("a v2 database runs only the migrations it is missing", () => {
  const path = dbPath("hub-db-v2-");
  const legacy = new DatabaseSync(path);
  legacy.exec(readFileSync(new URL("../../src/db/migrations/001_init.sql", import.meta.url), "utf8"));
  legacy.exec(readFileSync(new URL("../../src/db/migrations/002_manual_downloads.sql", import.meta.url), "utf8"));
  legacy.exec("PRAGMA user_version=2");
  const before = legacy.prepare("PRAGMA table_info(subscriptions)").all().map((c) => c.name);
  assert.ok(!before.includes("last_checked_at"));
  legacy.close();

  const upgraded = openDb({ path });
  assert.equal(upgraded.db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
  const after = upgraded.db.prepare("PRAGMA table_info(subscriptions)").all().map((c) => c.name);
  assert.ok(after.includes("last_checked_at"), "003 adds the column exactly once");
  upgraded.close();
});
