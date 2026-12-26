-- 批次唤醒。
-- 纯新增：不改任何已有表，回滚 = enabled=0 或删表。
CREATE TABLE wakers (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT    NOT NULL UNIQUE,
  description      TEXT,
  skill            TEXT,
  template         TEXT,
  kind             TEXT    NOT NULL CHECK (kind IN ('intercom','hermes','generic')),
  url              TEXT    NOT NULL,
  token_enc        TEXT,
  target           TEXT,
  headers_json     TEXT,
  on_saved         INTEGER NOT NULL DEFAULT 1,
  on_downloaded    INTEGER NOT NULL DEFAULT 1,
  subscription_ids TEXT,
  min_items        INTEGER NOT NULL DEFAULT 1,
  enabled          INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE TABLE wake_deliveries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  waker_id    INTEGER NOT NULL,
  batch_id    TEXT    NOT NULL,
  status      TEXT    NOT NULL CHECK (status IN ('sent','failed')),
  http_status INTEGER,
  duration_ms INTEGER,
  response    TEXT,
  error       TEXT,
  payload     TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX wake_deliveries_batch ON wake_deliveries(batch_id);
