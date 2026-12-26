import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as audit from "../../src/db/repositories/audit.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as oauth from "../../src/db/repositories/oauth.mjs";
import * as sessions from "../../src/db/repositories/sessions.mjs";
import { prune } from "../../src/maintenance/audit-retention.mjs";
import { cleanup } from "../../src/maintenance/token-cleanup.mjs";

const DAY = 24 * 60 * 60 * 1000;

function setup(t, prefix = "audit-chain-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const opened = openDb({ path: join(dir, "hub.db") });
  t.after(() => {
    try {
      opened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return opened;
}

function appendThree(db) {
  return [
    audit.write(db, { actor: "admin", action: "first", payload: { n: 1 } }),
    audit.write(db, { actor: "admin", action: "second", payload: { n: 2 } }),
    audit.write(db, { actor: "pi", action: "third", payload: { n: 3 }, result: "denied" }),
  ];
}

// Legacy rows: insert without hashes, seal them normally, then append one fresh
// row. The head is never deleted after sealing; prune tests therefore exercise
// the same state production reaches.
function seedOldAndRecent(db) {
  const insert = db.prepare(`INSERT INTO audit_log(actor,action,payload_json,result,created_at)
    VALUES(?,?,?,?,?)`);
  const old = Date.now() - 2 * DAY;
  insert.run("admin", "old.one", '{"n":1}', "ok", old);
  insert.run("admin", "old.two", '{"n":2}', "ok", old);
  assert.equal(audit.ensureChain(db), 2);
  const oldLastHash = db.prepare("SELECT hash FROM audit_log WHERE id=2").get().hash;
  const recentId = audit.write(db, { actor: "admin", action: "recent", payload: { n: 3 } });
  return { oldIds: [1, 2], recentId, oldLastHash };
}

test("three appended rows form a verifiable chain", (t) => {
  const { db } = setup(t);
  const ids = appendThree(db);
  const rows = db.prepare("SELECT * FROM audit_log ORDER BY id").all();

  assert.equal(rows[0].prev_hash, "", "the first row starts at genesis");
  assert.equal(rows[1].prev_hash, rows[0].hash);
  assert.equal(rows[2].prev_hash, rows[1].hash);
  assert.equal(settings.get(db, "audit_chain_head"), rows[2].hash);

  // The formula is fixed: field order never depends on object keys.
  const expected = createHash("sha256")
    .update([
      rows[0].prev_hash,
      rows[0].actor,
      rows[0].action,
      rows[0].payload_json,
      rows[0].result,
      String(rows[0].created_at),
    ].join("\n"))
    .digest("hex");
  assert.equal(rows[0].hash, expected);
  assert.equal(audit.chainPayload(rows[0]).toString("utf8"),
    [rows[0].prev_hash, rows[0].actor, rows[0].action, rows[0].payload_json,
      rows[0].result, String(rows[0].created_at)].join("\n"));

  assert.deepEqual(audit.verifyChain(db), { ok: true, checked: 3 });
  assert.deepEqual(ids.map((id) => Number(id)), [1, 2, 3]);
});

test("an altered row is reported by id", (t) => {
  const { db } = setup(t);
  const [, second] = appendThree(db);
  db.prepare("UPDATE audit_log SET payload_json=? WHERE id=?").run('{"n":99}', second);

  const result = audit.verifyChain(db);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "hash");
  assert.equal(result.badId, Number(second));
});

test("a deleted middle row breaks the chain", (t) => {
  const { db } = setup(t);
  const ids = appendThree(db);
  db.prepare("DELETE FROM audit_log WHERE id=?").run(ids[1]);

  const result = audit.verifyChain(db);
  assert.equal(result.ok, false);
  // The next surviving row still points at the deleted row's hash.
  assert.equal(result.reason, "prev");
  assert.equal(result.badId, Number(ids[2]));
});

test("deleting the last row is caught by the stored head", (t) => {
  const { db } = setup(t);
  const ids = appendThree(db);
  db.prepare("DELETE FROM audit_log WHERE id=?").run(ids[2]);

  const result = audit.verifyChain(db);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "head");
  assert.equal(result.checked, 2);
  assert.equal(result.badId, undefined, "a tail cut is not blamed on a row");
});

test("an empty log verifies", (t) => {
  const { db } = setup(t);
  assert.deepEqual(audit.verifyChain(db), { ok: true, checked: 0 });
});

test("a missing head plus a deleted tail fails instead of verifying", (t) => {
  const { db } = setup(t);
  const ids = appendThree(db);
  settings.remove(db, "audit_chain_head");
  db.prepare("DELETE FROM audit_log WHERE id=?").run(ids[2]);

  const result = audit.verifyChain(db);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "head_missing");
});

