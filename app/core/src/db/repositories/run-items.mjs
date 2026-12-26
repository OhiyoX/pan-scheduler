import { nowMs } from "../../util/time.mjs";

// One row per file this run acted on. `outcome` is the final decision of the
// runner (saved / relayed / skipped / failed); download and relay progress stay
// in their own tables and are joined live, so a run page never shows a frozen
// "queued" after the worker has finished.
export function record(db, runId, {
  itemId = null,
  remoteKey = null,
  name,
  size = 0,
  sourcePath = null,
  outcome,
  savedPath = null,
  targetPath = null,
  error = null,
  downloadId = null,
  relayId = null,
}) {
  const row = db.prepare(`INSERT INTO run_items(
    run_id, item_id, remote_key, name, size, source_path, outcome,
    saved_path, target_path, error, download_id, relay_id, created_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    runId, itemId, remoteKey, name, Number(size) || 0, sourcePath, outcome,
    savedPath, targetPath, error, downloadId, relayId, nowMs(),
  );
  return Number(row.lastInsertRowid);
}

// The run page reads this one query: the file, the runner's decision, and the
// live state of the download or relay job it queued.
export function listByRun(db, runId, limit = 500) {
  return db.prepare(`SELECT ri.*,
      d.state AS download_state, d.local_path AS download_local_path,
      d.bytes_done AS download_bytes_done, d.bytes_total AS download_bytes_total,
      d.error AS download_error, d.updated_at AS download_updated_at,
      r.state AS relay_state, r.target_path AS relay_target_path,
      r.bytes_done AS relay_bytes_done, r.bytes_total AS relay_bytes_total,
      r.error AS relay_error, r.updated_at AS relay_updated_at
    FROM run_items ri
    LEFT JOIN downloads d ON d.id = ri.download_id
    LEFT JOIN relay_jobs r ON r.id = ri.relay_id
    WHERE ri.run_id=?
    ORDER BY ri.id
    LIMIT ?`).all(runId, Math.max(1, Math.min(Number(limit) || 500, 2000)));
}

export function count(db, runId) {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id=?").get(runId).n) || 0;
}
