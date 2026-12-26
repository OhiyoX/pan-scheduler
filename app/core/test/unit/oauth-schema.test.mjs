import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb, SCHEMA_VERSION } from "../../src/db/index.mjs";
import * as users from "../../src/db/repositories/users.mjs";
import * as sessions from "../../src/db/repositories/sessions.mjs";
import * as oauth from "../../src/db/repositories/oauth.mjs";
import * as preauth from "../../src/db/repositories/preauth.mjs";
import * as tokens from "../../src/db/repositories/tokens.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function setup(prefix = "ps-oauth-schema-") {
  return openDb({ path: join(mkdtempSync(join(tmpdir(), prefix)), "hub.db") });
}

function setupFrom(path) {
  return openDb({ path });
}

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all();
const columnNames = (db, table) => columns(db, table).map((column) => column.name);
const tableNames = (db) => db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all()
  .map((row) => row.name);
const indexNames = (db) => db
  .prepare("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name")
  .all()
  .map((row) => row.name);

test("migration 011 creates the OAuth, user and session tables", () => {
  const { db, close } = setup();
  try {
    assert.equal(SCHEMA_VERSION, 19);
    const names = tableNames(db);
    for (const table of ["users", "sessions", "admin_preauth", "oauth_clients", "oauth_codes", "oauth_tokens"]) {
      assert.ok(names.includes(table), `table ${table} exists`);
    }
    const allowedAccounts = columns(db, "users").find((column) => column.name === "allowed_accounts_json");
    assert.equal(allowedAccounts.notnull, 0, "NULL means the user is not isolated");
    assert.match(String(allowedAccounts.dflt_value), /\[\]/, "a new user starts with no accounts");
    assert.deepEqual(columnNames(db, "users"), [
      "id", "username", "display_name", "password_hash", "scopes_json", "tool_policy_json",
      "window_json", "allowed_accounts_json", "enabled", "revision", "created_at", "updated_at",
    ]);
    assert.deepEqual(columnNames(db, "sessions"), [
      "sid_hash", "subject", "revision", "user_agent", "created_at", "last_seen_at",
      "expires_at", "revoked_at",
    ]);
    assert.deepEqual(columnNames(db, "admin_preauth"), ["nonce_hash", "subject", "expires_at", "used_at"]);
    assert.deepEqual(columnNames(db, "oauth_clients"), [
      "id", "client_id", "client_secret_hash", "client_name", "redirect_uris_json",
      "grant_types_json", "token_endpoint_auth_method", "tool_policy_json", "window_json",
      "created_at", "last_used_at", "revoked_at",
    ]);
    assert.deepEqual(columnNames(db, "oauth_codes"), [
      "code_hash", "client_id", "redirect_uri", "code_challenge", "scopes_json", "resource",
      "session_sid_hash", "user_id", "username", "user_revision", "created_at", "expires_at", "consumed_at",
    ]);
    assert.deepEqual(columnNames(db, "oauth_tokens"), [
      "id", "token_hash", "prefix", "kind", "client_id", "family_id", "scopes_json",
      "capabilities_json", "window_json", "user_id", "username", "user_revision", "resource",
      "created_at", "expires_at", "revoked_at", "replaced_by_hash", "last_used_at",
    ]);
    for (const index of [
      "ix_sessions_subject", "ix_audit_hash", "ix_oauth_tokens_family",
      "ix_oauth_tokens_client", "ix_oauth_codes_expiry",
    ]) {
      assert.ok(indexNames(db).includes(index), `index ${index} exists`);
    }
  } finally {
    close();
  }
});

