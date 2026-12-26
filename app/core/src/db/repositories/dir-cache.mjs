import { nowMs } from "../../util/time.mjs";

// The directory browser opens with whatever we saw last time and refreshes in the
// background: listing a big folder through the adapter costs a round trip per
// 100 entries and is the first thing Baidu rate-limits.
export const DIR_CACHE_TTL_MS = 10 * 60 * 1000;

export function get(db, { provider, accountId, path }) {
  const row = db.prepare(
    "SELECT entries_json, fetched_at FROM dir_cache WHERE provider=? AND account_id=? AND path=?",
  ).get(String(provider), Number(accountId), String(path));
  if (!row) return null;
  let dirs = [];
  try {
    dirs = JSON.parse(row.entries_json);
  } catch {
    dirs = [];
  }
  return {
    dirs: Array.isArray(dirs) ? dirs : [],
    fetchedAt: Number(row.fetched_at) || 0,
    fresh: nowMs() - Number(row.fetched_at) < DIR_CACHE_TTL_MS,
  };
}

export function put(db, { provider, accountId, path, dirs }) {
  const clean = [...new Set((dirs ?? []).map(String).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN"));
  db.prepare(`INSERT INTO dir_cache(provider, account_id, path, entries_json, fetched_at)
    VALUES(?,?,?,?,?)
    ON CONFLICT(provider, account_id, path) DO UPDATE SET entries_json=excluded.entries_json, fetched_at=excluded.fetched_at`)
    .run(String(provider), Number(accountId), String(path), JSON.stringify(clean), nowMs());
  return clean;
}
