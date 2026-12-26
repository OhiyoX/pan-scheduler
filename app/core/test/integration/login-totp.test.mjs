import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as users from "../../src/db/repositories/users.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import * as oauth from "../../src/db/repositories/oauth.mjs";
import { createSession } from "../../src/auth/session.mjs";
import { encryptTotpSecret, generateTotpSecret, totpCode } from "../../src/auth/totp.mjs";
import { hashRecoveryCode } from "../../src/auth/recovery.mjs";
import {
  deriveKeys, hashPassword, hashToken, signHmac,
} from "../../src/auth/crypto.mjs";
import { createServer, safeNext } from "../../src/web/server.mjs";
import { createAccountRoutes as createMyAccountRoutes } from "../../src/web/routes/account.mjs";
import { createTokenRoutes } from "../../src/web/routes/tokens.mjs";
import { createSettingsRoutes } from "../../src/web/routes/settings.mjs";
import { createAuditRoutes } from "../../src/web/routes/audit.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const PASSWORD = "admin-password";
const USER_PASSWORD = "alice-password-1";
const TOTP_SECRET = generateTotpSecret();
const REDIRECT = "http://127.0.0.1:9/callback";

async function start(t, { totp = false, recovery = [], totpSecret = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "login-totp-"));
  let opened = null;
  let server = null;
  t.after(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    opened?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  opened = openDb({ path: join(dir, "hub.db") });
  const config = {
    appSecret: "x".repeat(40), sessionTtlMs: 3600_000, port: 0, trustProxy: false,
  };
  settings.set(opened.db, "admin_password", hashPassword(PASSWORD));
  if (totp) {
    settings.set(opened.db, "admin_totp_enabled", "1");
    if (totpSecret) {
      settings.set(opened.db, "admin_totp_secret", encryptTotpSecret(config, TOTP_SECRET));
    }
  }
  if (recovery.length) {
    settings.set(opened.db, "admin_recovery_codes",
      JSON.stringify(recovery.map((code) => hashRecoveryCode(code))));
  }
  const routes = [
    ...createMyAccountRoutes(),
    ...createTokenRoutes(),
    ...createSettingsRoutes(),
    ...createAuditRoutes(),
  ];
  const app = createServer({ config, db: opened.db, services: { routes } });
  server = await listenFetchable(app);
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    db: opened.db,
    config,
  };
}

function passwordStep(base, { username = "admin", password = PASSWORD, next = null } = {}) {
  const body = new URLSearchParams({ username, password });
  if (next) body.set("next", next);
  return fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
}

function cookieValue(res, name) {
  const raw = res.headers.getSetCookie?.() ?? [res.headers.get("set-cookie") ?? ""];
  const found = raw.find((line) => line.startsWith(`${name}=`));
  return found ? found.split(";")[0] : null;
}

function hiddenValue(html, name) {
  const tags = [...html.matchAll(/<input\b[^>]*>/g)].map((match) => match[0]);
  const tag = tags.find((entry) => entry.includes(`name="${name}"`));
  return tag?.match(/value="([^"]*)"/)?.[1];
}

function preauthNonce(cookie) {
  const value = cookie.slice("bp_preauth=".length).split(".")[0];
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8")).nonce;
}

async function otpForm(base, { cookie, next = null } = {}) {
  const query = next ? `?next=${encodeURIComponent(next)}` : "";
  const res = await fetch(`${base}/login/otp${query}`, {
    headers: cookie ? { cookie } : {},
    redirect: "manual",
  });
  const html = await res.text();
  return { res, html, csrf: hiddenValue(html, "csrf") };
}

function otpPost(base, { cookie, csrf, code, next = null, origin = null }) {
  const body = new URLSearchParams({ code });
  if (csrf !== undefined) body.set("csrf", csrf);
  if (next) body.set("next", next);
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  if (cookie) headers.cookie = cookie;
  if (origin) headers.origin = origin;
  return fetch(`${base}/login/otp`, {
    method: "POST",
    redirect: "manual",
    headers,
    body,
  });
}

