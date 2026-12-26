import { nowMs } from "../../util/time.mjs";
import { accountIdsClause } from "./row-filter.mjs";

const JSON_COLUMNS = new Set(["filters_json", "rename_json", "tags_json"]);
const BOOLEAN_COLUMNS = new Set(["keep_source_copy", "download_enabled", "dedupe_by_md5", "enabled"]);
const ALLOWED_COLUMNS = new Set([
  "source_provider", "source_account_id", "target_provider", "target_account_id",
  "name", "share_url", "pwd_enc", "target_dir", "source_save_dir",
  "transfer_mode", "keep_source_copy", "cron", "filters_json", "rename_json",
  "download_enabled", "download_subdir", "dedupe_by_md5", "enabled", "status", "status_reason",
  "tags_json",
  "next_run_at", "lease_until", "last_run_at", "placement_mode",
]);
const ALIASES = {
  sourceProvider: "source_provider",
  sourceAccountId: "source_account_id",
  targetProvider: "target_provider",
  targetAccountId: "target_account_id",
  shareUrl: "share_url",
  pwdEnc: "pwd_enc",
  targetDir: "target_dir",
  sourceSaveDir: "source_save_dir",
  transferMode: "transfer_mode",
  keepSourceCopy: "keep_source_copy",
  filters: "filters_json",
  rename: "rename_json",
  downloadEnabled: "download_enabled",
  downloadSubdir: "download_subdir",
  dedupeByMd5: "dedupe_by_md5",
  tags: "tags_json",
  statusReason: "status_reason",
  // 归位模式：off | suggest | apply（默认 suggest，等于建议但不改动落点）
  placementMode: "placement_mode",
  nextRunAt: "next_run_at",
  leaseUntil: "lease_until",
  lastRunAt: "last_run_at",
};

function encodeJson(value) {
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? {});
}

// 标签去空白、去重、保持输入顺序；非法形状当空数组（标签列不是订阅身份的一部分）。
const tagsJson = (value) => JSON.stringify(
  [...new Set((Array.isArray(value) ? value : []).map((tag) => String(tag).trim()).filter(Boolean))],
);

function normalize(fields) {
  const out = [];
  for (const [key, value] of Object.entries(fields)) {
    const column = ALLOWED_COLUMNS.has(key) ? key : ALIASES[key];
    if (!column) continue;
    if (column === "tags_json") out.push([column, tagsJson(value)]);
    else if (JSON_COLUMNS.has(column)) out.push([column, encodeJson(value)]);
    else if (BOOLEAN_COLUMNS.has(column)) out.push([column, value ? 1 : 0]);
    else out.push([column, value === undefined ? null : value]);
  }
  return out;
}

// `next_run_at` is intentionally left to the caller (Task 10 sets it after
// create/update); a subscription without it stays dormant until then.
export function create(db, s) {
  const now = nowMs();
  const row = db.prepare(`INSERT INTO subscriptions(
    source_provider,source_account_id,target_provider,target_account_id,
    name,share_url,pwd_enc,target_dir,source_save_dir,transfer_mode,keep_source_copy,
    cron,filters_json,rename_json,download_enabled,download_subdir,dedupe_by_md5,enabled,status,status_reason,
    next_run_at,created_at,updated_at,tags_json
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    s.sourceProvider, s.sourceAccountId, s.targetProvider, s.targetAccountId,
    s.name, s.shareUrl, s.pwdEnc ?? null, s.targetDir, s.sourceSaveDir ?? null,
    s.transferMode ?? "auto", s.keepSourceCopy ? 1 : 0,
    s.cron ?? "0 3 * * *", encodeJson(s.filters), encodeJson(s.rename),
    s.downloadEnabled === false ? 0 : 1, s.downloadSubdir ?? null, s.dedupeByMd5 ? 1 : 0,
    s.enabled === false ? 0 : 1, s.status ?? "active", s.statusReason ?? null,
    s.nextRunAt ?? null, now, now, tagsJson(s.tags),
  );
  return Number(row.lastInsertRowid);
}

export function get(db, id) {
  return db.prepare("SELECT * FROM subscriptions WHERE id=?").get(id) ?? null;
}

export function list(db, { enabledOnly = false, provider = null, accountIds = null } = {}) {
  const where = [];
  const params = [];
  if (enabledOnly) where.push("enabled=1");
  if (provider) {
    where.push("(source_provider=? OR target_provider=?)");
    params.push(provider, provider);
  }
  // Isolation is only complete when both endpoints are visible; one hidden
  // endpoint hides the whole row (design §8.4).
  const source = accountIdsClause("source_account_id", accountIds, params);
  const target = accountIdsClause("target_account_id", accountIds, params);
  if (source) where.push(source);
  if (target) where.push(target);
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return db.prepare(`SELECT * FROM subscriptions ${clause} ORDER BY id`).all(...params);
}

export function update(db, id, fields) {
  const entries = normalize(fields);
  if (!entries.length) return;
  const assignments = entries.map(([column]) => `${column}=?`).join(",");
  db.prepare(`UPDATE subscriptions SET ${assignments}, updated_at=? WHERE id=?`)
    .run(...entries.map(([, value]) => value), nowMs(), id);
}

export function remove(db, id) {
  db.prepare("DELETE FROM subscriptions WHERE id=?").run(id);
}

export function claimDue(db, now, leaseMs = 5 * 60_000) {
  const row = db.prepare(`SELECT id FROM subscriptions
    WHERE enabled=1 AND status='active' AND next_run_at IS NOT NULL AND next_run_at<=?
      AND (lease_until IS NULL OR lease_until<?)
    ORDER BY next_run_at, id LIMIT 1`).get(now, now);
  if (!row) return null;
  const changed = db.prepare(`UPDATE subscriptions SET lease_until=?, updated_at=?
    WHERE id=? AND (lease_until IS NULL OR lease_until<?)`)
    .run(now + leaseMs, now, row.id, now);
  return changed.changes === 1 ? get(db, row.id) : null;
}