test("a missing head never re-seals rows that already have hashes", (t) => {
  const { db } = setup(t);
  const ids = appendThree(db);
  db.prepare("UPDATE audit_log SET payload_json=? WHERE id=?").run('{"n":99}', ids[1]);
  const before = db.prepare("SELECT id, hash FROM audit_log ORDER BY id").all();
  settings.remove(db, "audit_chain_head");

  assert.equal(audit.ensureChain(db), 0);
  assert.equal(settings.get(db, "audit_chain_head"), null, "no new head is minted");
  const after = db.prepare("SELECT id, hash FROM audit_log ORDER BY id").all();
  assert.deepEqual(after, before, "existing hashes are never overwritten");
  assert.equal(audit.verifyChain(db).reason, "head_missing");
  assert.throws(
    () => audit.write(db, { actor: "admin", action: "after.head.loss", payload: {} }),
    /head is missing/,
    "appending is refused rather than starting a second genesis",
  );
});

test("existing rows without hashes are backfilled once, in id order", (t) => {
  const { db } = setup(t);
  const insert = db.prepare(`INSERT INTO audit_log(actor,action,payload_json,result,created_at)
    VALUES(?,?,?,?,?)`);
  insert.run("admin", "old.one", '{"a":1}', "ok", 1000);
  insert.run("admin", "old.two", '{"a":2}', null, 2000);
  insert.run("admin", "old.three", '{"a":3}', "error", 3000);

  assert.equal(audit.ensureChain(db), 3);
  const rows = db.prepare("SELECT * FROM audit_log ORDER BY id").all();
  assert.equal(rows[0].prev_hash, "");
  assert.equal(rows[1].prev_hash, rows[0].hash);
  assert.equal(rows[2].prev_hash, rows[1].hash);
  assert.equal(settings.get(db, "audit_chain_head"), rows[2].hash);
  assert.deepEqual(audit.verifyChain(db), { ok: true, checked: 3 });

  // Idempotent: a second call has nothing left to seal.
  assert.equal(audit.ensureChain(db), 0);
});

test("write backfills a legacy log before appending", (t) => {
  const { db } = setup(t);
  db.prepare(`INSERT INTO audit_log(actor,action,payload_json,result,created_at)
    VALUES(?,?,?,?,?)`).run("admin", "legacy", "{}", "ok", 1000);
  assert.equal(settings.get(db, "audit_chain_head"), null);

  audit.write(db, { actor: "admin", action: "new", payload: { ok: true } });
  const rows = db.prepare("SELECT * FROM audit_log ORDER BY id").all();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].prev_hash, rows[0].hash);
  assert.deepEqual(audit.verifyChain(db), { ok: true, checked: 2 });
});

test("prune keeps an audit.prune anchor and verification resumes there", (t) => {
  const { db } = setup(t);
  const { oldIds, recentId, oldLastHash } = seedOldAndRecent(db);

  const result = prune(db, { days: 1 });
  assert.equal(result.removed, 2);
  assert.deepEqual(result.anchor, { id: oldIds[1], hash: oldLastHash });

  const remaining = db.prepare("SELECT * FROM audit_log ORDER BY id").all();
  assert.deepEqual(remaining.map((row) => row.id), [recentId, recentId + 1]);
  const anchorRow = remaining[1];
  assert.equal(anchorRow.action, "audit.prune");
  const payload = JSON.parse(anchorRow.payload_json);
  assert.deepEqual(payload, {
    from: oldIds[0],
    to: oldIds[1],
    lastHash: oldLastHash,
    count: 2,
  });
  assert.equal(settings.get(db, "audit_chain_anchor"), JSON.stringify(result.anchor));

  assert.deepEqual(audit.verifyChain(db), { ok: true, checked: 2 });

  // Rows added after the prune continue from the kept anchor.
  audit.write(db, { actor: "admin", action: "after.prune", payload: {} });
  assert.deepEqual(audit.verifyChain(db), { ok: true, checked: 3 });
});

