-- What the drive contains, as far as search can tell us.
--
-- Baidu cannot enumerate a drive: ``/api/search`` answers one fuzzy window of at
-- most 500 rows and ignores page/num. So there is no "index the whole drive"
-- operation to build — there is only a union of the questions we asked. These
-- two tables keep that union, and keep the evidence for its coverage:
--
-- * drive_index  — one row per (account, path) that some search surfaced, with
--                  the keyword that found it. Rows are never deleted here; the
--                  page decides what is "ours" by matching the items table.
-- * drive_queries — every query we ran, how much came back, and whether the
--                  500-row window was filled (= the answer may be cut short,
--                  so "not found" is unknown, not absent).
CREATE TABLE IF NOT EXISTS drive_index (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  remote_key TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  md5 TEXT,
  is_dir INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER,
  keyword TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  UNIQUE(provider, account_id, path)
);

CREATE INDEX IF NOT EXISTS idx_drive_index_name ON drive_index(provider, account_id, name);

CREATE TABLE IF NOT EXISTS drive_queries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  keyword TEXT NOT NULL,
  asked_at INTEGER NOT NULL,
  returned INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  truncated INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual',
  error TEXT
);

CREATE INDEX IF NOT EXISTS idx_drive_queries_keyword ON drive_queries(provider, account_id, keyword, asked_at DESC);
