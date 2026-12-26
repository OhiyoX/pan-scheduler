import { nowMs } from "../../util/time.mjs";
import { accountIdsClause } from "./row-filter.mjs";

export function create(db, subscriptionId, trigger) {
  // detail_version=1: this run writes a run_items row for every file it acts
  // on, so an empty detail means "nothing new", never "no record kept".
  const row = db.prepare("INSERT INTO runs(subscription_id,trigger,started_at,detail_version) VALUES(?,?,?,1)")
    .run(subscriptionId, trigger, nowMs());
  return Number(row.lastInsertRowid);
}

export function finish(db, id, status, stats, error = null) {
  db.prepare("UPDATE runs SET status=?, stats_json=?, error=?, finished_at=? WHERE id=?")
    .run(status, JSON.stringify(stats ?? {}), error, nowMs(), id);
}

export function list(db, limit = 50, { accountIds = null } = {}) {
  const where = [];
  const params = [];
  // Runs follow their subscription, so visibility is resolved in SQL (both
  // endpoints must be visible) instead of fetching everything and filtering.
  const source = accountIdsClause("source_account_id", accountIds, params);
  const target = accountIdsClause("target_account_id", accountIds, params);
  if (source || target) {
    where.push(`subscription_id IN (SELECT id FROM subscriptions WHERE ${[source, target].filter(Boolean).join(" AND ")})`);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return db.prepare(`SELECT * FROM runs ${clause} ORDER BY id DESC LIMIT ?`).all(...params, limit);
}

export function get(db, id) {
  return db.prepare("SELECT * FROM runs WHERE id=?").get(id) ?? null;
}

export function recover(db) {
  const now = nowMs();
  const runs = db.prepare("UPDATE runs SET status='partial', finished_at=?, error='interrupted' WHERE status='running'")
    .run(now);
  const downloads = db.prepare(`UPDATE downloads SET state='queued', handle=NULL, error='interrupted', updated_at=?
    WHERE state IN ('running','downloading')`).run(now);
  const relays = db.prepare(`UPDATE relay_jobs SET state='queued', handle=NULL, error='interrupted', updated_at=?
    WHERE state IN ('downloading','uploading')`).run(now);
  const items = db.prepare("UPDATE items SET download_status='queued' WHERE download_status IN ('running','downloading')")
    .run();
  const relayItems = db.prepare("UPDATE items SET relay_status='queued' WHERE relay_status IN ('downloading','uploading')")
    .run();
  return {
    runs: runs.changes,
    downloads: downloads.changes,
    relays: relays.changes,
    items: items.changes,
    relayItems: relayItems.changes,
  };
}
