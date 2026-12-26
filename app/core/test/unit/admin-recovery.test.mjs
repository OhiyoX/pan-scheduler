import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/db/index.mjs";
import * as audit from "../../src/db/repositories/audit.mjs";
import * as oauth from "../../src/db/repositories/oauth.mjs";
import * as preauth from "../../src/db/repositories/preauth.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as users from "../../src/db/repositories/users.mjs";
import { createSession, sidHash } from "../../src/auth/session.mjs";
import { encryptTotpSecret } from "../../src/auth/totp.mjs";
import { hashPassword, verifyPassword } from "../../src/auth/crypto.mjs";
import { resetAdminPassword, resetAdminTotp } from "../../src/auth/admin-recovery.mjs";
import { createServer } from "../../src/web/server.mjs";
import { listenFetchable } from "../helpers/listen.mjs";
import { repoRoot } from "../helpers/repo-root.mjs";

const OLD_PASSWORD = "old-admin-password";
const NEW_PASSWORD = "new-admin-password";
const SCRIPT = fileURLToPath(new URL("../../scripts/admin-recovery.mjs", import.meta.url));
const CONFIG = { appSecret: "x".repeat(40), sessionTtlMs: 3600_000, trustProxy: false };

// Everything the recovery helpers must not touch. settings/sessions/audit_log
// are the only tables the helpers own, so they are excluded on purpose.
const BUSINESS_TABLES = [
  "providers", "accounts", "subscriptions", "items", "downloads", "relay_jobs",
  "runs", "tokens", "users", "oauth_clients", "oauth_codes",
  "admin_preauth", "dir_cache", "drive_index", "drive_queries",
];