test("upgrading a v10 database keeps existing static tokens working", () => {
  const path = join(mkdtempSync(join(tmpdir(), "ps-oauth-upgrade-")), "hub.db");
  const legacy = new DatabaseSync(path);
  const migrations = new URL("../../src/db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql") && name < "011_").sort()) {
    legacy.exec(readFileSync(new URL(file, migrations), "utf8"));
  }
  legacy.exec("PRAGMA user_version=10");
  legacy.prepare("INSERT INTO tokens(label,prefix,hash,role,created_at) VALUES(?,?,?,?,?)")
    .run("legacy", "ps_", "legacy-hash", "agent", 1);
  legacy.close();

  const { db, close } = setupFrom(path);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
    const row = db.prepare("SELECT * FROM tokens WHERE hash=?").get("legacy-hash");
    assert.equal(row.label, "legacy", "the existing token is preserved");
    assert.equal(row.allowed_accounts_json, null, "NULL keeps the old see-everything behaviour");
    assert.equal("tool_policy_json" in row, false, "no second static policy column");
    assert.equal(tokens.findByHash(db, "legacy-hash").id, row.id,
      "static Bearer lookup keeps working after the upgrade");
  } finally {
    close();
  }
});

test("migration 011 only adds columns to the existing tokens and audit tables", () => {
  const { db, close } = setup();
  try {
    assert.ok(columnNames(db, "tokens").includes("allowed_accounts_json"));
    assert.equal(columnNames(db, "tokens").includes("tool_policy_json"), false,
      "capabilities_json stays the single static-token policy column");
    assert.ok(columnNames(db, "audit_log").includes("prev_hash"));
    assert.ok(columnNames(db, "audit_log").includes("hash"));
  } finally {
    close();
  }
});

test("users create, read, update and remove", () => {
  const { db, close } = setup();
  try {
    const id = users.create(db, {
      username: "alice",
      displayName: "Alice",
      passwordHash: "scrypt-hash",
      scopes: ["mcp.read"],
      toolPolicy: [{ tool: "list_files", args: { accountId: 2 } }],
      allowedAccounts: [2],
      window: { tz: "Asia/Shanghai", days: [1, 2, 3, 4, 5] },
      enabled: true,
    });
    assert.ok(id > 0);

    const row = users.byUsername(db, "ALICE");
    assert.ok(row, "username lookup is case-insensitive");
    assert.equal(row.id, id);
    assert.equal(row.display_name, "Alice");
    assert.equal(row.enabled, 1);
    assert.equal(row.revision, 1);
    assert.deepEqual(row.scopes, ["mcp.read"]);
    assert.deepEqual(row.toolPolicy, [{ tool: "list_files", args: { accountId: 2 } }]);
    assert.deepEqual(row.allowedAccounts, [2]);
    assert.deepEqual(row.window, { tz: "Asia/Shanghai", days: [1, 2, 3, 4, 5] });
    assert.equal(users.get(db, id).username, "alice");
    assert.equal(users.get(db, 9999), null);
    assert.equal(users.byUsername(db, "nobody"), null);
    assert.equal(users.list(db).length, 1);
    const defaultedId = users.create(db, { username: "carol", displayName: "Carol", passwordHash: "h" });
    assert.deepEqual(users.get(db, defaultedId).allowedAccounts, [], "new users start with no accounts");
    users.remove(db, defaultedId);
    assert.equal(users.list(db)[0].id, id);

    users.update(db, id, {
      displayName: "Alice B.",
      passwordHash: "new-hash",
      scopes: ["mcp.read", "mcp.write"],
      toolPolicy: null,
      allowedAccounts: null,
      window: null,
      enabled: false,
      ignored: "not a column",
    });
    const updated = users.get(db, id);
    assert.equal(updated.display_name, "Alice B.");
    assert.equal(updated.password_hash, "new-hash");
    assert.deepEqual(updated.scopes, ["mcp.read", "mcp.write"]);
    assert.equal(updated.toolPolicy, null);
    assert.equal(updated.allowedAccounts, null, "NULL round-trips as not isolated");
    assert.equal(updated.allowed_accounts_json, null);
    assert.equal(updated.window, null);
    assert.equal(updated.enabled, 0);
    assert.equal(updated.revision, 2, "password, scope and status changes bump revision once");
    assert.ok(updated.updated_at >= updated.created_at);

    // Writing the same values again is not a change and must not invalidate sessions.
    users.update(db, id, { passwordHash: "new-hash", scopes: ["mcp.read", "mcp.write"], enabled: false });
    assert.equal(users.get(db, id).revision, 2, "unchanged sensitive values do not bump revision");

    // A cosmetic change must not invalidate sessions.
    users.update(db, id, { displayName: "Alice C." });
    assert.equal(users.get(db, id).revision, 2);

    users.remove(db, id);
    assert.equal(users.get(db, id), null);
    assert.equal(users.list(db).length, 0);
  } finally {
    close();
  }
});