test("post-prune head loss keeps the anchor boundary and fails closed", (t) => {
  const { db } = setup(t);
  seedOldAndRecent(db);
  prune(db, { days: 1 });
  const anchorSetting = settings.get(db, "audit_chain_anchor");
  const expectedHead = settings.get(db, "audit_chain_head");

  settings.remove(db, "audit_chain_head");
  assert.equal(audit.ensureChain(db), 0);
  assert.equal(settings.get(db, "audit_chain_head"), null);
  assert.equal(settings.get(db, "audit_chain_anchor"), anchorSetting, "the boundary survives");
  assert.equal(audit.verifyChain(db).reason, "head_missing");

  // Restoring the real head proves the anchor itself was never damaged.
  settings.set(db, "audit_chain_head", expectedHead);
  assert.deepEqual(audit.verifyChain(db), { ok: true, checked: 2 });
});

test("with an anchor, an unhashed suffix is sealed from the boundary hash", (t) => {
  const { db } = setup(t);
  const { recentId } = seedOldAndRecent(db);
  const { anchor } = prune(db, { days: 1 });
  // Simulate a crash that left only the recent row unsealed after the boundary:
  // drop the prune row and strip the recent row's chain fields.
  db.prepare("DELETE FROM audit_log WHERE action='audit.prune'").run();
  db.prepare("UPDATE audit_log SET prev_hash=NULL, hash=NULL WHERE id=?").run(recentId);
  settings.remove(db, "audit_chain_head");

  assert.equal(audit.ensureChain(db), 1);
  const row = db.prepare("SELECT * FROM audit_log WHERE id=?").get(recentId);
  assert.equal(row.prev_hash, anchor.hash, "sealing starts at the boundary, not genesis");
  assert.equal(settings.get(db, "audit_chain_head"), row.hash);
  assert.deepEqual(audit.verifyChain(db), { ok: true, checked: 1 });
});

test("prune detects a changed anchor row", (t) => {
  const { db } = setup(t);
  const { oldIds } = seedOldAndRecent(db);
  const { anchor } = prune(db, { days: 1 });
  const pruneRow = db.prepare("SELECT id FROM audit_log WHERE action='audit.prune'").get();

  db.prepare("UPDATE audit_log SET payload_json=? WHERE id=?").run("{}", pruneRow.id);
  const result = audit.verifyChain(db);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "hash");
  assert.equal(result.badId, pruneRow.id);
  assert.equal(anchor.id, oldIds[1]);
});

test("prune without keeping the anchor row still resumes from the boundary", (t) => {
  const { db } = setup(t);
  const { recentId } = seedOldAndRecent(db);

  const result = prune(db, { days: 1, keepAnchor: false });
  assert.equal(result.removed, 3);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='audit.prune'").get().n, 0);
  const remaining = db.prepare("SELECT * FROM audit_log ORDER BY id").all();
  assert.deepEqual(remaining.map((row) => row.id), [recentId], "recent rows survive");
  assert.equal(settings.get(db, "audit_chain_head"), remaining[0].hash);
  assert.deepEqual(audit.verifyChain(db), { ok: true, checked: 1 });

  audit.write(db, { actor: "admin", action: "after.prune", payload: {} });
  assert.deepEqual(audit.verifyChain(db), { ok: true, checked: 2 });
});

test("prune is a no-op when nothing is old enough", (t) => {
  const { db } = setup(t);
  appendThree(db);
  assert.deepEqual(prune(db, { days: 90 }), { removed: 0, anchor: null });
  assert.deepEqual(audit.verifyChain(db), { ok: true, checked: 3 });
});

