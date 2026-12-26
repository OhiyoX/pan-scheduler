// "Where should this subscription save its files?" -- answered from what the hub
// already knows, ranked against the subscription's name.
//
// The list is built from data instead of an adapter crawl: every parent
// directory of a transferred item, every directory a subscription writes to, and
// every download destination. That is exactly the set of places this install
// actually uses, and it is free to compute.
function scopedClause(column, accountIds, params) {
  if (accountIds === null || accountIds === undefined) return null;
  if (!Array.isArray(accountIds) || accountIds.length === 0) return "0";
  const ids = accountIds.map(Number).filter(Number.isFinite);
  if (ids.length === 0) return "0";
  params.push(...ids);
  return `${column} IN (${ids.map(() => "?").join(",")})`;
}

export function collectDirs(db, { limit = 600, accountIds = null } = {}) {
  const dirs = new Set(["/", "/我的转存"]);
  const add = (value) => {
    const path = String(value ?? "").trim();
    if (!path.startsWith("/")) return;
    dirs.add(path.replace(/\/+$/, "") || "/");
  };

  // Suggestions must never name a directory that belongs to a hidden account
  // (design §8.4): subscriptions need both endpoints visible, items follow
  // their subscription, downloads follow their account.
  const subWhere = [];
  const subParams = [];
  const source = scopedClause("source_account_id", accountIds, subParams);
  const target = scopedClause("target_account_id", accountIds, subParams);
  if (source) subWhere.push(source);
  if (target) subWhere.push(target);
  const subFilter = subWhere.length ? ` WHERE ${subWhere.join(" AND ")}` : "";
  for (const row of db.prepare(
    `SELECT target_dir, source_save_dir, download_subdir FROM subscriptions${subFilter}`,
  ).all(...subParams)) {
    add(row.target_dir);
    add(row.source_save_dir);
    add(row.download_subdir);
  }

  // Items carry the full remote path of everything already saved (saved_path,
  // or source_path before a save); their parent directories are the folders the
  // operator actually files content into.
  const itemParams = [];
  const itemSource = scopedClause("source_account_id", accountIds, itemParams);
  const itemTarget = scopedClause("target_account_id", accountIds, itemParams);
  const itemFilter = [itemSource, itemTarget].filter(Boolean).join(" AND ");
  const itemScope = itemFilter ? ` AND subscription_id IN (SELECT id FROM subscriptions WHERE ${itemFilter})` : "";
  for (const row of db.prepare(
    `SELECT DISTINCT COALESCE(saved_path, source_path) AS path FROM items
      WHERE (saved_path IS NOT NULL OR source_path IS NOT NULL)${itemScope} LIMIT 4000`,
  ).all(...itemParams)) {
    const path = String(row.path ?? "");
    const cut = path.lastIndexOf("/");
    if (cut > 0) add(path.slice(0, cut));
  }

  const downloadParams = [];
  const downloadFilter = scopedClause("account_id", accountIds, downloadParams);
  const downloadScope = downloadFilter ? ` AND ${downloadFilter}` : "";
  for (const row of db.prepare(
    `SELECT DISTINCT remote_path FROM downloads WHERE remote_path IS NOT NULL${downloadScope} LIMIT 1000`,
  ).all(...downloadParams)) {
    const path = String(row.remote_path ?? "");
    const cut = path.lastIndexOf("/");
    if (cut > 0) add(path.slice(0, cut));
  }
  return [...dirs].slice(0, limit);
}

function normalize(text) {
  return String(text ?? "")
    // NFKC folds full-width latin (ＳＨＯＷ) onto ascii before matching.
    .normalize("NFKC")
    .toLowerCase()
    // Keep CJK and latin/digits, drop punctuation so "S01E01" and "s01 e01" meet.
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .trim();
}

function tokens(text) {
  return normalize(text).split(" ").filter((token) => token.length > 1);
}

// Score one candidate. The numbers only have to order the list, not to be
// meaningful; each rule is a strictly stronger signal than the one below it.
function score(dir, queryTokens, rawQuery) {
  const path = normalize(dir);
  const leaf = normalize(String(dir).split("/").filter(Boolean).pop() ?? "");
  if (!queryTokens.length) return 0;
  let score = 0;
  let matched = 0;
  for (const token of queryTokens) {
    if (leaf === token) score += 100;
    else if (leaf.includes(token)) score += 60;
    else if (path.includes(token)) score += 30;
    else {
      // A prefix of the token ("nebul" for "nebula") still suggests something.
      const head = token.slice(0, Math.max(3, Math.ceil(token.length / 2)));
      if (leaf.includes(head)) score += 12;
      else if (path.includes(head)) score += 6;
      else continue;
    }
    matched += 1;
  }
  if (!matched) return 0;
  // Prefer directories that cover the whole name, then the shallower one (a
  // top-level folder is a safer default than a nested leaf).
  score += Math.round((matched / queryTokens.length) * 40);
  const depth = String(dir).split("/").filter(Boolean).length;
  score -= depth * 2;
  if (rawQuery && path.includes(normalize(rawQuery))) score += 20;
  return score;
}

// Best first. Ties fall back to the shorter path, so /纪录片 beats
// /纪录片/星球/备份 when both match equally.
export function rankDirs(candidates, query, { limit = 10, withScores = false } = {}) {
  const queryTokens = tokens(query);
  const raw = normalize(query).replace(/ /g, "");
  const ranked = candidates
    .map((dir) => ({ dir, score: score(dir, queryTokens, raw) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.dir.length - b.dir.length || a.dir.localeCompare(b.dir, "zh-CN"))
    .slice(0, limit);
  const pick = (entry) => (withScores ? entry : entry.dir);
  if (ranked.length) return ranked.map(pick);
  // Nothing matched: the first few well-known places are still better than an
  // empty dropdown. Their score is 0, so a caller that needs a real match can
  // tell them apart from a suggestion.
  return candidates.slice(0, Math.min(limit, 5)).map((dir) => pick({ dir, score: 0 }));
}
