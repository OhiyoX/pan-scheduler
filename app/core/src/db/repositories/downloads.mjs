import { nowMs } from "../../util/time.mjs";
import { accountIdsClause } from "./row-filter.mjs";

const ALLOWED_COLUMNS = new Set([
  "handle", "state", "bytes_done", "bytes_total", "speed_bps",
  "attempts", "next_retry_at", "error", "local_path",
]);

export function create(db, { itemId, provider, accountId, remotePath, localPath = null }) {
  const existing = db.prepare("SELECT id FROM downloads WHERE item_id=?").get(itemId);
  if (existing) return Number(existing.id);
  const now = nowMs();
  // local_path stays NULL until the worker resolves the destination.
  const row = db.prepare(`INSERT INTO downloads(item_id,provider,account_id,remote_path,state,local_path,updated_at)
    VALUES(?,?,?,?,'queued',?,?)`).run(itemId, provider, accountId, remotePath, localPath ?? null, now);
  db.prepare("UPDATE items SET download_status='queued', local_path=COALESCE(?,local_path) WHERE id=?")
    .run(localPath, itemId);
  return Number(row.lastInsertRowid);
}

// A download the operator asked for from the file browser: no item behind it,
// so nothing to mirror onto `items`. Re-submitting the same path while it is
// still in flight returns the existing row instead of queueing a second copy to
// the same destination. Finished/failed rows are not reused -- asking again
// after a failure is a retry, not a silent no-op.
export function createManual(db, { provider, accountId, remotePath }) {
  const existing = db.prepare(`SELECT id FROM downloads
    WHERE provider=? AND account_id=? AND remote_path=?
      AND state IN ('queued','running','downloading')
    ORDER BY id LIMIT 1`).get(provider, accountId, remotePath);
  if (existing) return { id: Number(existing.id), created: false };
  const row = db.prepare(`INSERT INTO downloads(item_id,provider,account_id,remote_path,state,updated_at)
    VALUES(NULL,?,?,?,'queued',?)`).run(provider, accountId, remotePath, nowMs());
  return { id: Number(row.lastInsertRowid), created: true };
}

// Claim strictly by the download row's own queue state; item.download_status may
// diverge and must not strand a queued download.
export function claim(db, provider, accountId, now) {
  const row = db.prepare(`SELECT * FROM downloads
    WHERE provider=? AND account_id=? AND state='queued'
      AND (next_retry_at IS NULL OR next_retry_at<=?)
    ORDER BY id LIMIT 1`).get(provider, accountId, now);
  if (!row) return null;
  const changed = db.prepare("UPDATE downloads SET state='running', updated_at=? WHERE id=? AND state='queued'")
    .run(now, row.id);
  return changed.changes === 1 ? get(db, row.id) : null;
}

export function update(db, id, fields) {
  const keys = Object.keys(fields).filter((key) => ALLOWED_COLUMNS.has(key));
  if (!keys.length) return;
  db.prepare(`UPDATE downloads SET ${keys.map((key) => `${key}=?`).join(",")}, updated_at=? WHERE id=?`)
    .run(...keys.map((key) => fields[key]), nowMs(), id);
}

// Same whitelist as `update`, but a row the operator canceled is never
// overwritten. Worker writes that follow an adapter await use this so a cancel
// that landed while the call was in flight sticks. Returns false on a lost race.
export function updateActive(db, id, fields) {
  const keys = Object.keys(fields).filter((key) => ALLOWED_COLUMNS.has(key));
  if (!keys.length) return false;
  const changed = db.prepare(`UPDATE downloads SET ${keys.map((key) => `${key}=?`).join(",")}, updated_at=?
    WHERE id=? AND state<>'canceled'`)
    .run(...keys.map((key) => fields[key]), nowMs(), id);
  return changed.changes === 1;
}

// Startup recovery: a row left in an in-flight state has no worker behind it
// after a restart. `local_path` is kept so the retry writes into the same
// destination (the adapter resumes from the .part file). Terminal rows
// (done/failed/canceled) are never resurrected.
export function recover(db) {
  const changed = db.prepare(`UPDATE downloads SET state='queued', handle=NULL, updated_at=?
    WHERE state IN ('running','downloading')`).run(nowMs());
  return { requeued: Number(changed.changes) };
}

export function get(db, id) {
  return db.prepare("SELECT * FROM downloads WHERE id=?").get(id) ?? null;
}

export function list(db, {
  state = null, provider = null, accountId = null, accountIds = null,
  subscriptionId = null, limit = 50,
} = {}) {
  const where = [];
  const params = [];
  if (state) { where.push("state=?"); params.push(state); }
  if (provider) { where.push("provider=?"); params.push(provider); }
  if (accountId !== null && accountId !== undefined) { where.push("account_id=?"); params.push(accountId); }
  if (subscriptionId !== null && subscriptionId !== undefined) {
    where.push("item_id IN (SELECT id FROM items WHERE subscription_id=?)");
    params.push(Number(subscriptionId));
  }
  const visible = accountIdsClause("account_id", accountIds, params);
  if (visible) where.push(visible);
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return db.prepare(`SELECT * FROM downloads ${clause} ORDER BY id DESC LIMIT ?`).all(...params, limit);
}

// 批次唤醒里的「在下载」是事实，不是承诺：下载异步，唤醒时可能还没完。
// 按订阅分组数在途行（下载行自身没有 subscription_id，走 items）。
export function countInFlightBySubscription(db) {
  const rows = db.prepare(`SELECT i.subscription_id AS subscriptionId, COUNT(*) AS c
    FROM downloads d JOIN items i ON i.id=d.item_id
    WHERE d.state IN ('queued','running','downloading')
    GROUP BY i.subscription_id`).all();
  return new Map(rows.map((entry) => [Number(entry.subscriptionId), Number(entry.c)]));
}

// Exact queue counts for health reporting: a `LIMIT` window over `list` would
// undercount a busy queue.
export function count(db, { state = null, accountIds = null } = {}) {
  const states = state === null || state === undefined
    ? []
    : (Array.isArray(state) ? state : [state]);
  const where = [];
  const params = [];
  if (states.length) {
    where.push(`state IN (${states.map(() => "?").join(",")})`);
    params.push(...states);
  }
  const visible = accountIdsClause("account_id", accountIds, params);
  if (visible) where.push(visible);
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return Number(db.prepare(`SELECT COUNT(*) AS c FROM downloads ${clause}`).get(...params).c);
}