test("users tolerate corrupt JSON instead of throwing", () => {
  const { db, close } = setup();
  try {
    const id = users.create(db, { username: "bob", displayName: "Bob", passwordHash: "h" });
    db.prepare("UPDATE users SET scopes_json='{', tool_policy_json='nope', allowed_accounts_json='[' WHERE id=?")
      .run(id);
    const row = users.get(db, id);
    assert.deepEqual(row.scopes, []);
    assert.equal(row.toolPolicy, null);
    assert.deepEqual(row.allowedAccounts, []);
  } finally {
    close();
  }
});

test("sessions create, find, list, revoke and revokeSubject", () => {
  const { db, close } = setup();
  try {
    const expiresAt = Date.now() + HOUR;
    sessions.create(db, {
      sidHash: "hash-a", subject: "user:1", revision: 3,
      userAgent: "x".repeat(200), expiresAt,
    });
    sessions.create(db, {
      sidHash: "hash-b", subject: "user:1", revision: 3,
      userAgent: "phone", expiresAt: expiresAt + 1,
    });
    sessions.create(db, {
      sidHash: "hash-admin", subject: "admin", revision: 0, expiresAt,
    });

    const row = sessions.find(db, "hash-a");
    assert.ok(row);
    assert.equal(row.subject, "user:1");
    assert.equal(row.revision, 3);
    assert.equal(row.user_agent.length, 120, "user agent is truncated to 120 characters");
    assert.ok(row.created_at > 0);
    assert.equal(row.last_seen_at > 0, true);
    assert.equal(sessions.find(db, "missing"), null);
    assert.equal(sessions.list(db).length, 3);

    sessions.revoke(db, "hash-b");
    assert.ok(sessions.find(db, "hash-b").revoked_at > 0);
    assert.equal(sessions.find(db, "hash-a").revoked_at, null);

    sessions.revokeSubject(db, "user:1", "hash-a");
    assert.equal(sessions.find(db, "hash-a").revoked_at, null, "the excluded session stays valid");
    assert.ok(sessions.find(db, "hash-b").revoked_at > 0);

    sessions.revokeSubject(db, "user:1");
    assert.ok(sessions.find(db, "hash-a").revoked_at > 0);
    assert.equal(sessions.find(db, "hash-admin").revoked_at, null);
  } finally {
    close();
  }
});

