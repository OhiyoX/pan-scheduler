import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError } from "../util/errors.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// Ordered migrations. Each file is applied in its own transaction and the
// database records the version it reached, so an existing hub.db only runs the
// files it has not seen yet.
const MIGRATIONS = [
  { version: 1, file: "001_init.sql" },
  { version: 2, file: "002_manual_downloads.sql" },
  { version: 3, file: "003_subscription_checked.sql" },
  { version: 4, file: "004_provider_version.sql" },
  { version: 5, file: "005_subscription_dedupe.sql" },
  { version: 6, file: "006_token_grants.sql" },
  { version: 7, file: "007_dir_cache.sql" },
  { version: 8, file: "008_items_mtime.sql" },
  { version: 9, file: "009_drive_index.sql" },
  { version: 10, file: "010_placement.sql" },
  { version: 11, file: "011_oauth.sql" },
  { version: 12, file: "012_run_detail.sql" },
  { version: 13, file: "013_webdav.sql" },
  { version: 14, file: "014_webdav_password_enc.sql" },
  { version: 15, file: "015_webdav_scope.sql" },
  { version: 16, file: "016_wakers.sql" },
  { version: 17, file: "017_tags.sql" },
  { version: 18, file: "018_wake_tasks.sql" },
  { version: 19, file: "019_task_triggers.sql" },
];
const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

// v1 databases also report user_version=0, so the version check alone cannot
// tell them apart from a fresh file; `CREATE TABLE IF NOT EXISTS` would then
// skip the incompatible `accounts` table and every later query would fail.
// Detect the v1 shape (no `provider` column) before touching the file.
function rejectLegacyV1(db) {
  const table = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='accounts'",
  ).get();
  if (!table) return;
  const columns = db.prepare("PRAGMA table_info(accounts)").all();
  if (columns.some((column) => column.name === "provider")) return;
  throw new ConfigError(
    "检测到 v1 版 hub.db（accounts 表缺少 provider 列）。"
    + "请为本服务使用新的 DATA_DIR，或把 v1 备份恢复到旧版（legacy）目录后再启动。",
  );
}

export function openDb({ path }) {
  if (!path) throw new Error("openDb requires a database path");
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });

  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA foreign_keys=ON");
    db.exec("PRAGMA synchronous=FULL");
    db.exec("PRAGMA busy_timeout=5000");

    rejectLegacyV1(db);

    const version = db.prepare("PRAGMA user_version").get().user_version;
    for (const migration of MIGRATIONS) {
      if (migration.version <= version) continue;
      const sql = readFileSync(join(here, "migrations", migration.file), "utf8");
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(sql);
        db.exec(`PRAGMA user_version=${migration.version}`);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return { db, close: () => db.close() };
}

export { SCHEMA_VERSION };
