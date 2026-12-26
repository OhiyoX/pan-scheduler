import { nowMs } from "../../util/time.mjs";
import { accountIdsClause } from "./row-filter.mjs";

function encodeJson(value) {
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? {});
}

export function create(db, { provider, name, credentialEnc, providerMeta = {}, status = "ok", quotaTotal = null, quotaUsed = null, lastCheckedAt = null }) {
  const now = nowMs();
  const row = db.prepare(`INSERT INTO accounts(
    provider,name,credential_enc,provider_meta_json,status,quota_total,quota_used,last_checked_at,created_at,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
    provider, name, credentialEnc, encodeJson(providerMeta), status,
    quotaTotal, quotaUsed, lastCheckedAt, now, now,
  );
  return Number(row.lastInsertRowid);
}

export function get(db, id) {
  return db.prepare("SELECT * FROM accounts WHERE id=?").get(id) ?? null;
}

export function list(db, { provider = null, accountIds = null } = {}) {
  const where = [];
  const params = [];
  if (provider) {
    where.push("provider=?");
    params.push(provider);
  }
  const visible = accountIdsClause("id", accountIds, params);
  if (visible) where.push(visible);
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return db.prepare(`SELECT * FROM accounts ${clause} ORDER BY id`).all(...params);
}

export function updateCookie(db, id, credentialEnc) {
  db.prepare("UPDATE accounts SET credential_enc=?, status='ok', updated_at=? WHERE id=?")
    .run(credentialEnc, nowMs(), id);
}

export function setStatus(db, id, status) {
  db.prepare("UPDATE accounts SET status=?, updated_at=? WHERE id=?").run(status, nowMs(), id);
}

// 「查过了」本身要落盘：失败时也得盖时间，否则定时检查每一轮都会重试同一行。
export function markChecked(db, id, status) {
  const now = nowMs();
  db.prepare("UPDATE accounts SET status=?, last_checked_at=?, updated_at=? WHERE id=?")
    .run(status, now, now, id);
}

export function setQuota(db, id, total, used) {
  const now = nowMs();
  db.prepare("UPDATE accounts SET quota_total=?, quota_used=?, last_checked_at=?, updated_at=? WHERE id=?")
    .run(total, used, now, now, id);
}