test("oauth clients create, look up, list and revoke", () => {
  const { db, close } = setup();
  try {
    const publicId = oauth.clients.create(db, {
      clientId: "client-public",
      clientName: "Claude",
      redirectUris: ["https://claude.ai/callback"],
      toolPolicy: ["search_drive"],
      window: { tz: "Asia/Shanghai", start: "09:00", end: "22:00" },
    });
    const secretId = oauth.clients.create(db, {
      clientId: "client-secret",
      clientSecretHash: "sha256-secret",
      clientName: "Cursor",
      redirectUris: ["https://cursor.sh/cb"],
      grantTypes: ["authorization_code"],
      tokenEndpointAuthMethod: "client_secret_post",
    });

    const publicRow = oauth.clients.byClientId(db, "client-public");
    assert.equal(publicRow.id, publicId);
    assert.equal(publicRow.client_secret_hash, null);
    assert.equal(publicRow.token_endpoint_auth_method, "none");
    assert.deepEqual(publicRow.redirectUris, ["https://claude.ai/callback"]);
    assert.deepEqual(publicRow.grantTypes, ["authorization_code", "refresh_token"]);
    assert.deepEqual(publicRow.toolPolicy, ["search_drive"]);
    assert.deepEqual(publicRow.window, { tz: "Asia/Shanghai", start: "09:00", end: "22:00" });

    const secretRow = oauth.clients.get(db, secretId);
    assert.equal(secretRow.client_id, "client-secret");
    assert.equal(secretRow.client_secret_hash, "sha256-secret");
    assert.deepEqual(secretRow.grantTypes, ["authorization_code"]);
    assert.equal(oauth.clients.get(db, 9999), null);
    assert.equal(oauth.clients.byClientId(db, "missing"), null);
    assert.equal(oauth.clients.list(db).length, 2);

    oauth.clients.revoke(db, secretId);
    assert.ok(oauth.clients.byClientId(db, "client-secret").revoked_at > 0);
    oauth.clients.revokeByClientId(db, "client-public");
    assert.ok(oauth.clients.byClientId(db, "client-public").revoked_at > 0);

    // A client_id that looks numeric must not be mistaken for a row id.
    oauth.clients.create(db, {
      clientId: "12345", clientName: "Numeric", redirectUris: ["https://numeric.example/cb"],
    });
    assert.throws(() => oauth.clients.revoke(db, "12345"), TypeError);
    assert.equal(oauth.clients.byClientId(db, "12345").revoked_at, null);
    oauth.clients.revokeByClientId(db, "12345");
    assert.ok(oauth.clients.byClientId(db, "12345").revoked_at > 0);
  } finally {
    close();
  }
});

test("oauth codes are single use, expire and are pruned", () => {
  const { db, close } = setup();
  try {
    const now = Date.now();
    const base = {
      clientId: "client-public",
      redirectUri: "https://claude.ai/callback",
      codeChallenge: "challenge",
      scopes: ["mcp.read"],
      resource: "https://pan.example/mcp",
      sessionSidHash: "sid-hash",
      userId: 7,
      username: "alice",
      userRevision: 2,
    };
    oauth.codes.put(db, { ...base, codeHash: "code-1", expiresAt: now + MINUTE });
    oauth.codes.put(db, { ...base, codeHash: "code-expired", expiresAt: now - MINUTE });

    const consumed = oauth.codes.consume(db, "code-1");
    assert.ok(consumed);
    assert.equal(consumed.username, "alice");
    assert.deepEqual(consumed.scopes, ["mcp.read"]);
    assert.ok(consumed.consumed_at > 0);
    assert.equal(oauth.codes.consume(db, "code-1"), null, "a code cannot be consumed twice");
    assert.equal(oauth.codes.consume(db, "code-expired"), null, "an expired code cannot be consumed");
    assert.equal(oauth.codes.consume(db, "missing"), null);

    const removed = oauth.codes.deleteExpired(db, now);
    assert.equal(removed, 1, "the expired code is removed; the used code stays for replay detection");

    // A consumed code is kept long enough to recognise a replay, then pruned.
    const consumedAt = consumed.consumed_at;
    assert.equal(oauth.codes.deleteExpired(db, consumedAt + 2 * MINUTE), 0);
    assert.ok(db.prepare("SELECT 1 FROM oauth_codes WHERE code_hash='code-1'").get(),
      "a recently consumed code is still present at t0 + 2 minutes");
    assert.equal(oauth.codes.deleteExpired(db, consumedAt + 24 * HOUR + 1), 1);
    assert.equal(db.prepare("SELECT 1 FROM oauth_codes WHERE code_hash='code-1'").get(), undefined,
      "a consumed code is gone after 24 hours");
  } finally {
    close();
  }
});

