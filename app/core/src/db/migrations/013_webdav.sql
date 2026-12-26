-- WebDAV gateway credentials. Each row maps one Basic-Auth user to one
-- provider account and a root path; it is not a local storage account.
CREATE TABLE IF NOT EXISTS webdav_credentials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  provider TEXT NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  root_path TEXT NOT NULL DEFAULT '/',
  read_only INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS ix_webdav_credentials_account
  ON webdav_credentials(provider, account_id);