async function beginOtp(base, options = {}) {
  const login = await passwordStep(base, options);
  assert.equal(login.status, 302, "password step succeeds");
  assert.equal(login.headers.get("location").startsWith("/login/otp"), true);
  const cookie = cookieValue(login, "bp_preauth");
  assert.ok(cookie, "password step sets a preauth cookie");
  assert.equal(cookieValue(login, "bp_session"), null, "no real session before OTP");
  return { login, cookie, preauth: await otpForm(base, { cookie, next: options.next ?? null }) };
}

async function signInAdmin(base) {
  const res = await passwordStep(base);
  assert.equal(res.status, 302);
  return cookieValue(res, "bp_session");
}

async function signInUser(base, username, password) {
  const res = await passwordStep(base, { username, password });
  assert.equal(res.status, 302, `login for ${username}`);
  return { cookie: cookieValue(res, "bp_session"), location: res.headers.get("location") };
}

function csrfFrom(html) {
  return hiddenValue(html, "csrf");
}

function addUser(db, config, overrides = {}) {
  const { password = USER_PASSWORD, ...rest } = overrides;
  const id = users.create(db, {
    username: "alice",
    displayName: "Alice",
    passwordHash: hashPassword(password),
    scopes: ["mcp.read"],
    allowedAccounts: [],
    ...rest,
  });
  return users.get(db, id);
}

// ---------------------------------------------------------------------------
// Step 1: password-only login
// ---------------------------------------------------------------------------
test("password login without TOTP creates the session in one step", async (t) => {
  const { base, db } = await start(t);
  const res = await passwordStep(base);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/");
  assert.match(cookieValue(res, "bp_session") ?? "", /^bp_session=/);
  assert.equal(cookieValue(res, "bp_preauth"), null);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_preauth").get().n, 0);
});

// ---------------------------------------------------------------------------
// Step 2: two-step login
// ---------------------------------------------------------------------------
test("TOTP-enabled admin gets a preauth cookie and no session until the code is verified", async (t) => {
  const { base, db } = await start(t, { totp: true });
  const { login, cookie, preauth } = await beginOtp(base, { next: "/authorize?client_id=x" });

  assert.match(login.headers.get("location"), /^\/login\/otp\?next=%2Fauthorize/);
  assert.equal(preauth.res.status, 200);
  assert.match(preauth.html, /两步验证|验证码/);
  assert.ok(preauth.csrf, "OTP page carries a CSRF token bound to the preauth");

  const rows = db.prepare("SELECT * FROM admin_preauth").all();
  assert.equal(rows.length, 1);
  assert.match(rows[0].nonce_hash, /^[0-9a-f]{64}$/);
  assert.equal(rows[0].nonce_hash, hashToken(preauthNonce(cookie)), "only the nonce hash is stored");

  const ok = await otpPost(base, {
    cookie, csrf: preauth.csrf, code: totpCode(TOTP_SECRET), next: "/authorize?client_id=x",
  });
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get("location"), "/authorize?client_id=x");
  const session = cookieValue(ok, "bp_session");
  assert.ok(session, "correct OTP issues the real session");
  const cleared = (ok.headers.getSetCookie?.() ?? []).find((line) => line.startsWith("bp_preauth="));
  assert.match(cleared ?? "", /Max-Age=0/);

  const page = await fetch(`${base}/`, { headers: { cookie: session }, redirect: "manual" });
  assert.equal(page.status, 200);
});

test("a wrong OTP creates no session and consumes the preauth", async (t) => {
  const { base, db } = await start(t, { totp: true });
  const first = await beginOtp(base);

  const bad = await otpPost(base, { cookie: first.cookie, csrf: first.preauth.csrf, code: "000000" });
  assert.equal(bad.status, 401);
  assert.equal(cookieValue(bad, "bp_session"), null, "no session on a failed code");
  const badHtml = await bad.text();
  assert.match(badHtml, /验证码错误/);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM admin_preauth WHERE used_at IS NOT NULL").get().n,
    1,
    "the presented preauth is consumed before verification",
  );

  // Replaying the old preauth with the right code must still fail.
  const replay = await otpPost(base, {
    cookie: first.cookie, csrf: first.preauth.csrf, code: totpCode(TOTP_SECRET),
  });
  assert.equal(replay.status, 302);
  assert.equal(replay.headers.get("location"), "/login");
  assert.equal(cookieValue(replay, "bp_session"), null);

  // The failure response carries a fresh nonce, so an honest retry works
  // without re-entering the password.
  const retryCookie = cookieValue(bad, "bp_preauth");
  assert.ok(retryCookie && retryCookie !== first.cookie);
  const ok = await otpPost(base, {
    cookie: retryCookie, csrf: hiddenValue(badHtml, "csrf"), code: totpCode(TOTP_SECRET),
  });
  assert.equal(ok.status, 302);
  assert.ok(cookieValue(ok, "bp_session"));
});