test("cleanup removes expired codes, stale tokens and sessions, and expired preauth", (t) => {
  const { db } = setup(t);
  const now = Date.now();
  const monthAgo = now - 30 * DAY - DAY;

  // Authorization codes: expired unused + consumed more than 24h ago go;
  // a fresh code stays.
  oauth.codes.put(db, {
    codeHash: "expired-code", clientId: "c", redirectUri: "http://x/cb",
    codeChallenge: "ch", scopes: ["mcp.read"], resource: "r",
    sessionSidHash: "sid", userId: 0, username: "admin", userRevision: 1,
    expiresAt: now - 60_000,
  });
  oauth.codes.put(db, {
    codeHash: "used-code", clientId: "c", redirectUri: "http://x/cb",
    codeChallenge: "ch", scopes: ["mcp.read"], resource: "r",
    sessionSidHash: "sid", userId: 0, username: "admin", userRevision: 1,
    expiresAt: now - 3 * DAY,
  });
  db.prepare("UPDATE oauth_codes SET consumed_at=? WHERE code_hash=?").run(now - 2 * DAY, "used-code");
  oauth.codes.put(db, {
    codeHash: "fresh-code", clientId: "c", redirectUri: "http://x/cb",
    codeChallenge: "ch", scopes: ["mcp.read"], resource: "r",
    sessionSidHash: "sid", userId: 0, username: "admin", userRevision: 1,
    expiresAt: now + 60_000,
  });

  const token = (overrides) => oauth.tokens.put(db, {
    prefix: "bp_", kind: "access", clientId: "c", familyId: "f",
    scopes: ["mcp.read"], userId: 0, username: "admin", userRevision: 1,
    resource: "r", ...overrides,
  });
  token({ tokenHash: "access-expired", expiresAt: monthAgo });
  const staleRefresh = token({ tokenHash: "refresh-revoked", kind: "refresh", expiresAt: now + DAY });
  db.prepare("UPDATE oauth_tokens SET revoked_at=? WHERE id=?").run(monthAgo, staleRefresh);
  token({ tokenHash: "access-recent-expiry", expiresAt: now - DAY });
  token({ tokenHash: "refresh-live", kind: "refresh", expiresAt: now + 30 * DAY });

  sessions.create(db, { sidHash: "session-expired", subject: "admin", revision: 0, expiresAt: monthAgo });
  sessions.create(db, { sidHash: "session-revoked", subject: "admin", revision: 0, expiresAt: now + DAY });
  db.prepare("UPDATE sessions SET revoked_at=? WHERE sid_hash=?").run(monthAgo, "session-revoked");
  sessions.create(db, { sidHash: "session-live", subject: "admin", revision: 0, expiresAt: now + DAY });

  db.prepare("INSERT INTO admin_preauth(nonce_hash,subject,expires_at) VALUES(?,?,?)")
    .run("preauth-expired", "admin", now - 1000);
  db.prepare("INSERT INTO admin_preauth(nonce_hash,subject,expires_at) VALUES(?,?,?)")
    .run("preauth-live", "admin", now + 60_000);

  assert.deepEqual(cleanup(db), {
    codes: 2, access: 1, refresh: 1, sessions: 2, preauth: 1,
  });

  assert.equal(db.prepare("SELECT COUNT(*) n FROM oauth_codes").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM oauth_tokens").get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sessions").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM admin_preauth").get().n, 1);
  // The survivors are the fresh / live rows, not an arbitrary subset.
  assert.ok(db.prepare("SELECT 1 FROM oauth_codes WHERE code_hash='fresh-code'").get());
  assert.ok(db.prepare("SELECT 1 FROM oauth_tokens WHERE token_hash='refresh-live'").get());
  assert.ok(db.prepare("SELECT 1 FROM sessions WHERE sid_hash='session-live'").get());
  assert.ok(db.prepare("SELECT 1 FROM admin_preauth WHERE nonce_hash='preauth-live'").get());

  // Running it again removes nothing and leaves the chain untouched.
  assert.deepEqual(cleanup(db), {
    codes: 0, access: 0, refresh: 0, sessions: 0, preauth: 0,
  });
});
