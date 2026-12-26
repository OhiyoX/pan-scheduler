import { nowMs } from "../../util/time.mjs";
import { accountIdsClause } from "./row-filter.mjs";

const ALLOWED_COLUMNS = new Set([
  "handle", "state", "bytes_done", "bytes_total", "attempts", "next_retry_at", "error",
]);

function byItemId(db, itemId) {
  return db.prepare("SELECT id FROM relay_jobs WHERE item_id=?").get(itemId) ?? null;
}

export function byItem(db, itemId) {
  return db.prepare("SELECT * FROM relay_jobs WHERE item_id=?").get(itemId) ?? null;
}

// Item ids whose job is still owned by the relay worker (including the finished
// download that has not been uploaded yet). The runner must not re-transfer
// those: the source copy is still being processed.
export function activeItemIds(db, subscriptionId) {
  const rows = db.prepare(`SELECT item_id FROM relay_jobs
    WHERE subscription_id=? AND state IN ('queued','downloading','downloaded','uploading')`)
    .all(subscriptionId);
  return new Set(rows.map((row) => Number(row.item_id)));
}

// Startup recovery (spec §8.3). A process that died while an adapter handle was
// in flight leaves a row that no worker owns; resetting it re-runs the phase
// from the DB state instead of a stale in-memory handle.
//   - downloading/uploading -> queued (the .part/staging file is kept, so the
//     adapter resumes or re-downloads into the same destination)
//   - uploaded with an item that never reached save_status='saved' -> downloaded
//     (idempotent re-upload; the staging file is still there because cleanup
//     only runs after the item is saved)
// failed and canceled are terminal and must stick, so they are never touched.
// Idempotent: a second call changes nothing.
export function recover(db) {
  const now = nowMs();
  const requeued = db.prepare(`UPDATE relay_jobs SET state='queued', handle=NULL, updated_at=?
    WHERE state IN ('downloading','uploading')`).run(now);
  const reupload = db.prepare(`UPDATE relay_jobs SET state='downloaded', handle=NULL, updated_at=?
    WHERE state='uploaded'
      AND item_id IN (SELECT id FROM items WHERE save_status<>'saved')`).run(now);
  return { requeued: Number(requeued.changes), reupload: Number(reupload.changes) };
}

// Recovery path for a job the worker gave up on: back to 'queued' with a clean
// attempt budget so `claim` picks it up again. The transferred source copy is
// kept, so the paths are rewritten from the caller (which normally passes the
// job's own paths back unchanged).
export function requeue(db, id, payload = {}) {
  db.prepare(`UPDATE relay_jobs SET state='queued', handle=NULL, bytes_done=0, bytes_total=NULL,
    attempts=0, next_retry_at=NULL, error=NULL,
    source_path=COALESCE(?,source_path), target_path=COALESCE(?,target_path),
    staging_path=COALESCE(?,staging_path), updated_at=? WHERE id=?`).run(
    payload.sourcePath ?? null, payload.targetPath ?? null, payload.stagingPath ?? null,
    nowMs(), id,
  );
  return get(db, id);
}

// Idempotent per item_id. Returns the numeric row id; callers read the row
// through get/list/claim, so no process-local state is required.
export function create(db, payload) {
  const itemId = Number(payload.itemId);
  const existing = byItemId(db, itemId);
  if (existing) return Number(existing.id);

  const now = nowMs();
  const row = db.prepare(`INSERT INTO relay_jobs(
    item_id,subscription_id,source_provider,source_account_id,target_provider,target_account_id,
    source_path,target_path,staging_path,state,bytes_done,attempts,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,'queued',0,0,?)`).run(
    itemId, payload.subscriptionId,
    payload.sourceProvider, payload.sourceAccountId,
    payload.targetProvider, payload.targetAccountId,
    payload.sourcePath, payload.targetPath, payload.stagingPath, now,
  );
  return Number(row.lastInsertRowid);
}

export function get(db, id) {
  return db.prepare("SELECT * FROM relay_jobs WHERE id=?").get(id) ?? null;
}

export function list(db, { state = null, accountIds = null, limit = 50 } = {}) {
  const where = [];
  const params = [];
  if (state) {
    where.push("state=?");
    params.push(state);
  }
  // A relay is visible only when both its source and target accounts are.
  const source = accountIdsClause("source_account_id", accountIds, params);
  const target = accountIdsClause("target_account_id", accountIds, params);
  if (source) where.push(source);
  if (target) where.push(target);
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return db.prepare(`SELECT * FROM relay_jobs ${clause} ORDER BY id DESC LIMIT ?`).all(...params, limit);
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
  const source = accountIdsClause("source_account_id", accountIds, params);
  const target = accountIdsClause("target_account_id", accountIds, params);
  if (source) where.push(source);
  if (target) where.push(target);
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return Number(db.prepare(`SELECT COUNT(*) AS c FROM relay_jobs ${clause}`).get(...params).c);
}

export function claim(db, now) {
  const row = db.prepare(`SELECT id FROM relay_jobs
    WHERE state='queued' AND (next_retry_at IS NULL OR next_retry_at<=?)
    ORDER BY id LIMIT 1`).get(now);
  if (!row) return null;
  const changed = db.prepare("UPDATE relay_jobs SET state='downloading', updated_at=? WHERE id=? AND state='queued'")
    .run(now, row.id);
  return changed.changes === 1 ? get(db, row.id) : null;
}

// Atomic claim for the resume path: the caller has already read a `downloaded`
// row, and the `state='downloaded'` guard makes sure only one process moves it
// to `uploading` (and therefore only one starts the adapter upload).
export function beginUpload(db, id) {
  const changed = db.prepare("UPDATE relay_jobs SET state='uploading', updated_at=? WHERE id=? AND state='downloaded'")
    .run(nowMs(), id);
  return changed.changes === 1;
}

// Due rows of one state, oldest-first. `next_retry_at IS NULL DESC` puts the
// never-scheduled rows first; the id tiebreak keeps the order deterministic.
// Due-ness is filtered in SQL, so a `limit` window can no longer hide an older
// due row behind newer backed-off ones (which `list` with `id DESC` did).
export function nextDue(db, state, now, limit = 10) {
  return db.prepare(`SELECT * FROM relay_jobs
    WHERE state=? AND (next_retry_at IS NULL OR next_retry_at<=?)
    ORDER BY next_retry_at IS NULL DESC, next_retry_at ASC, id ASC LIMIT ?`).all(state, now, limit);
}

export function update(db, id, fields) {
  const keys = Object.keys(fields).filter((key) => ALLOWED_COLUMNS.has(key));
  if (!keys.length) return;
  db.prepare(`UPDATE relay_jobs SET ${keys.map((key) => `${key}=?`).join(",")}, updated_at=? WHERE id=?`)
    .run(...keys.map((key) => fields[key]), nowMs(), id);
}

// Same whitelist as `update`, but a row the operator canceled is never
// overwritten. Worker writes that follow an adapter await use this so a cancel
// that landed while the call was in flight sticks. Returns false on a lost race.
export function updateActive(db, id, fields) {
  const keys = Object.keys(fields).filter((key) => ALLOWED_COLUMNS.has(key));
  if (!keys.length) return false;
  const changed = db.prepare(`UPDATE relay_jobs SET ${keys.map((key) => `${key}=?`).join(",")}, updated_at=?
    WHERE id=? AND state<>'canceled'`)
    .run(...keys.map((key) => fields[key]), nowMs(), id);
  return changed.changes === 1;
}