test("the OTP endpoint refuses cross-site posts and a wrong CSRF token", async (t) => {
  const { base } = await start(t, { totp: true });
  const { cookie, preauth } = await beginOtp(base);

  const crossSite = await otpPost(base, {
    cookie, csrf: preauth.csrf, code: totpCode(TOTP_SECRET), origin: "http://evil.example",
  });
  assert.equal(crossSite.status, 403);
  assert.equal(cookieValue(crossSite, "bp_session"), null);

  const wrongCsrf = await otpPost(base, {
    cookie, csrf: "not-the-token", code: totpCode(TOTP_SECRET),
  });
  assert.equal(wrongCsrf.status, 403);
  assert.equal(cookieValue(wrongCsrf, "bp_session"), null);
});

test("an expired preauth cookie is sent back to the password step", async (t) => {
  const { base } = await start(t, { totp: true });
  const res = await fetch(`${base}/login/otp`, {
    headers: { cookie: "bp_preauth=forged.value" },
    redirect: "manual",
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/login");
});

test("a recovery code works once and is then removed", async (t) => {
  const { base, db } = await start(t, {
    totp: true,
    recovery: ["AAAA-BBBB-CCCC", "DDDD-EEEE-FFFF"],
  });

  const first = await beginOtp(base);
  const ok = await otpPost(base, {
    cookie: first.cookie, csrf: first.preauth.csrf, code: "aaaa bbbb cccc",
  });
  assert.equal(ok.status, 302);
  assert.ok(cookieValue(ok, "bp_session"));
  assert.equal(
    JSON.parse(settings.get(db, "admin_recovery_codes")).length,
    1,
    "the used recovery hash is removed",
  );

  // The same code is dead now.
  const second = await beginOtp(base);
  const reused = await otpPost(base, {
    cookie: second.cookie, csrf: second.preauth.csrf, code: "AAAA-BBBB-CCCC",
  });
  assert.equal(reused.status, 401);
  assert.equal(cookieValue(reused, "bp_session"), null);

  // The other code still works.
  const third = await beginOtp(base);
  const other = await otpPost(base, {
    cookie: third.cookie, csrf: third.preauth.csrf, code: "DDDD-EEEE-FFFF",
  });
  assert.equal(other.status, 302);
  assert.ok(cookieValue(other, "bp_session"));
});

test("a TOTP flag without a secret fails closed with an explicit error", async (t) => {
  const { base } = await start(t, { totp: true, totpSecret: false });
  const { login, cookie, preauth } = await beginOtp(base);

  assert.match(login.headers.get("location"), /^\/login\/otp/);
  assert.equal(cookieValue(login, "bp_session"), null, "no session from the password alone");
  assert.equal(preauth.res.status, 503);
  assert.match(preauth.html, /TOTP 未配置/);

  const post = await otpPost(base, {
    cookie, csrf: preauth.csrf, code: "123456",
  });
  assert.equal(post.status, 503);
  assert.equal(cookieValue(post, "bp_session"), null, "still no session");
  assert.match(await post.text(), /TOTP 未配置/);
});

test("a corrupt TOTP secret also fails closed", async (t) => {
  const { base, db } = await start(t, { totp: true });
  settings.set(db, "admin_totp_secret", "not-a-valid-encrypted-blob");
  const { cookie, preauth } = await beginOtp(base);

  assert.equal(preauth.res.status, 503);
  assert.match(preauth.html, /TOTP 未配置/);
  const post = await otpPost(base, {
    cookie, csrf: preauth.csrf, code: totpCode(TOTP_SECRET),
  });
  assert.equal(post.status, 503);
  assert.equal(cookieValue(post, "bp_session"), null);
  assert.match(await post.text(), /TOTP 未配置/);
});

test("an accepted TOTP code cannot start a second session in its window", async (t) => {
  const { base, db } = await start(t, { totp: true });
  const code = totpCode(TOTP_SECRET);

  const first = await beginOtp(base);
  const ok = await otpPost(base, { cookie: first.cookie, csrf: first.preauth.csrf, code });
  assert.equal(ok.status, 302);
  assert.ok(cookieValue(ok, "bp_session"), "the first login succeeds");
  const acceptedStep = Number(settings.get(db, "admin_totp_last_step"));
  assert.ok(acceptedStep > 0, "the accepted step is stored");

  const second = await beginOtp(base);
  const replay = await otpPost(base, { cookie: second.cookie, csrf: second.preauth.csrf, code });
  assert.equal(replay.status, 401);
  assert.equal(cookieValue(replay, "bp_session"), null, "the same code mints no session");
  assert.match(await replay.text(), /已被使用/);

  // A replay is not a wrong guess: the login limiter stays clear.
  assert.equal((await passwordStep(base)).status, 302);
});

test("a preauth that expired in the database cannot be used", async (t) => {
  const { base, db } = await start(t, { totp: true });
  const { cookie, preauth } = await beginOtp(base);
  db.prepare("UPDATE admin_preauth SET expires_at=? WHERE used_at IS NULL")
    .run(Date.now() - 1);

  const res = await otpPost(base, {
    cookie, csrf: preauth.csrf, code: totpCode(TOTP_SECRET),
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/login");
  assert.equal(cookieValue(res, "bp_session"), null);
});

test("five OTP failures lock the login for five minutes", async (t) => {
  const { base } = await start(t, { totp: true });

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const { cookie, preauth } = await beginOtp(base);
    const res = await otpPost(base, { cookie, csrf: preauth.csrf, code: "123456" });
    assert.equal(res.status, 401, `OTP failure ${attempt} is answered`);
  }

  const locked = await passwordStep(base);
  assert.equal(locked.status, 429);
  assert.match(await locked.text(), /登录失败次数过多/);
  assert.ok(Number(locked.headers.get("retry-after")) > 0);
});

test("the OTP lockout page still carries a usable CSRF token", async (t) => {
  const { base } = await start(t, { totp: true });

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const { cookie, preauth } = await beginOtp(base);
    assert.equal((await otpPost(base, { cookie, csrf: preauth.csrf, code: "123456" })).status, 401);
  }
  const first = await beginOtp(base);
  const second = await beginOtp(base);
  assert.equal(
    (await otpPost(base, { cookie: first.cookie, csrf: first.preauth.csrf, code: "123456" })).status,
    401,
    "the fifth failure locks the bucket",
  );

  const limited = await otpPost(base, {
    cookie: second.cookie, csrf: second.preauth.csrf, code: "123456",
  });
  assert.equal(limited.status, 429);
  const html = await limited.text();
  assert.ok(hiddenValue(html, "csrf"), "the lockout page still has a CSRF field");
});

// ---------------------------------------------------------------------------
// /account and the route gate
// ---------------------------------------------------------------------------
test("a normal user can only reach /account and sees only their own data", async (t) => {
  const { base, db, config } = await start(t);
  const account = accountsRepo.create(db, {
    provider: "baidu", name: "Alice Drive", credentialEnc: "x",
  });
  const hidden = accountsRepo.create(db, {
    provider: "quark", name: "Secret Drive", credentialEnc: "x",
  });
  const alice = addUser(db, config, { allowedAccounts: [account] });
  const bob = addUser(db, config, {
    username: "bob", displayName: "Bob", allowedAccounts: [hidden],
  });

  const client = oauth.clients.create(db, {
    clientId: "client-a", clientName: "Alice App", redirectUris: [REDIRECT],
  });
  const other = oauth.clients.create(db, {
    clientId: "client-b", clientName: "Bob App", redirectUris: [REDIRECT],
  });
  const now = Date.now();
  oauth.tokens.put(db, {
    tokenHash: hashToken("token-a"), prefix: "oa_alice", kind: "access", clientId: "client-a",
    familyId: "fam-alice", scopes: ["mcp.read"], userId: alice.id, username: "alice",
    userRevision: alice.revision, resource: `${base}/mcp`, expiresAt: now + 3600_000,
  });
  oauth.tokens.put(db, {
    tokenHash: hashToken("token-b"), prefix: "oa_bob", kind: "access", clientId: "client-b",
    familyId: "fam-bob", scopes: ["mcp.read"], userId: bob.id, username: "bob",
    userRevision: bob.revision, resource: `${base}/mcp`, expiresAt: now + 3600_000,
  });
  createSession(db, config, `user:${alice.id}`, {
    revision: alice.revision, userAgent: "Other Browser",
  });

  const { cookie, location } = await signInUser(base, "alice", USER_PASSWORD);
  assert.equal(location, "/account", "a normal user lands on their account page");

  const page = await fetch(`${base}/account`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Alice/);
  assert.match(html, /mcp\.read/);
  assert.match(html, /Alice Drive/);
  assert.match(html, /Alice App/);
  assert.doesNotMatch(html, /Secret Drive/);
  assert.doesNotMatch(html, /Bob App/);
  assert.match(html, /Other Browser/);
  assert.doesNotMatch(html, /令牌<\/a>/, "admin navigation is not offered");

  for (const path of ["/", "/users", "/tokens", "/settings", "/audit"]) {
    const res = await fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
    assert.equal(res.status, 302, `${path} is gated`);
    assert.equal(res.headers.get("location"), "/account");
  }
  // Logout stays reachable.
  const logout = await fetch(`${base}/logout`, {
    method: "POST", redirect: "manual", headers: { cookie },
  });
  assert.equal(logout.status, 403, "logout still reaches its CSRF check, not the gate");
});

test("a normal user keeps the public and OAuth routes during the gate", async (t) => {
  const { base, db, config } = await start(t);
  addUser(db, config);
  const { cookie } = await signInUser(base, "alice", USER_PASSWORD);

  for (const path of ["/healthz", "/version", "/assets/app.css"]) {
    const res = await fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
    assert.equal(res.status, 200, path);
  }
  const authorize = await fetch(`${base}/authorize`, { headers: { cookie }, redirect: "manual" });
  assert.equal(
    authorize.headers.get("location") === "/account",
    false,
    "/authorize is handled by the OAuth router, not the gate",
  );
});

test("/login GET with a normal user session goes to /account", async (t) => {
  const { base, db, config } = await start(t);
  addUser(db, config);
  const { cookie } = await signInUser(base, "alice", USER_PASSWORD);
  const res = await fetch(`${base}/login`, { headers: { cookie }, redirect: "manual" });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/account");
});

test("corrupt scope and account JSON do not break /account", async (t) => {
  const { base, db, config } = await start(t);
  const alice = addUser(db, config);
  db.prepare("UPDATE users SET scopes_json=?, allowed_accounts_json=? WHERE id=?")
    .run('{"not":"an array"}', '{"not":"an array"}', alice.id);

  const { cookie } = await signInUser(base, "alice", USER_PASSWORD);
  const page = await fetch(`${base}/account`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /scope 上限/);
  assert.match(html, /还没有分配网盘账号/);
});

test("password changes are limited to five wrong attempts per session", async (t) => {
  const { base, db, config } = await start(t);
  addUser(db, config);
  const { cookie } = await signInUser(base, "alice", USER_PASSWORD);
  const page = await fetch(`${base}/account`, { headers: { cookie } });
  const csrf = csrfFrom(await page.text());

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const res = await fetch(`${base}/account/password`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        csrf, current: "wrong", new_password: "a-new-password-12",
      }),
    });
    assert.equal(res.status, 422, `wrong attempt ${attempt} is answered`);
  }
  const limited = await fetch(`${base}/account/password`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      csrf, current: USER_PASSWORD, new_password: "a-new-password-12",
    }),
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);

  const relogin = await signInUser(base, "alice", USER_PASSWORD);
  assert.ok(relogin.cookie, "the password was not changed");
});

