// Turning Baidu's fuzzy search window into an honest index.
//
// The interface cannot enumerate a drive: /api/search matches tokenised words,
// ignores page/num, and answers a single window of at most SEARCH_WINDOW rows.
// So everything here treats a search as *candidate discovery*:
//
//   * what comes back is real (it has md5 and size, so it can be compared),
//   * a full window means "there may be more" — the page must say so,
//   * a query that fails or was cut short never turns into "not there".
import * as driveIndex from "../db/repositories/drive-index.mjs";
import * as itemsRepo from "../db/repositories/items.mjs";

export const SEARCH_WINDOW = 500;

export function normalizeHit(entry = {}) {
  const path = String(entry.path ?? "").replace(/\/+$/, "");
  // An empty name is not a name: fall back to the last segment instead of
  // rendering a blank cell.
  const name = String(entry.name || path.split("/").pop() || "");
  if (!path) return null;
  return {
    path,
    name,
    remoteKey: entry.remote_key != null ? String(entry.remote_key) : null,
    size: Number(entry.size) || 0,
    md5: entry.md5 ? String(entry.md5).toLowerCase() : null,
    isDir: Boolean(entry.is_dir ?? entry.isDir),
    mtime: Number(entry.mtime) > 0 ? Number(entry.mtime) : null,
  };
}

// Is this hit already in our records? md5 first (content), then name+size (the
// same fallback the transfer dedupe uses when a share hands no md5), then the
// exact path. Each answer names *which* row matched, so the page can link it.
export function annotate(hits, { savedPaths = new Set(), byMd5 = new Map(), byNameSize = new Map() } = {}) {
  const paths = [...savedPaths];
  const under = (dir) => {
    const prefix = `${dir.replace(/\/+$/, "")}/`;
    return paths.filter((path) => path.startsWith(prefix)).length;
  };
  return hits.map((hit) => {
    let recorded = null;
    let why = "";
    if (hit.md5 && byMd5.has(hit.md5)) {
      recorded = byMd5.get(hit.md5);
      why = "md5";
    } else if (savedPaths.has(hit.path)) {
      recorded = hit.path;
      why = "path";
    } else if (byNameSize.has(`${hit.name}\u0000${hit.size}`)) {
      recorded = byNameSize.get(`${hit.name}\u0000${hit.size}`);
      why = "name+size";
    } else if (hit.isDir) {
      // A folder is never "our file", but saying 仅搜索发现 for 我的转存/… would be
      // wrong in the other direction: what is recorded sits *inside* it.
      const count = under(hit.path);
      if (count > 0) {
        recorded = `${hit.path}`;
        why = `dir:${count}`;
      }
    }
    return { ...hit, recorded, recordedWhy: why };
  });
}

// One search, recorded. `access` is the same file-access object the file routes
// use, so capability checks and credentials stay in one place.
export async function searchAndIndex(access, db, {
  provider, accountId, keyword, source = "manual",
}) {
  const cleaned = String(keyword ?? "").trim();
  if (!cleaned) throw new Error("搜索关键词不能为空");
  let result;
  try {
    result = await access.ownCall(provider, accountId, "own.search", "/v1/own/search", {
      keyword: cleaned, num: SEARCH_WINDOW,
    });
  } catch (error) {
    driveIndex.recordQuery(db, {
      provider, accountId, keyword: cleaned, source, error: error?.message ?? String(error),
    });
    throw error;
  }
  const entries = Array.isArray(result?.entries) ? result.entries : [];
  const hits = entries.map(normalizeHit).filter(Boolean);
  const total = Number(result?.total) || hits.length;
  // The window is filled: what did not come back is unknown, not absent.
  const truncated = total >= SEARCH_WINDOW || hits.length >= SEARCH_WINDOW;
  driveIndex.upsertHits(db, { provider, accountId, keyword: cleaned, hits });
  driveIndex.recordQuery(db, {
    provider, accountId, keyword: cleaned, returned: hits.length, total, truncated, source,
  });
  return { keyword: cleaned, hits, total, truncated };
}

// Keywords for the background sweep. Not a crawl: the names we already know
// from subscriptions and their target folders, which is where the owner's own
// material actually lives.
// The top-level folder every transfer lands in is not a topic: searching it
// returns the whole drive and drowns the index in noise. One-character keywords
// ("1") match nearly everything for the same reason.
const GENERIC_KEYWORDS = new Set(["我的转存", "我的资源", "我的电脑", "我的分享", "我的文档", "下载", "分享", "转存"]);

export function keywordPlan(db, { limit = 24, accountIds = null } = {}) {
  const out = [];
  const seen = new Set();
  const add = (value) => {
    const keyword = String(value ?? "").trim();
    if (!keyword || keyword.length < 2 || keyword.length > 40) return;
    if (GENERIC_KEYWORDS.has(keyword)) return;
    const key = keyword.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(keyword);
  };
  const where = ["status <> 'deleted'"];
  const params = [];
  const scope = (column) => {
    if (accountIds === null || accountIds === undefined) return;
    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      where.push("0");
      return;
    }
    const ids = accountIds.map(Number).filter(Number.isFinite);
    if (ids.length === 0) {
      where.push("0");
      return;
    }
    params.push(...ids);
    where.push(`${column} IN (${ids.map(() => "?").join(",")})`);
  };
  scope("source_account_id");
  scope("target_account_id");
  for (const row of db.prepare(
    `SELECT name, target_dir FROM subscriptions WHERE ${where.join(" AND ")} ORDER BY id`,
  ).all(...params)) {
    add(row.name);
    const tail = String(row.target_dir ?? "").replace(/\/+$/, "").split("/").pop();
    add(tail);
  }
  return out.slice(0, Math.max(1, Number(limit) || 24));
}
