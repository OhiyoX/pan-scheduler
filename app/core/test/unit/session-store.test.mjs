import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/db/index.mjs";
import * as users from "../../src/db/repositories/users.mjs";
import { deriveKeys, hashPassword, hashToken, signHmac } from "../../src/auth/crypto.mjs";
import {
  createSession, readSession, revokeSession, revokeSubjectSessions,
} from "../../src/auth/session.mjs";

const CONFIG = { appSecret: "s".repeat(40), sessionTtlMs: 3600_000 };
const HOUR = 3600_000;

function setup(t) {
  const opened = openDb({ path: ":memory:" });
  t.after(() => opened.close());
  return opened.db;
}

function addUser(db, username = "alice") {
  const id = users.create(db, {
    username,
    displayName: username,
    passwordHash: hashPassword("correct horse"),
  });
  return { id, row: users.get(db, id) };
}

test("a created session can be read back and the database keeps only the sid hash", (t) => {
  const db = setup(t);
  const { sid, cookieValue } = createSession(db, CONFIG, "admin", {
    revision: 0, userAgent: "UA", ttlMs: 4 * HOUR,
  });
  const session = readSession(db, CONFIG, cookieValue);
  assert.deepEqual(
    { subject: session.subject, revision: session.revision, sid: session.sid },
    { subject: "admin", revision: 0, sid },
  );
  assert.equal(session.username, "admin");
  assert.ok(session.expiresAt > Date.now());

  const row = db.prepare("SELECT * FROM sessions").get();
  assert.deepEqual(Object.keys(row).sort(), [
    "created_at", "expires_at", "last_seen_at", "revision", "revoked_at", "sid_hash",
    "subject", "user_agent",
  ]);
  assert.equal(row.sid_hash, hashToken(sid));
  for (const value of Object.values(row)) {
    assert.ok(!String(value).includes(sid), "the raw sid is never stored");
  }
});

test("a tampered or malformed cookie is refused", (t) => {
  const db = setup(t);
  const { cookieValue } = createSession(db, CONFIG, "admin", { ttlMs: HOUR });
  const [body, signature] = cookieValue.split(".");
  assert.equal(readSession(db, CONFIG, null), null);
  assert.equal(readSession(db, CONFIG, ""), null);
  assert.equal(readSession(db, CONFIG, cookieValue + "x"), null);
  assert.equal(readSession(db, CONFIG, `${body}.AAAA`), null);
  assert.equal(readSession(db, CONFIG, `${body}x.${signature}`), null);
  assert.equal(readSession(db, CONFIG, `${body}.${signature}.extra`), null);
});

test("an expired session cannot be read", (t) => {
  const db = setup(t);
  const { cookieValue } = createSession(db, CONFIG, "admin", { ttlMs: -1000 });
  assert.equal(readSession(db, CONFIG, cookieValue), null);
  assert.ok(db.prepare("SELECT expires_at FROM sessions").get().expires_at < Date.now());
});

test("revokeSession cuts one session off", (t) => {
  const db = setup(t);
  const kept = createSession(db, CONFIG, "admin", { ttlMs: HOUR });
  const dropped = createSession(db, CONFIG, "admin", { ttlMs: HOUR });
  assert.ok(readSession(db, CONFIG, kept.cookieValue));
  revokeSession(db, CONFIG, dropped.sid);
  assert.ok(readSession(db, CONFIG, kept.cookieValue));
  assert.equal(readSession(db, CONFIG, dropped.cookieValue), null);
});

test("revokeSubjectSessions keeps the named sid and spares other subjects", (t) => {
  const db = setup(t);
  const alice = addUser(db);
  const current = createSession(db, CONFIG, `user:${alice.id}`, { revision: alice.row.revision });
  const older = createSession(db, CONFIG, `user:${alice.id}`, { revision: alice.row.revision });
  const admin = createSession(db, CONFIG, "admin", { revision: 0 });

  revokeSubjectSessions(db, CONFIG, `user:${alice.id}`, current.sid);
  assert.ok(readSession(db, CONFIG, current.cookieValue));
  assert.equal(readSession(db, CONFIG, older.cookieValue), null);
  assert.ok(readSession(db, CONFIG, admin.cookieValue), "another subject keeps its sessions");

  revokeSubjectSessions(db, CONFIG, `user:${alice.id}`);
  assert.equal(readSession(db, CONFIG, current.cookieValue), null);
});

