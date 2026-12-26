CREATE TABLE IF NOT EXISTS providers (
  provider TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok',
  last_seen_at INTEGER,
  error TEXT
);

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  name TEXT NOT NULL,
  credential_enc TEXT NOT NULL,
  provider_meta_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'ok',
  quota_total INTEGER,
  quota_used INTEGER,
  last_checked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(provider, name)
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_provider TEXT NOT NULL,
  source_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  target_provider TEXT NOT NULL,
  target_account_id INTEGER NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL,
  share_url TEXT NOT NULL,
  pwd_enc TEXT,
  target_dir TEXT NOT NULL,
  source_save_dir TEXT,
  transfer_mode TEXT NOT NULL DEFAULT 'auto',
  keep_source_copy INTEGER NOT NULL DEFAULT 0,
  cron TEXT NOT NULL DEFAULT '0 3 * * *',
  filters_json TEXT NOT NULL DEFAULT '{}',
  rename_json TEXT NOT NULL DEFAULT '{}',
  download_enabled INTEGER NOT NULL DEFAULT 1,
  download_subdir TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  status_reason TEXT,
  next_run_at INTEGER,
  lease_until INTEGER,
  last_run_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  remote_key TEXT NOT NULL,
  source_path TEXT NOT NULL,
  saved_path TEXT,
  source_saved_path TEXT,
  name TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  md5 TEXT,
  is_dir INTEGER NOT NULL DEFAULT 0,
  first_seen_at INTEGER NOT NULL,
  save_status TEXT NOT NULL DEFAULT 'pending',
  save_error TEXT,
  save_attempts INTEGER NOT NULL DEFAULT 0,
  save_next_retry_at INTEGER,
  relay_status TEXT NOT NULL DEFAULT 'disabled',
  download_status TEXT NOT NULL DEFAULT 'disabled',
  local_path TEXT,
  downloaded_bytes INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  UNIQUE(subscription_id, remote_key)
);

CREATE TABLE IF NOT EXISTS downloads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE,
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

CREATE TABLE IF NOT EXISTS relay_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  source_provider TEXT NOT NULL,
  source_account_id INTEGER NOT NULL REFERENCES accounts(id),
  target_provider TEXT NOT NULL,
  target_account_id INTEGER NOT NULL REFERENCES accounts(id),
  source_path TEXT NOT NULL,
  target_path TEXT NOT NULL,
  staging_path TEXT NOT NULL,
  handle TEXT,
  state TEXT NOT NULL DEFAULT 'queued',
  bytes_done INTEGER NOT NULL DEFAULT 0,
  bytes_total INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  error TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER REFERENCES subscriptions(id) ON DELETE SET NULL,
  trigger TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL DEFAULT 'running',
  stats_json TEXT NOT NULL DEFAULT '{}',
  error TEXT
);

CREATE TABLE IF NOT EXISTS tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'agent',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  result TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE INDEX IF NOT EXISTS ix_sub_due ON subscriptions(enabled, status, next_run_at);
CREATE INDEX IF NOT EXISTS ix_items_known ON items(subscription_id, save_status, save_next_retry_at);
CREATE INDEX IF NOT EXISTS ix_downloads_queue ON downloads(provider, account_id, state, next_retry_at);
CREATE INDEX IF NOT EXISTS ix_relay_queue ON relay_jobs(state, next_retry_at);
CREATE INDEX IF NOT EXISTS ix_audit_created ON audit_log(created_at);