test("a password with edge spaces can be entered as the current password", async (t) => {
  const { base, db, config } = await start(t);
  addUser(db, config, { password: "space-password-1 " });
  const { cookie } = await signInUser(base, "alice", "space-password-1 ");
  const page = await fetch(`${base}/account`, { headers: { cookie } });
  const csrf = csrfFrom(await page.text());

  const ok = await fetch(`${base}/account/password`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      csrf, current: "space-password-1 ", new_password: "new-password-2 ",
    }),
  });
  assert.equal(ok.status, 302);
  assert.ok(cookieValue(ok, "bp_session"));
});

test("an admin still reaches every admin page and can open /account", async (t) => {
  const { base } = await start(t);
  const cookie = await signInAdmin(base);

  for (const path of ["/", "/tokens", "/settings", "/audit"]) {
    const res = await fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
    assert.equal(res.status, 200, path);
  }
  const account = await fetch(`${base}/account`, { headers: { cookie } });
  assert.equal(account.status, 200);
  assert.match(await account.text(), /管理员/);
});

test("a pre-upgrade admin cookie (no sub) still counts as admin at the gate", async (t) => {
  const { base, config } = await start(t);
  const now = Date.now();
  const body = Buffer.from(JSON.stringify({
    u: "admin", sid: randomBytes(32).toString("base64url"), iat: now, exp: now + 3600_000,
  })).toString("base64url");
  const cookie = `bp_session=${body}.${signHmac(deriveKeys(config.appSecret).sessionKey, body)}`;

  for (const path of ["/", "/tokens"]) {
    const res = await fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
    assert.equal(res.status, 200, path);
  }
  const account = await fetch(`${base}/account`, { headers: { cookie } });
  assert.equal(account.status, 200);
});

