// Storage for the search-built drive index. See migrations/009 for why this is
// a union of queries rather than a crawl.
import { nowMs } from "../../util/time.mjs";
import { accountIdsClause } from "./row-filter.mjs";

export function upsertHits(db, { provider, accountId, keyword, hits }) {
  const at = nowMs();
  const statement = db.prepare(`INSERT INTO drive_index(
    provider, account_id, path, name, remote_key, size, md5, is_dir, mtime,
    keyword, first_seen_at, last_seen_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(provider, account_id, path) DO UPDATE SET
    name=excluded.name, remote_key=COALESCE(excluded.remote_key, drive_index.remote_key),
    size=excluded.size, md5=COALESCE(excluded.md5, drive_index.md5),
    is_dir=excluded.is_dir, mtime=COALESCE(excluded.mtime, drive_index.mtime),
    keyword=excluded.keyword, last_seen_at=excluded.last_seen_at`);
  let written = 0;
  for (const hit of hits) {
    if (!hit?.path) continue;
    statement.run(
      provider, Number(accountId), hit.path, hit.name ?? hit.path.split("/").pop(),
      hit.remoteKey ?? null, Number(hit.size) || 0, hit.md5 ?? null,
      hit.isDir ? 1 : 0, Number(hit.mtime) > 0 ? Number(hit.mtime) : null,
      String(keyword ?? ""), at, at,
    );
    written += 1;
  }
  return written;
}

export function recordQuery(db, {
  provider, accountId, keyword, returned = 0, total = 0, truncated = false, source = "manual", error = null,
}) {
  db.prepare(`INSERT INTO drive_queries(
    provider, account_id, keyword, asked_at, returned, total, truncated, source, error
  ) VALUES(?,?,?,?,?,?,?,?,?)`).run(
    provider, Number(accountId), String(keyword), nowMs(), Number(returned) || 0,
    Number(total) || 0, truncated ? 1 : 0, source, error ? String(error).slice(0, 300) : null,
  );
}

// The last answer per keyword, so the page can say how well this question is
// covered instead of implying a full picture.
export function coverageFor(db, { provider, accountId, keywords }) {
  const out = new Map();
  if (!keywords.length) return out;
  const marks = keywords.map(() => "?").join(",");
  const rows = db.prepare(`SELECT keyword, asked_at, returned, total, truncated, error
    FROM drive_queries WHERE provider=? AND account_id=? AND keyword IN (${marks})
    ORDER BY asked_at DESC`).all(provider, Number(accountId), ...keywords);
  for (const row of rows) {
    if (!out.has(row.keyword)) out.set(row.keyword, row);
  }
  return out;
}

export function recentQueries(db, { provider, accountId, limit = 8 }) {
  return db.prepare(`SELECT keyword, asked_at, returned, total, truncated, source, error
    FROM drive_queries WHERE provider=? AND account_id=?
    ORDER BY asked_at DESC LIMIT ?`).all(provider, Number(accountId), Math.max(1, Math.min(Number(limit) || 8, 50)));
}

export function listIndex(db, {
  provider, accountId = null, accountIds = null, q = "", limit = 200, offset = 0,
}) {
  const params = [provider];
  const conditions = ["provider=?"];
  if (accountIds === null || accountIds === undefined) {
    conditions.push("account_id=?");
    params.push(Number(accountId));
  } else {
    // Paginated lists take the visible-account set so `total` can only count
    // rows the caller may see.
    const visible = accountIdsClause("account_id", accountIds, params);
    conditions.push(visible ?? "0");
  }
  let where = conditions.join(" AND ");
  const needle = String(q ?? "").trim();
  if (needle) {
    where += " AND (name LIKE ? OR path LIKE ?)";
    params.push(`%${needle}%`, `%${needle}%`);
  }
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM drive_index WHERE ${where}`).get(...params).n);
  const rows = db.prepare(`SELECT * FROM drive_index WHERE ${where}
    ORDER BY last_seen_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, Math.max(1, Math.min(Number(limit) || 200, 500)), Math.max(0, Number(offset) || 0));
  return { rows, total };
}

// The index seen as a directory tree for placement: a path is enough, the
// ranking only needs the parent directory and the file name.
export function indexRowsForPlacement(db, { provider, accountId, limit = 5000 }) {
  return db.prepare(`SELECT name, path AS saved_path FROM drive_index
    WHERE provider=? AND account_id=? AND is_dir=0 ORDER BY last_seen_at DESC LIMIT ?`)
    .all(provider, Number(accountId), Math.max(1, Number(limit) || 5000));
}

export function stats(db, { provider, accountId }) {
  const one = (sql, ...params) => Number(db.prepare(sql).get(...params)?.n ?? 0);
  return {
    rows: one("SELECT COUNT(*) AS n FROM drive_index WHERE provider=? AND account_id=?", provider, Number(accountId)),
    dirs: one("SELECT COUNT(*) AS n FROM drive_index WHERE provider=? AND account_id=? AND is_dir=1", provider, Number(accountId)),
    queries: one("SELECT COUNT(*) AS n FROM drive_queries WHERE provider=? AND account_id=?", provider, Number(accountId)),
    truncated: one("SELECT COUNT(*) AS n FROM drive_queries WHERE provider=? AND account_id=? AND truncated=1", provider, Number(accountId)),
    lastAskedAt: Number(db.prepare("SELECT MAX(asked_at) AS n FROM drive_queries WHERE provider=? AND account_id=?")
      .get(provider, Number(accountId))?.n ?? 0) || null,
  };
}