function setup(t, prefix = "admin-recovery-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const opened = openDb({ path: join(dir, "hub.db") });
  t.after(() => {
    try {
      opened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { db: opened.db, dir, opened };
}

function seedAdmin(db, { totp = true } = {}) {
  settings.set(db, "admin_password", hashPassword(OLD_PASSWORD));
  if (totp) {
    settings.set(db, "admin_totp_enabled", "1");
    settings.set(db, "admin_totp_secret", encryptTotpSecret(CONFIG, "JBSWY3DPEHPK3PXP"));
    settings.set(db, "admin_recovery_codes", JSON.stringify(["a".repeat(64)]));
    settings.set(db, "admin_totp_last_step", "123456");
  }
}

function activeAdminSessions(db, count = 2) {
  const out = [];
  for (let index = 0; index < count; index += 1) {
    out.push(createSession(db, CONFIG, "admin"));
  }
  return out;
}

function seedBusinessRows(db) {
  db.prepare(`INSERT INTO accounts(provider,name,credential_enc,provider_meta_json,created_at,updated_at)
    VALUES('baidu','business-account','cipher','{}',?,?)`).run(Date.now(), Date.now());
  db.prepare(`INSERT INTO tokens(label,prefix,hash,role,created_at)
    VALUES('agent-key','bp_','hash','agent',?)`).run(Date.now());
}

function seedOauthToken(db, { familyId, userId, username, hash }) {
  oauth.tokens.put(db, {
    tokenHash: hash,
    prefix: hash.slice(0, 12),
    kind: "access",
    clientId: "client-1",
    familyId,
    scopes: ["mcp.read"],
    userId,
    username,
    userRevision: 0,
    resource: "https://pan.example.test/mcp",
    expiresAt: Date.now() + 3600_000,
  });
}

function businessCounts(db) {
  return Object.fromEntries(BUSINESS_TABLES.map((table) => [
    table,
    Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n),
  ]));
}

function auditRows(db, action) {
  return db.prepare("SELECT * FROM audit_log WHERE action=? ORDER BY id").all(action);
}

test("resetAdminPassword replaces the hash, keeps TOTP replay state, revokes admin sessions and OAuth families", (t) => {
  const { db } = setup(t);
  seedAdmin(db);
  const [first, second] = activeAdminSessions(db);
  seedBusinessRows(db);
  seedOauthToken(db, {
    familyId: "admin-family", userId: 0, username: "admin", hash: "admin-access-hash",
  });
  seedOauthToken(db, {
    familyId: "user-family", userId: 1, username: "alice", hash: "user-access-hash",
  });
  const before = businessCounts(db);

  resetAdminPassword(db, { password: NEW_PASSWORD });

  const stored = settings.get(db, "admin_password");
  assert.equal(verifyPassword(OLD_PASSWORD, stored), false, "old password must stop working");
  assert.equal(verifyPassword(NEW_PASSWORD, stored), true, "new password must work");
  assert.equal(settings.get(db, "admin_totp_last_step"), "123456",
    "TOTP is still enabled, so its replay watermark must survive");

  for (const { sid } of [first, second]) {
    const row = db.prepare("SELECT revoked_at FROM sessions WHERE sid_hash=?").get(sidHash(sid));
    assert.ok(row.revoked_at, "admin sessions must be revoked");
  }

  const rows = auditRows(db, "admin.recovery.password");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor, "admin");
  assert.equal(rows[0].result, "ok");
  assert.equal(rows[0].payload_json.includes(NEW_PASSWORD), false);
  assert.equal(rows[0].payload_json.includes(OLD_PASSWORD), false);
  assert.equal(rows[0].payload_json.includes("scrypt$"), false);

  const adminToken = db.prepare("SELECT revoked_at FROM oauth_tokens WHERE family_id='admin-family'").get();
  const userToken = db.prepare("SELECT revoked_at FROM oauth_tokens WHERE family_id='user-family'").get();
  assert.ok(adminToken.revoked_at, "admin OAuth families must be revoked");
  assert.equal(userToken.revoked_at, null, "another user's OAuth family must survive");

  assert.deepEqual(businessCounts(db), before, "recovery must not write business tables");
});

test("CLI recovery deletes pending admin codes and preauth challenges only", (t) => {
  const { db } = setup(t);
  seedAdmin(db);
  const expiresAt = Date.now() + 300_000;
  oauth.codes.put(db, {
    codeHash: "admin-code-hash", clientId: "client-1", redirectUri: "https://example.test/cb",
    codeChallenge: "challenge", scopes: ["mcp.read"], resource: "https://pan.example.test/mcp",
    sessionSidHash: "sid", userId: 0, username: "admin", userRevision: 0, expiresAt,
  });
  oauth.codes.put(db, {
    codeHash: "user-code-hash", clientId: "client-1", redirectUri: "https://example.test/cb",
    codeChallenge: "challenge", scopes: ["mcp.read"], resource: "https://pan.example.test/mcp",
    sessionSidHash: "sid", userId: 1, username: "alice", userRevision: 0, expiresAt,
  });
  preauth.put(db, { nonceHash: "admin-nonce", subject: "admin", expiresAt });
  preauth.put(db, { nonceHash: "user-nonce", subject: "user:1", expiresAt });

  resetAdminPassword(db, { password: NEW_PASSWORD });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM oauth_codes WHERE code_hash='admin-code-hash'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM oauth_codes WHERE code_hash='user-code-hash'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_preauth WHERE subject='admin'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_preauth WHERE subject='user:1'").get().n, 1);

  const newAdminCode = {
    codeHash: "admin-code-2", clientId: "client-1", redirectUri: "https://example.test/cb",
    codeChallenge: "challenge", scopes: ["mcp.read"], resource: "https://pan.example.test/mcp",
    sessionSidHash: "sid", userId: 0, username: "admin", userRevision: 0, expiresAt,
  };
  oauth.codes.put(db, newAdminCode);
  preauth.put(db, { nonceHash: "admin-nonce-2", subject: "admin", expiresAt });
  resetAdminTotp(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM oauth_codes WHERE code_hash='admin-code-2'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_preauth WHERE subject='admin'").get().n, 0);
});

test("resetAdminPassword clears the replay watermark when TOTP is disabled", (t) => {
  const { db } = setup(t);
  seedAdmin(db, { totp: false });
  settings.set(db, "admin_totp_last_step", "999999");

  resetAdminPassword(db, { password: NEW_PASSWORD });

  assert.equal(settings.get(db, "admin_totp_last_step"), null);
});

test("resetAdminTotp clears every TOTP setting and revokes admin sessions", (t) => {
  const { db } = setup(t);
  seedAdmin(db);
  const [session] = activeAdminSessions(db);
  seedBusinessRows(db);
  const before = businessCounts(db);

  resetAdminTotp(db);

  for (const key of [
    "admin_totp_secret", "admin_totp_enabled", "admin_recovery_codes", "admin_totp_last_step",
  ]) {
    assert.equal(settings.get(db, key), null, `${key} must be removed`);
  }
  const row = db.prepare("SELECT revoked_at FROM sessions WHERE sid_hash=?").get(sidHash(session.sid));
  assert.ok(row.revoked_at, "admin sessions must be revoked");

  const rows = auditRows(db, "admin.recovery.totp");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].payload_json.includes("JBSWY3DPEHPK3PXP"), false);
  assert.ok(audit.verifyChain(db).ok, "audit chain must stay valid");
  assert.deepEqual(businessCounts(db), before, "recovery must not write business tables");
});