test("a user session needs the live user row, enabled=1 and a matching revision", (t) => {
  const db = setup(t);
  const alice = addUser(db);
  const session = createSession(db, CONFIG, `user:${alice.id}`, { revision: alice.row.revision });
  const read = readSession(db, CONFIG, session.cookieValue);
  assert.equal(read.subject, `user:${alice.id}`);
  assert.equal(read.username, "alice");
  assert.equal(read.revision, alice.row.revision);

  users.update(db, alice.id, { passwordHash: hashPassword("another password") });
  assert.equal(readSession(db, CONFIG, session.cookieValue), null, "a password change ends the session");

  const again = addUser(db, "bob");
  const bobSession = createSession(db, CONFIG, `user:${again.id}`, { revision: again.row.revision });
  users.update(db, again.id, { enabled: false });
  assert.equal(readSession(db, CONFIG, bobSession.cookieValue), null, "a disabled user has no session");
});

test("a session for a missing user is refused", (t) => {
  const db = setup(t);
  const { cookieValue } = createSession(db, CONFIG, "user:999", { revision: 1 });
  assert.equal(readSession(db, CONFIG, cookieValue), null);
});

// A cookie from before server-side sessions: same signature, no sub row yet.
function legacyCookie(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${signHmac(deriveKeys(CONFIG.appSecret).sessionKey, body)}`;
}

test("a pre-upgrade admin cookie is adopted as a revocable session row", (t) => {
  const db = setup(t);
  const expires = Date.now() + HOUR;
  const cookieValue = legacyCookie({ u: "admin", sid: "legacy-sid", iat: Date.now(), exp: expires });
  const session = readSession(db, CONFIG, cookieValue);
  assert.equal(session.subject, "admin");
  assert.equal(session.sid, "legacy-sid");
  assert.equal(session.expiresAt, expires);
  const row = db.prepare("SELECT * FROM sessions").get();
  assert.equal(row.subject, "admin");
  assert.equal(row.sid_hash, hashToken("legacy-sid"));
  assert.equal(row.expires_at, expires);

  revokeSession(db, CONFIG, "legacy-sid");
  assert.equal(readSession(db, CONFIG, cookieValue), null, "the migrated session can be revoked");
});

test("legacy cookies for a named user or past expiry are refused", (t) => {
  const db = setup(t);
  assert.equal(readSession(db, CONFIG, legacyCookie({
    u: "alice", sid: "legacy-user", exp: Date.now() + HOUR,
  })), null);
  assert.equal(readSession(db, CONFIG, legacyCookie({
    u: "admin", sid: "legacy-old", exp: Date.now() - 1,
  })), null);
  assert.equal(readSession(db, CONFIG, legacyCookie({ sid: "no-user", exp: Date.now() + HOUR })), null);
});

test("createSession defaults to a 4 h admin TTL and a 12 h user TTL", (t) => {
  const db = setup(t);
  const alice = addUser(db);
  const admin = createSession(db, CONFIG, "admin");
  const user = createSession(db, CONFIG, `user:${alice.id}`, { revision: alice.row.revision });
  const row = (sid) => db.prepare("SELECT * FROM sessions WHERE sid_hash=?").get(hashToken(sid));
  // created_at is stamped separately from the TTL deadline, so under load the
  // difference can be a millisecond short of the nominal value.
  const near = (actual, expected) => assert.ok(
    actual >= expected - 1000 && actual <= expected,
    `expected about ${expected} ms, got ${actual}`,
  );
  near(row(admin.sid).expires_at - row(admin.sid).created_at, 4 * HOUR);
  near(row(user.sid).expires_at - row(user.sid).created_at, 12 * HOUR);
});