test("oauth tokens support lookup, family revocation and active listing", () => {
  const { db, close } = setup();
  try {
    const now = Date.now();
    const base = {
      prefix: "oa_abcdefghijkl",
      clientId: "client-public",
      familyId: "family-1",
      scopes: ["mcp.read"],
      userId: 7,
      username: "alice",
      userRevision: 2,
      resource: "https://pan.example/mcp",
    };
    const accessId = oauth.tokens.put(db, {
      ...base, tokenHash: "access-1", kind: "access", capabilities: ["search_drive"],
      expiresAt: now + HOUR,
    });
    oauth.tokens.put(db, {
      ...base, tokenHash: "refresh-1", kind: "refresh", window: { tz: "Asia/Shanghai" },
      expiresAt: now + 24 * HOUR,
    });
    oauth.tokens.put(db, {
      ...base, tokenHash: "access-2", kind: "access", familyId: "family-2",
      expiresAt: now - MINUTE,
    });

    assert.ok(accessId > 0);
    const access = oauth.tokens.findAccess(db, "access-1");
    assert.equal(access.username, "alice");
    assert.deepEqual(access.scopes, ["mcp.read"]);
    assert.deepEqual(access.capabilities, ["search_drive"]);
    assert.equal(oauth.tokens.findAccess(db, "refresh-1"), null);
    const refresh = oauth.tokens.findRefresh(db, "refresh-1");
    assert.equal(refresh.kind, "refresh");
    assert.deepEqual(refresh.window, { tz: "Asia/Shanghai" });
    assert.equal(oauth.tokens.findRefresh(db, "missing"), null);
    assert.equal(oauth.tokens.findAccess(db, "access-1").revoked_at, null);

    assert.equal(oauth.tokens.listActive(db).length, 2, "expired tokens are not active");
    assert.equal(oauth.tokens.listActive(db, { clientId: "client-public" }).length, 2);
    assert.equal(oauth.tokens.listActive(db, { kind: "refresh" }).length, 1);

    oauth.tokens.revokeFamily(db, "family-1");
    assert.ok(oauth.tokens.findAccess(db, "access-1").revoked_at > 0);
    assert.ok(oauth.tokens.findRefresh(db, "refresh-1").revoked_at > 0);
    assert.equal(oauth.tokens.listActive(db, { clientId: "client-public" }).length, 0);
  } finally {
    close();
  }
});

test("preauth nonces are single use and expire", () => {
  const { db, close } = setup();
  try {
    const now = Date.now();
    preauth.put(db, { nonceHash: "nonce-1", subject: "admin", expiresAt: now + MINUTE });
    preauth.put(db, { nonceHash: "nonce-expired", subject: "admin", expiresAt: now - MINUTE });

    const row = preauth.consume(db, "nonce-1");
    assert.equal(row.subject, "admin");
    assert.ok(row.used_at > 0);
    assert.equal(preauth.consume(db, "nonce-1"), null, "replay is rejected");
    assert.equal(preauth.consume(db, "nonce-expired"), null);
    assert.equal(preauth.consume(db, "missing"), null);
  } finally {
    close();
  }
});

test("static tokens carry an account scope column and patch grants selectively", () => {
  const { db, close } = setup();
  try {
    const id = tokens.create(db, {
      label: "pi",
      prefix: "ps_",
      hash: "hash-1",
      allowedAccounts: [1, 2],
    });
    const row = tokens.findByHash(db, "hash-1");
    assert.equal(row.id, id);
    assert.equal(row.allowed_accounts_json, "[1,2]");
    assert.ok(tokens.list(db)[0].allowed_accounts_json);
    assert.equal("tool_policy_json" in row, false, "capabilities_json is the only static policy column");

    tokens.setGrants(db, id, { window: { tz: "Asia/Shanghai" } });
    const windowOnly = tokens.findByHash(db, "hash-1");
    assert.equal(windowOnly.window_json, '{"tz":"Asia/Shanghai"}');
    assert.equal(windowOnly.capabilities_json, null, "columns absent from the patch are left alone");
    assert.equal(windowOnly.allowed_accounts_json, "[1,2]");

    tokens.setGrants(db, id, { capabilities: ["search_drive"], allowedAccounts: null });
    const after = tokens.findByHash(db, "hash-1");
    assert.equal(after.capabilities_json, '["search_drive"]');
    assert.equal(after.allowed_accounts_json, null, "NULL means the token sees every account");
    assert.equal(after.window_json, '{"tz":"Asia/Shanghai"}');
  } finally {
    close();
  }
});