test("resetAdminPassword refuses short passwords without changing anything", (t) => {
  const { db } = setup(t);
  seedAdmin(db);
  const [session] = activeAdminSessions(db);
  const beforeHash = settings.get(db, "admin_password");

  assert.throws(
    () => resetAdminPassword(db, { password: "too-short" }),
    /12/,
  );

  assert.equal(settings.get(db, "admin_password"), beforeHash);
  assert.equal(settings.get(db, "admin_totp_last_step"), "123456");
  const row = db.prepare("SELECT revoked_at FROM sessions WHERE sid_hash=?").get(sidHash(session.sid));
  assert.equal(row.revoked_at, null);
  assert.equal(auditRows(db, "admin.recovery.password").length, 0);
});

test("recovery leaves other users' sessions alone", (t) => {
  const { db } = setup(t);
  seedAdmin(db);
  const adminSession = createSession(db, CONFIG, "admin");
  const userId = users.create(db, {
    username: "alice",
    displayName: "Alice",
    passwordHash: hashPassword("alice-password-1"),
  });
  const userSession = createSession(db, CONFIG, `user:${userId}`, { revision: 0 });

  resetAdminPassword(db, { password: NEW_PASSWORD });

  assert.ok(db.prepare("SELECT revoked_at FROM sessions WHERE sid_hash=?")
    .get(sidHash(adminSession.sid)).revoked_at);
  assert.equal(db.prepare("SELECT revoked_at FROM sessions WHERE sid_hash=?")
    .get(sidHash(userSession.sid)).revoked_at, null);
});

test("login stops asking for an OTP after --reset-totp clears the flag", async (t) => {
  const { db } = setup(t, "admin-recovery-login-");
  seedAdmin(db);
  const app = createServer({ config: CONFIG, db, services: { routes: [] } });
  const server = await listenFetchable(app);
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const before = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: "admin", password: OLD_PASSWORD }),
  });
  assert.equal(before.status, 302);
  assert.match(before.headers.get("location"), /^\/login\/otp/);
  assert.equal(before.headers.get("set-cookie")?.includes("bp_session="), false);

  resetAdminTotp(db);

  const after = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: "admin", password: OLD_PASSWORD }),
  });
  assert.equal(after.status, 302);
  assert.equal(after.headers.get("location"), "/");
  assert.match(after.headers.get("set-cookie") ?? "", /bp_session=/);
  assert.equal(after.headers.get("set-cookie")?.includes("bp_preauth="), false);
});

test("CLI --password reads stdin, writes the new hash and prints no secret", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "admin-recovery-cli-"));
  let opened = openDb({ path: join(dir, "hub.db") });
  const created = activeAdminSessions(opened.db, 1);
  seedAdmin(opened.db);
  opened.close();

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const args = [SCRIPT, "--password"];
  const run = spawnSync(process.execPath, args, {
    input: `${NEW_PASSWORD}\n`,
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: dir },
  });

  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.includes(NEW_PASSWORD), false, "stdout must not echo the password");
  assert.equal(run.stderr.includes(NEW_PASSWORD), false, "stderr must not echo the password");
  assert.equal(args.join(" ").includes(NEW_PASSWORD), false, "password must never be argv");

  opened = openDb({ path: join(dir, "hub.db") });
  try {
    const stored = settings.get(opened.db, "admin_password");
    assert.equal(verifyPassword(OLD_PASSWORD, stored), false);
    assert.equal(verifyPassword(NEW_PASSWORD, stored), true);
    assert.equal(settings.get(opened.db, "admin_totp_last_step"), "123456");
    const row = opened.db.prepare("SELECT revoked_at FROM sessions WHERE sid_hash=?")
      .get(sidHash(created[0].sid));
    assert.ok(row.revoked_at);
    assert.equal(auditRows(opened.db, "admin.recovery.password").length, 1);
  } finally {
    opened.close();
  }
});

test("CLI --password rejects a short password with exit 1", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "admin-recovery-short-"));
  let opened = openDb({ path: join(dir, "hub.db") });
  seedAdmin(opened.db);
  opened.close();

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const run = spawnSync(process.execPath, [SCRIPT, "--password"], {
    input: "short\n",
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: dir },
  });

  assert.equal(run.status, 1);
  assert.equal(run.stdout.includes("short"), false);
  opened = openDb({ path: join(dir, "hub.db") });
  try {
    assert.equal(verifyPassword(OLD_PASSWORD, settings.get(opened.db, "admin_password")), true);
  } finally {
    opened.close();
  }
});

test("CLI --reset-totp clears TOTP and exits 0", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "admin-recovery-totp-"));
  let opened = openDb({ path: join(dir, "hub.db") });
  seedAdmin(opened.db);
  opened.close();

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const run = spawnSync(process.execPath, [SCRIPT, "--reset-totp"], {
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: dir },
  });

  assert.equal(run.status, 0, run.stderr);
  opened = openDb({ path: join(dir, "hub.db") });
  try {
    for (const key of [
      "admin_totp_secret", "admin_totp_enabled", "admin_recovery_codes", "admin_totp_last_step",
    ]) {
      assert.equal(settings.get(opened.db, key), null);
    }
    assert.equal(auditRows(opened.db, "admin.recovery.totp").length, 1);
  } finally {
    opened.close();
  }
});