test("changing a password checks the current one, bumps revision and reissues the cookie", async (t) => {
  const { base, db, config } = await start(t);
  const alice = addUser(db, config);
  const { cookie } = await signInUser(base, "alice", USER_PASSWORD);
  const other = createSession(db, config, `user:${alice.id}`, {
    revision: alice.revision, userAgent: "Other Session",
  });

  const page = await fetch(`${base}/account`, { headers: { cookie } });
  const csrf = csrfFrom(await page.text());

  const noCsrf = await fetch(`${base}/account/password`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ current: USER_PASSWORD, new_password: "a-new-password-12" }),
  });
  assert.equal(noCsrf.status, 403);

  const wrongCurrent = await fetch(`${base}/account/password`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, current: "wrong", new_password: "a-new-password-12" }),
  });
  assert.equal(wrongCurrent.status, 422);
  assert.match(await wrongCurrent.text(), /当前密码/);

  const short = await fetch(`${base}/account/password`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, current: USER_PASSWORD, new_password: "short" }),
  });
  assert.equal(short.status, 422);

  const ok = await fetch(`${base}/account/password`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, current: USER_PASSWORD, new_password: "a-new-password-12" }),
  });
  assert.equal(ok.status, 302);
  assert.match(ok.headers.get("location"), /^\/account(\?|$)/);
  const fresh = cookieValue(ok, "bp_session");
  assert.ok(fresh && fresh !== cookie, "the current session cookie is reissued");

  const updated = users.get(db, alice.id);
  assert.ok(updated.revision > alice.revision, "a password change bumps revision");

  const oldCookie = await fetch(`${base}/account`, { headers: { cookie }, redirect: "manual" });
  assert.equal(oldCookie.status, 302);
  assert.equal(oldCookie.headers.get("location"), "/login");
  const otherCookie = await fetch(`${base}/account`, {
    headers: { cookie: `bp_session=${other.cookieValue}` }, redirect: "manual",
  });
  assert.equal(otherCookie.status, 302, "other sessions are revoked");

  const after = await fetch(`${base}${ok.headers.get("location")}`, { headers: { cookie: fresh } });
  assert.equal(after.status, 200);
  assert.match(await after.text(), /密码已更新/);

  const login = await signInUser(base, "alice", "a-new-password-12");
  assert.ok(login.cookie);
});

