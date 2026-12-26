import * as runItems from "../db/repositories/run-items.mjs";

// 运行明细的唯一入口。新运行读 run_items（这次运行自己记下的逐条结果）；
// 早于迁移 012 的运行没有逐条记录，退回「首次发现时间窗」推断，并在页面
// 上明确标注，避免把推断当成事实。
//
// 时间戳全是毫秒。这里不做任何 *1000 —— 旧实现把毫秒再乘 1000，窗口永远
// 落在几万年以后，所以每次运行都显示「没有发现」。
export function loadRunDetail(db, run, subscription = null, { limit = 500 } = {}) {
  if (!run) return null;
  const rows = runItems.listByRun(db, run.id, limit);
  const detail = {
    runId: Number(run.id),
    subscriptionId: subscription?.id ?? run.subscription_id ?? null,
    targetDir: subscription?.target_dir ?? null,
    sourceSaveDir: subscription?.source_save_dir ?? null,
    exact: true,
    stats: run.stats ?? parseStats(run.stats_json),
    error: run.error ?? null,
    items: rows.map((row) => ({
      itemId: row.item_id,
      remoteKey: row.remote_key,
      name: row.name,
      size: Number(row.size) || 0,
      sourcePath: row.source_path,
      outcome: row.outcome,
      savedPath: row.saved_path,
      targetPath: row.target_path,
      error: row.error,
      download: row.download_id == null && row.download_state == null ? null : {
        state: row.download_state ?? "queued",
        localPath: row.download_local_path,
        bytesDone: Number(row.download_bytes_done) || 0,
        bytesTotal: Number(row.download_bytes_total) || 0,
        error: row.download_error,
        updatedAt: row.download_updated_at,
      },
      relay: row.relay_id == null && row.relay_state == null ? null : {
        state: row.relay_state ?? "queued",
        targetPath: row.relay_target_path,
        bytesDone: Number(row.relay_bytes_done) || 0,
        bytesTotal: Number(row.relay_bytes_total) || 0,
        error: row.relay_error,
        updatedAt: row.relay_updated_at,
      },
    })),
    truncated: runItems.count(db, run.id) > rows.length,
  };

  if (Number(run.detail_version) >= 1 || subscription == null) {
    detail.counts = countOutcomes(detail.items);
    return detail;
  }

  // 旧运行：没有任何逐条记录。先按本次运行的时间窗取首次发现的条目；
  // 圈不到时，列出订阅当前已保存/跳过的内容，并明确标注不是本次快照。
  const started = Number(run.started_at) || 0;
  const finished = Number(run.finished_at) || 0;
  if (!started) {
    detail.exact = false;
    detail.inferred = true;
    detail.counts = countOutcomes([]);
    return detail;
  }
  const to = finished ? finished : started + 10 * 60_000;
  const legacySql = `SELECT i.*,
      d.state AS download_state, d.local_path AS download_local_path,
      d.bytes_done AS download_bytes_done, d.bytes_total AS download_bytes_total,
      d.error AS download_error, d.updated_at AS download_updated_at,
      r.state AS relay_state, r.target_path AS relay_target_path,
      r.bytes_done AS relay_bytes_done, r.bytes_total AS relay_bytes_total,
      r.error AS relay_error, r.updated_at AS relay_updated_at
    FROM items i
    LEFT JOIN downloads d ON d.item_id = i.id
    LEFT JOIN relay_jobs r ON r.item_id = i.id
    WHERE i.subscription_id=?`;
  detail.items = db.prepare(`${legacySql} AND i.first_seen_at BETWEEN ? AND ?
    ORDER BY i.id LIMIT ?`)
    .all(Number(run.subscription_id), started, to, limit)
    .map(mapLegacyRow);
  detail.exact = false;
  detail.inferred = true;
  detail.error = run.error ?? null;

  // 旧运行没有逐条记录，时间窗也圈不到东西时（重跑旧失败行的情况），
  // 不再只留一句「无法还原」：把该订阅当前保存/跳过的内容列出来，
  // 明确标注这不是本次运行的快照。至少给操作者一个能看到文件名和
  // 保存路径的入口。
  if (!detail.items.length && subscription) {
    const stats = detail.stats ?? {};
    const expected = (Number(stats.saved) || 0) + (Number(stats.relayed) || 0) + (Number(stats.skipped) || 0);
    if (expected > 0) {
      detail.items = db.prepare(`${legacySql}
        AND i.save_status IN ('saved','skipped')
        ORDER BY COALESCE(NULLIF(i.mtime, 0), i.first_seen_at) DESC, i.id DESC
        LIMIT ?`)
        .all(Number(run.subscription_id), limit)
        .map(mapLegacyRow);
      if (detail.items.length) {
        detail.fallback = true;
        detail.fallbackTotal = Number(db.prepare(`SELECT COUNT(*) AS n FROM items
          WHERE subscription_id=? AND save_status IN ('saved','skipped')`)
          .get(Number(run.subscription_id)).n) || detail.items.length;
      }
    }
  }
  detail.counts = countOutcomes(detail.items);
  return detail;
}

function parseStats(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function mapLegacyRow(row) {
  return {
    itemId: row.id,
    remoteKey: row.remote_key,
    name: row.name,
    size: Number(row.size) || 0,
    sourcePath: row.source_path,
    outcome: outcomeOfItem(row),
    savedPath: row.saved_path ?? row.source_saved_path,
    targetPath: row.relay_target_path,
    error: row.save_error ?? row.error,
    download: row.download_state == null ? null : {
      state: row.download_state,
      localPath: row.download_local_path,
      bytesDone: Number(row.download_bytes_done) || 0,
      bytesTotal: Number(row.download_bytes_total) || 0,
      error: row.download_error,
      updatedAt: row.download_updated_at,
    },
    relay: row.relay_state == null ? null : {
      state: row.relay_state,
      targetPath: row.relay_target_path,
      bytesDone: Number(row.relay_bytes_done) || 0,
      bytesTotal: Number(row.relay_bytes_total) || 0,
      error: row.relay_error,
      updatedAt: row.relay_updated_at,
    },
  };
}

function outcomeOfItem(row) {
  if (row.save_status === "saved") return "saved";
  if (row.save_status === "skipped") return "skipped";
  if (row.save_status === "failed") return "failed";
  if (row.relay_state && row.relay_state !== "canceled") return "relayed";
  return "pending";
}

export function countOutcomes(items = []) {
  const counts = { total: items.length, saved: 0, relayed: 0, skipped: 0, failed: 0, downloads: 0, pending: 0 };
  for (const item of items) {
    if (Object.hasOwn(counts, item.outcome)) counts[item.outcome] += 1;
    if (item.download) counts.downloads += 1;
  }
  return counts;
}