test("CLI --verify-audit prints ok, then the first bad id, and never changes rows or head", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "admin-recovery-audit-"));
  let opened = openDb({ path: join(dir, "hub.db") });
  audit.write(opened.db, { actor: "admin", action: "one" });
  audit.write(opened.db, { actor: "admin", action: "two" });
  opened.close();

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const snapshot = () => {
    opened = openDb({ path: join(dir, "hub.db") });
    try {
      return {
        rows: opened.db.prepare("SELECT * FROM audit_log ORDER BY id").all(),
        head: settings.get(opened.db, "audit_chain_head"),
      };
    } finally {
      opened.close();
    }
  };

  const beforeOk = snapshot();
  const ok = spawnSync(process.execPath, [SCRIPT, "--verify-audit"], {
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: dir },
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), "ok");
  assert.deepEqual(snapshot(), beforeOk, "--verify-audit must not write");

  opened = openDb({ path: join(dir, "hub.db") });
  opened.db.prepare("UPDATE audit_log SET payload_json=? WHERE id=2").run('{"tampered":true}');
  opened.close();
  const beforeBad = snapshot();

  const bad = spawnSync(process.execPath, [SCRIPT, "--verify-audit"], {
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: dir },
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /bad id 2/);
  assert.deepEqual(snapshot(), beforeBad, "a failed verification must still be read-only");
});

test("CLI without a mode prints usage and exits 1", () => {
  const run = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: tmpdir() },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--password/);
});

test("CLI refuses a missing hub.db instead of creating an empty one", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "admin-recovery-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "hub.db");

  const run = spawnSync(process.execPath, [SCRIPT, "--verify-audit"], {
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: dir },
  });

  assert.equal(run.status, 1);
  assert.match(run.stderr, /数据库不存在/);
  assert.equal(existsSync(dbPath), false, "the recovery script must not create a database");
});

test("CLI rejects inline --password=<secret> without echoing it", () => {
  const secret = "inline-secret-must-not-leak";
  const run = spawnSync(process.execPath, [SCRIPT, `--password=${secret}`], {
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: tmpdir() },
  });

  assert.equal(run.status, 1);
  assert.equal(run.stdout.includes(secret), false);
  assert.equal(run.stderr.includes(secret), false);
});

test("the running core mounts the operator scripts, so recovery ships with it", () => {
  const root = repoRoot;
  const compose = readFileSync(join(root, "docker-compose.yaml"), "utf8");
  // The image carries dependencies only; scripts come from the checkout.
  assert.match(
    compose,
    /- \.\/app\/core\/scripts:\/app\/scripts:ro/,
    "the app service must mount app/core/scripts read-only at /app/scripts",
  );
  const entry = readFileSync(join(root, "app/core/entrypoint.sh"), "utf8");
  assert.match(entry, /node src\/main\.mjs/, "the entrypoint starts the core");
});

test("the installer requires and writes PUBLIC_BASE_URL into a fresh .env", () => {
  const root = repoRoot;
  const installer = readFileSync(join(root, "deploy/install-nas.sh"), "utf8");
  assert.match(installer, /validate_public_base_url\(\)/);
  assert.match(installer, /缺少或为空 PUBLIC_BASE_URL/);
  assert.match(installer, /PUBLIC_BASE_URL='\$\{PUBLIC_BASE_URL\}'/);
  assert.match(installer, /AUDIT_RETENTION_DAYS='\$\{AUDIT_RETENTION_DAYS\}'/);

  const example = readFileSync(join(root, ".env.example"), "utf8");
  assert.match(example, /^PUBLIC_BASE_URL=/m);
  assert.match(example, /^AUDIT_RETENTION_DAYS=90$/m);
});

test("CLI reset refuses a database without an admin password", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "admin-recovery-uninit-"));
  const opened = openDb({ path: join(dir, "hub.db") });
  settings.set(opened.db, "admin_totp_enabled", "1");
  opened.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const run = spawnSync(process.execPath, [SCRIPT, "--reset-totp"], {
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: dir },
  });

  assert.equal(run.status, 1);
  assert.match(run.stderr, /还没有管理员密码/);
  const reopened = openDb({ path: join(dir, "hub.db") });
  try {
    assert.equal(settings.get(reopened.db, "admin_totp_enabled"), "1", "refusal must not write");
    assert.equal(auditRows(reopened.db, "admin.recovery.totp").length, 0);
  } finally {
    reopened.close();
  }
});
