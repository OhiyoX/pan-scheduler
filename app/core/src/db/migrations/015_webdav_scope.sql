-- One credential may now reach every account (scope='all') instead of one
-- provider/account pair. SQLite cannot drop NOT NULL in place, so rebuild the
-- table and keep every existing row as scope='account'.
CREATE TABLE webdav_credentials_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  password_enc TEXT,
  scope TEXT NOT NULL DEFAULT 'account' CHECK(scope IN ('account','all')),
  provider TEXT,
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  root_path TEXT NOT NULL DEFAULT '/',
  read_only INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER,
  CHECK ((scope='account' AND account_id IS NOT NULL)
      OR (scope='all' AND account_id IS NULL)),
  CHECK (scope='account' OR provider IS NULL),
  CHECK (scope='account' OR root_path='/')
);

INSERT INTO webdav_credentials_new(
  id,username,password_hash,password_enc,scope,provider,account_id,root_path,
  read_only,enabled,created_at,updated_at,last_used_at
)
SELECT id,username,password_hash,password_enc,'account',provider,account_id,root_path,
       read_only,enabled,created_at,updated_at,last_used_at
FROM webdav_credentials;

DROP TABLE webdav_credentials;
ALTER TABLE webdav_credentials_new RENAME TO webdav_credentials;
CREATE INDEX ix_webdav_credentials_account
  ON webdav_credentials(provider, account_id);
