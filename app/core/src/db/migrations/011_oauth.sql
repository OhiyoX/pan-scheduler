-- OAuth 2.1 authorization server, multi-user accounts and server-side sessions.
--
-- Tokens, authorization codes, client secrets and preauth nonces are stored as
-- SHA-256 only; the raw value exists in the request and the response, never in
-- this database. Nothing here rewrites an existing table except by adding
-- nullable columns, so the previous code keeps working against an upgraded file.

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '["mcp.read"]',
  tool_policy_json TEXT,                            -- NULL = 不额外限制；规则见 §8.2
  window_json TEXT,                                 -- NULL = 不限时；规则见 §8.3
  allowed_accounts_json TEXT DEFAULT '[]',           -- NULL = 不隔离（全部）；[] = 无；[id,…] = 只看这些
  enabled INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,   -- 改密/停用/改 scope 时 +1，会话据此立即失效
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE oauth_clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT NOT NULL UNIQUE,
  client_secret_hash TEXT,                 -- NULL = 公开客户端
  client_name TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL,
  grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  tool_policy_json TEXT,                           -- NULL = 不额外限制；客户端上限
  window_json TEXT,                                -- NULL = 不限时；客户端上限
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  resource TEXT NOT NULL,
  session_sid_hash TEXT NOT NULL,        -- SHA-256(sid)，Cookie 里才是原值
  user_id INTEGER NOT NULL,               -- 0 = admin
  username TEXT NOT NULL,
  user_revision INTEGER NOT NULL,         -- 与 users.revision 比对
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE TABLE oauth_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,                   -- 前 12 字符，只用于页面识别
  kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  client_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  capabilities_json TEXT,                  -- 令牌级工具策略；NULL = 不额外限制（仍受 scope/用户/客户端约束）
  window_json TEXT,                        -- 令牌级时间窗；NULL = 不限时
  user_id INTEGER NOT NULL,               -- 0 = admin
  username TEXT NOT NULL,                 -- 删号后审计仍可读
  user_revision INTEGER NOT NULL,         -- 改密/停用/改 scope 后令牌立即失效
  resource TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  replaced_by_hash TEXT,
  last_used_at INTEGER
);

-- 静态令牌也支持账号隔离；存量令牌保持 NULL = 全部。
-- 工具策略只有 capabilities_json 一列（design §8.2），不再加第二列。
ALTER TABLE tokens ADD COLUMN allowed_accounts_json TEXT;

CREATE TABLE sessions (
  sid_hash TEXT PRIMARY KEY,              -- SHA-256(sid)，Cookie 里才是原值
  subject TEXT NOT NULL,                  -- 'admin' 或 'user:<id>'
  revision INTEGER NOT NULL,
  user_agent TEXT,                        -- 截断到 120 字符
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX ix_sessions_subject ON sessions(subject, revoked_at);

-- 密码通过后、TOTP 通过前的 5 分钟一次性凭据。
CREATE TABLE admin_preauth (
  nonce_hash TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

-- 审计链；存量行在升级时按 id 顺序补 hash，链头写入 settings
ALTER TABLE audit_log ADD COLUMN prev_hash TEXT;
ALTER TABLE audit_log ADD COLUMN hash TEXT;
CREATE INDEX ix_audit_hash ON audit_log(hash);

CREATE INDEX ix_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX ix_oauth_tokens_client ON oauth_tokens(client_id);
CREATE INDEX ix_oauth_codes_expiry ON oauth_codes(expires_at);