test("a user can revoke their own grant and their other sessions, but not another user's grant", async (t) => {
  const { base, db, config } = await start(t);
  const alice = addUser(db, config);
  const bob = addUser(db, config, { username: "bob", displayName: "Bob" });
  oauth.clients.create(db, {
    clientId: "client-a", clientName: "Alice App", redirectUris: [REDIRECT],
  });
  oauth.clients.create(db, {
    clientId: "client-b", clientName: "Bob App", redirectUris: [REDIRECT],
  });
  const expiresAt = Date.now() + 3600_000;
  oauth.tokens.put(db, {
    tokenHash: hashToken("token-a"), prefix: "oa_alice", kind: "access", clientId: "client-a",
    familyId: "fam-alice", scopes: ["mcp.read"], userId: alice.id, username: "alice",
    userRevision: alice.revision, resource: `${base}/mcp`, expiresAt,
  });
  oauth.tokens.put(db, {
    tokenHash: hashToken("token-b"), prefix: "oa_bob", kind: "access", clientId: "client-b",
    familyId: "fam-bob", scopes: ["mcp.read"], userId: bob.id, username: "bob",
    userRevision: bob.revision, resource: `${base}/mcp`, expiresAt,
  });
  const other = createSession(db, config, `user:${alice.id}`, {
    revision: alice.revision, userAgent: "Other Session",
  });

  const { cookie } = await signInUser(base, "alice", USER_PASSWORD);
  const page = await fetch(`${base}/account`, { headers: { cookie } });
  const csrf = csrfFrom(await page.text());

  const foreign = await fetch(`${base}/account/grants/revoke`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, family: "fam-bob" }),
  });
  assert.equal(foreign.status, 404);
  assert.equal(
    db.prepare("SELECT revoked_at FROM oauth_tokens WHERE family_id='fam-bob'").get().revoked_at,
    null,
    "another user's grant is untouched",
  );

  const own = await fetch(`${base}/account/grants/revoke`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, family: "fam-alice" }),
  });
  assert.equal(own.status, 302);
  assert.ok(
    db.prepare("SELECT revoked_at FROM oauth_tokens WHERE family_id='fam-alice'").get().revoked_at,
    "the own grant is revoked",
  );

  const revokeOthers = await fetch(`${base}/account/sessions/revoke`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf }),
  });
  assert.equal(revokeOthers.status, 302);
  const otherRow = db.prepare("SELECT revoked_at FROM sessions WHERE sid_hash=?")
    .get(hashToken(other.sid));
  assert.ok(otherRow.revoked_at, "other sessions are revoked");
  const current = await fetch(`${base}/account`, { headers: { cookie } });
  assert.equal(current.status, 200, "the current session stays signed in");
});

