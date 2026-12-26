import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/db/index.mjs";
import {
  createSession, readSession, serializeCookie, csrfFor, verifyCsrf,
} from "../../src/auth/session.mjs";
import { clientIp, isSecureRequest, loginUser } from "../../src/web/auth.mjs";
import { hashPassword } from "../../src/auth/crypto.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as users from "../../src/db/repositories/users.mjs";

const config = { appSecret: "x".repeat(40), sessionTtlMs: 3600_000 };

function setup(t) {
  const opened = openDb({ path: ":memory:" });
  t.after(() => opened.close());
  return opened.db;
}

test("session round trip and expiry", (t) => {
  const db = setup(t);
  const { cookieValue } = createSession(db, config, "admin");
  const session = readSession(db, config, cookieValue);
  assert.equal(session.subject, "admin");
  assert.equal(session.username, "admin");
  assert.equal(readSession(db, config, cookieValue + "x"), null);
});

test("csrf is stable per session and rejects wrong value", (t) => {
  const db = setup(t);
  const { cookieValue } = createSession(db, config, "admin");
  const session = readSession(db, config, cookieValue);
  assert.equal(csrfFor(config, session), csrfFor(config, session));
  assert.equal(verifyCsrf(config, session, csrfFor(config, session)), true);
  assert.equal(verifyCsrf(config, session, "nope"), false);
  assert.equal(verifyCsrf(config, null, csrfFor(config, session)), false);
});

test("the session cookie is Secure only when the request arrived over TLS", () => {
  // A Secure cookie handed out over plain HTTP is dropped by the browser, so
  // the flag has to follow the request, not a global setting.
  assert.match(serializeCookie("v", 60), /HttpOnly; SameSite=Lax; Max-Age=60$/);
  assert.match(serializeCookie("v", 60, { secure: true }), /; Secure$/);
});

test("isSecureRequest believes x-forwarded-proto only behind a declared proxy", () => {
  const viaEdge = { socket: { remoteAddress: "172.18.0.1" }, headers: { "x-forwarded-proto": "https" } };
  assert.equal(isSecureRequest(viaEdge, { trustProxy: true }), true);
  assert.equal(isSecureRequest(viaEdge), false, "no TRUST_PROXY means the header is untrusted");
  const direct = { socket: { remoteAddress: "8.8.4.4" }, headers: { "x-forwarded-proto": "https" } };
  assert.equal(isSecureRequest(direct, { trustProxy: true }), false, "a public peer cannot claim TLS");
  const plain = { socket: { remoteAddress: "::ffff:172.18.0.1" }, headers: {} };
  assert.equal(isSecureRequest(plain, { trustProxy: true }), false);
});

test("clientIp only believes x-forwarded-for from a trusted loopback proxy", () => {
  const req = { socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" } };
  assert.equal(clientIp(req, { trustProxy: true }), "203.0.113.9");
  assert.equal(clientIp(req), "127.0.0.1", "without TRUST_PROXY the proxy address is the identity");
  const spoofed = { socket: { remoteAddress: "198.51.100.7" }, headers: { "x-forwarded-for": "203.0.113.9" } };
  assert.equal(clientIp(spoofed, { trustProxy: true }), "198.51.100.7");
});

test("loginUser distinguishes the admin setting from user rows", (t) => {
  const db = setup(t);
  settings.set(db, "admin_password", hashPassword("admin-password"));
  const id = users.create(db, {
    username: "alice", displayName: "Alice", passwordHash: hashPassword("alice-password"),
  });
  const alice = users.get(db, id);

  assert.deepEqual(loginUser(db, config, "admin", "admin-password"), { subject: "admin", revision: 0 });
  assert.deepEqual(
    loginUser(db, config, "Alice", "alice-password"),
    { subject: `user:${id}`, revision: alice.revision },
  );
  assert.equal(loginUser(db, config, "admin", "alice-password"), null);
  assert.equal(loginUser(db, config, "alice", "admin-password"), null);
  assert.equal(loginUser(db, config, "nobody", "whatever"), null, "unknown user and wrong password look alike");
  assert.equal(loginUser(db, config, "alice", "wrong"), null);
  assert.equal(loginUser(db, config, "", "x"), null);

  users.update(db, id, { enabled: false });
  assert.equal(loginUser(db, config, "alice", "alice-password"), null, "a disabled user cannot log in");
});
