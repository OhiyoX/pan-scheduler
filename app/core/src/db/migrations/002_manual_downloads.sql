-- Manual downloads: a download row no longer has to come from a subscription
-- item, so `item_id` becomes nullable (SQLite cannot ALTER a NOT NULL column,
-- hence the table rebuild). UNIQUE still allows many NULLs, and the foreign
-- keys keep their original behaviour: deleting the item deletes its download.

CREATE TABLE downloads_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER UNIQUE REFERENCES items(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  remote_path TEXT NOT NULL,
  handle TEXT,
  state TEXT NOT NULL DEFAULT 'queued',
  bytes_done INTEGER NOT NULL DEFAULT 0,
  bytes_total INTEGER,
  speed_bps INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  local_path TEXT,
  error TEXT,
  updated_at INTEGER NOT NULL
);

INSERT INTO downloads_next (
  id, item_id, provider, account_id, remote_path, handle, state, bytes_done,
  bytes_total, speed_bps, attempts, next_retry_at, local_path, error, updated_at
)
SELECT
  id, item_id, provider, account_id, remote_path, handle, state, bytes_done,
  bytes_total, speed_bps, attempts, next_retry_at, local_path, error, updated_at
FROM downloads;

DROP TABLE downloads;
ALTER TABLE downloads_next RENAME TO downloads;

CREATE INDEX IF NOT EXISTS ix_downloads_queue
  ON downloads(provider, account_id, state, next_retry_at);