test("an admin can change the admin password from /account", async (t) => {
  const { base, db } = await start(t);
  const cookie = await signInAdmin(base);
  const page = await fetch(`${base}/account`, { headers: { cookie } });
  const csrf = csrfFrom(await page.text());

  const ok = await fetch(`${base}/account/password`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, current: PASSWORD, new_password: "admin-password-2" }),
  });
  assert.equal(ok.status, 302);
  assert.ok(cookieValue(ok, "bp_session"));
  assert.ok(await fetch(`${base}/account`, {
    headers: { cookie: cookieValue(ok, "bp_session") },
  }).then((res) => res.status === 200));

  const relogin = await passwordStep(base, { password: "admin-password-2" });
  assert.equal(relogin.status, 302);
  const old = await passwordStep(base);
  assert.equal(old.status, 401);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users").get().n, 0);
});

// ---------------------------------------------------------------------------
// next handling
// ---------------------------------------------------------------------------
test("login next only accepts /authorize? and /account paths", () => {
  assert.equal(safeNext("/authorize?client_id=x"), "/authorize?client_id=x");
  assert.equal(safeNext("/account"), "/account");
  assert.equal(safeNext("/account/password"), "/account/password");
  assert.equal(safeNext("//evil.example"), null);
  assert.equal(safeNext("/settings"), null);
  assert.equal(safeNext("https://evil.example/authorize?"), null);
  assert.equal(safeNext("/\\evil.example"), null);
});

test("a disallowed next falls back to the user's own home", async (t) => {
  const { base, db, config } = await start(t);
  addUser(db, config);
  const { location } = await signInUser(base, "alice", USER_PASSWORD);
  assert.equal(location, "/account");

  const res = await passwordStep(base, {
    username: "alice", password: USER_PASSWORD, next: "/settings",
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/account");
});
