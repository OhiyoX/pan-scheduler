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
import * as tokensRepo from "../../src/db/repositories/tokens.mjs";
import * as sessionsRepo from "../../src/db/repositories/sessions.mjs";
import * as preauthRepo from "../../src/db/repositories/preauth.mjs";
import * as providersRepo from "../../src/db/repositories/providers.mjs";
import { hashPassword, hashToken } from "../../src/auth/crypto.mjs";
import { decryptTotpSecret, totpCode } from "../../src/auth/totp.mjs";
import { issueCode, refreshTokens } from "../../src/oauth/provider.mjs";
import { challengeFor } from "../../src/oauth/pkce.mjs";
import { listRecoveryHashes, normalizeRecoveryCode } from "../../src/auth/recovery.mjs";
import { createServer } from "../../src/web/server.mjs";
import { createUserRoutes } from "../../src/web/routes/users.mjs";
import { createOAuthAdminRoutes } from "../../src/web/routes/oauth.mjs";
import { createSecurityRoutes } from "../../src/web/routes/security.mjs";
import { createSessionRoutes } from "../../src/web/routes/sessions.mjs";
import { createAccountRoutes as createMyAccountRoutes } from "../../src/web/routes/account.mjs";
import { createWakeRoutes } from "../../src/web/routes/wake.mjs";
import * as wakers from "../../src/db/repositories/wakers.mjs";
import * as wakeTasks from "../../src/db/repositories/wake-tasks.mjs";
import { createTokenRoutes } from "../../src/web/routes/tokens.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const ADMIN_PASSWORD = "admin-password-1";
const USER_PASSWORD = "alice-password-1";
const RPC_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "admin-oauth-pages-"));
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
  const db = opened.db;
  const config = {
    appSecret: "x".repeat(40),
    port: 0,
    trustProxy: false,
    uploadRoots: [],
  };
  settings.set(db, "admin_password", hashPassword(ADMIN_PASSWORD));
  providersRepo.upsert(db, {
    provider: "baidu",
    displayName: "百度",
    manifest: { capabilities: [] },
    status: "ok",
  });
  const a1 = accountsRepo.create(db, {
    provider: "baidu", name: "主号", credentialEnc: "enc", status: "ok",
  });
  const a2 = accountsRepo.create(db, {
    provider: "baidu", name: "小号", credentialEnc: "enc", status: "ok",
  });
  const routes = [
    ...createMyAccountRoutes(),
    ...createUserRoutes(),
    ...createOAuthAdminRoutes(),
    ...createSecurityRoutes(),
    ...createSessionRoutes(),
    ...createTokenRoutes(),
    ...createWakeRoutes(),
  ];
  const app = createServer({
    config,
    db,
    services: {
      routes,
      registry: {
        can: () => true,
        get: () => ({ call: async () => ({ total: 0, entries: [] }) }),
        list: () => [{ provider: "baidu", status: "ok" }],
      },
      runner: { run: async () => ({ runId: 1 }) },
      decryptCredential: (blob) => blob,
    },
  });
  server = await listenFetchable(app);
  const base = `http://127.0.0.1:${server.address().port}`;

  const login = async (username = "admin", password = ADMIN_PASSWORD) => {
    const res = await fetch(`${base}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password }),
    });
    assert.equal(res.status, 302, `${username} logs in`);
    return res.headers.get("set-cookie").split(";")[0];
  };

  const get = async (cookie, path) => {
    const res = await fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
    return { status: res.status, html: await res.text(), headers: res.headers };
  };

  const post = async (cookie, path, fields = {}) => {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) {
      if (Array.isArray(value)) {
        for (const item of value) body.append(key, String(item));
      } else if (value !== undefined && value !== null) {
        body.set(key, String(value));
      }
    }
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    return { status: res.status, html: await res.text(), headers: res.headers };
  };

  const adminCookie = await login();
  const page = await get(adminCookie, "/users");
  const csrf = hiddenValue(page.html, "csrf");
  assert.ok(csrf, "/users carries a CSRF token");

  const addUser = (name, overrides = {}) => {
    const id = users.create(db, {
      username: name,
      displayName: name,
      passwordHash: hashPassword(USER_PASSWORD),
      scopes: ["mcp.read", "mcp.write"],
      allowedAccounts: [a1],
      ...overrides,
    });
    return users.get(db, id);
  };

  const addClient = (name = "Test Client") => {
    const clientId = `pc_${randomBytes(8).toString("base64url")}`;
    oauth.clients.create(db, {
      clientId,
      clientName: name,
      redirectUris: [`${base}/callback`],
      tokenEndpointAuthMethod: "none",
    });
    return oauth.clients.byClientId(db, clientId);
  };

  const addOAuthToken = (user, client, overrides = {}) => {
    const raw = `oa_${randomBytes(24).toString("base64url")}`;
    oauth.tokens.put(db, {
      tokenHash: hashToken(raw),
      prefix: raw.slice(0, 12),
      kind: "access",
      clientId: client.client_id,
      familyId: `fam-${randomBytes(6).toString("hex")}`,
      scopes: ["mcp.read", "mcp.write"],
      capabilities: null,
      window: null,
      userId: user ? Number(user.id) : 0,
      username: user ? user.username : "admin",
      userRevision: user ? user.revision : 0,
      resource: `${base}/mcp`,
      expiresAt: Date.now() + 3_600_000,
      ...overrides,
    });
    return raw;
  };

  return {
    base, db, config, adminCookie, csrf, a1, a2, login, get, post, addUser, addClient, addOAuthToken,
  };
}

function mintRaw() {
  return `bp_${randomBytes(24).toString("base64url")}`;
}

function hiddenValue(html, name) {
  const tags = [...html.matchAll(/<input\b[^>]*>/g)].map((match) => match[0]);
  const tag = tags.find((entry) => entry.includes(`name="${name}"`));
  return tag?.match(/value="([^"]*)"/)?.[1];
}

async function mcp(base, token, method, params = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { ...RPC_HEADERS, authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function callTool(base, token, name, args = {}) {
  const { status, body } = await mcp(base, token, "tools/call", { name, arguments: args });
  if (status !== 200) return { status, body, payload: null };
  const payload = JSON.parse(body.result.content[0].text);
  return { status, body, payload, isError: Boolean(body.result.isError) };
}

function issueAdminCode(h, client, { userId = 0, username = "admin", revision = 0 } = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const redirectUri = `${h.base}/callback`;
  const code = issueCode(h.db, {
    client,
    redirectUri,
    scopes: ["mcp.read"],
    resource: `${h.base}/mcp`,
    codeChallenge: challengeFor(verifier),
    sessionSidHash: hashToken(`session-${randomBytes(8).toString("hex")}`),
    userId,
    username,
    revision,
  }, { canonicalResource: `${h.base}/mcp` });
  return { code, verifier, redirectUri };
}

async function exchangeAt(h, client, { code, verifier, redirectUri }) {
  const res = await fetch(`${h.base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
    }),
  });
  return { status: res.status, body: await res.json() };
}

test("normal users are redirected from every admin page", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice");
  const cookie = await h.login(alice.username, USER_PASSWORD);
  for (const path of ["/users", "/oauth", "/security", "/sessions"]) {
    const res = await h.get(cookie, path);
    assert.equal(res.status, 302, `${path} is admin-only`);
    assert.equal(res.headers.get("location"), "/account");
  }
});

test("admin sees the four pages and the navigation entries", async (t) => {
  const h = await start(t);
  for (const path of ["/users", "/oauth", "/security", "/sessions"]) {
    const res = await h.get(h.adminCookie, path);
    assert.equal(res.status, 200, `${path} renders`);
    assert.doesNotMatch(res.html, /\sstyle="/, `${path} has no inline style`);
  }
  const home = await h.get(h.adminCookie, "/");
  for (const [href, label] of [["/users", "用户"], ["/oauth", "OAuth"], ["/security", "安全"], ["/sessions", "会话"]]) {
    assert.match(home.html, new RegExp(`href="${href}"[^>]*>.*?<span class="lbl">${label}</span>`));
  }
});

test("creating a user makes it possible to sign in and open /account", async (t) => {
  const h = await start(t);
  const created = await h.post(h.adminCookie, "/users", {
    csrf: h.csrf,
    username: "alice",
    display_name: "Alice A.",
    password: USER_PASSWORD,
    scope: ["mcp.read"],
    accounts_mode: "list",
    account: [h.a1],
    tool_mode: "all",
    window_mode: "none",
  });
  assert.equal(created.status, 302);
  assert.equal(created.headers.get("location"), "/users?done=user.create");

  const row = users.byUsername(h.db, "alice");
  assert.ok(row);
  assert.deepEqual(row.scopes, ["mcp.read"]);
  assert.deepEqual(row.allowedAccounts, [h.a1]);
  assert.equal(row.toolPolicy, null);
  assert.notEqual(row.password_hash, USER_PASSWORD, "only the hash is stored");

  const auditRow = h.db.prepare(
    "SELECT payload_json FROM audit_log WHERE action='user.create' ORDER BY id DESC LIMIT 1",
  ).get();
  const auditPayload = JSON.parse(auditRow.payload_json);
  assert.ok(Array.isArray(auditPayload.accounts), "the audit payload stores the account-id array");
  assert.deepEqual(auditPayload.accounts, [h.a1]);

  const listed = await h.get(h.adminCookie, "/users");
  assert.match(listed.html, /alice/);
  assert.match(listed.html, /Alice A\./);

  const cookie = await h.login("alice", USER_PASSWORD);
  const account = await h.get(cookie, "/account");
  assert.equal(account.status, 200);
  assert.match(account.html, /Alice A\./);
});

test("user creation and password rules are enforced", async (t) => {
  const h = await start(t);
  const base = {
    csrf: h.csrf,
    display_name: "X",
    password: USER_PASSWORD,
    scope: ["mcp.read"],
    accounts_mode: "list",
    tool_mode: "all",
    window_mode: "none",
  };
  for (const [username, password, expected] of [
    ["admin", USER_PASSWORD, /保留/],
    ["Alice", USER_PASSWORD, /小写/],
    ["al", USER_PASSWORD, /3–32|3-32/],
    ["good.name", "short", /12/],
  ]) {
    const res = await h.post(h.adminCookie, "/users", { ...base, username, password });
    assert.equal(res.status, 422, `${username}/${password.length} is refused`);
    assert.match(res.html, expected);
    assert.equal(users.byUsername(h.db, username), null);
  }

  const ok = await h.post(h.adminCookie, "/users", { ...base, username: "good.name" });
  assert.equal(ok.status, 302);
  const duplicate = await h.post(h.adminCookie, "/users", { ...base, username: "GOOD.NAME" });
  assert.equal(duplicate.status, 422, "usernames are unique ignoring case");

  const tooLong = await h.post(h.adminCookie, `/users/${users.byUsername(h.db, "good.name").id}`, {
    csrf: h.csrf,
    display_name: "x".repeat(81),
    scope: ["mcp.read"],
    accounts_mode: "list",
    account: [h.a1],
    tool_mode: "all",
    window_mode: "none",
  });
  assert.equal(tooLong.status, 422, "display name is capped on update too");
});

test("a user policy, window and account change applies to the next MCP call", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice");
  const client = h.addClient();
  const raw = h.addOAuthToken(alice, client);

  const before = await callTool(h.base, raw, "list_accounts");
  assert.equal(before.isError, false);
  assert.deepEqual(before.payload.map((row) => row.id), [h.a1]);

  const updated = await h.post(h.adminCookie, `/users/${alice.id}`, {
    csrf: h.csrf,
    display_name: "Alice",
    scope: ["mcp.read", "mcp.write"],
    accounts_mode: "list",
    account: [h.a2],
    tool_mode: "list",
    tool: ["list_accounts"],
    window_mode: "none",
  });
  assert.equal(updated.status, 302);

  const afterAccounts = await callTool(h.base, raw, "list_accounts");
  assert.equal(afterAccounts.isError, false);
  assert.deepEqual(afterAccounts.payload.map((row) => row.id), [h.a2]);

  const denied = await callTool(h.base, raw, "list_files", { provider: "baidu", accountId: h.a2, path: "/" });
  assert.equal(denied.isError, true);
  assert.equal(denied.payload.error, "GRANT_DENIED");

  const windowed = await h.post(h.adminCookie, `/users/${alice.id}`, {
    csrf: h.csrf,
    display_name: "Alice",
    scope: ["mcp.read", "mcp.write"],
    accounts_mode: "list",
    account: [h.a2],
    tool_mode: "all",
    window_mode: "set",
    window_from: "2099-01-01T00:00:00+08:00",
  });
  assert.equal(windowed.status, 302);
  const outOfWindow = await callTool(h.base, raw, "get_health");
  assert.equal(outOfWindow.isError, true);
  assert.equal(outOfWindow.payload.error, "GRANT_DENIED");

  const cleared = await h.post(h.adminCookie, `/users/${alice.id}`, {
    csrf: h.csrf,
    display_name: "Alice",
    scope: ["mcp.read", "mcp.write"],
    accounts_mode: "list",
    account: [h.a2],
    tool_mode: "all",
    window_mode: "none",
  });
  assert.equal(cleared.status, 302);
  const inside = await callTool(h.base, raw, "get_health");
  assert.equal(inside.isError, false, "clearing the window takes effect on the next call");
});

test("reset, disable, enable and delete revoke a user's sessions and tokens", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice");
  const client = h.addClient();
  const first = h.addOAuthToken(alice, client);
  const cookie = await h.login("alice", USER_PASSWORD);
  assert.equal((await h.get(cookie, "/account")).status, 200);

  const reset = await h.post(h.adminCookie, `/users/${alice.id}/password`, {
    csrf: h.csrf,
    password: "alice-password-2",
  });
  assert.equal(reset.status, 302);
  assert.equal(await h.login("alice", USER_PASSWORD).then(() => false).catch(() => true), true,
    "the old password no longer logs in");
  const newCookie = await h.login("alice", "alice-password-2");
  assert.equal((await h.get(newCookie, "/account")).status, 200);
  assert.equal((await mcp(h.base, first, "tools/list")).status, 401, "old OAuth tokens die on reset");

  const disabled = await h.post(h.adminCookie, `/users/${alice.id}/toggle`, { csrf: h.csrf });
  assert.equal(disabled.status, 302);
  assert.equal(users.get(h.db, alice.id).enabled, 0);
  const afterDisable = await h.get(newCookie, "/account");
  assert.equal(afterDisable.status, 302, "a disabled user's cookie is refused");

  const enabled = await h.post(h.adminCookie, `/users/${alice.id}/toggle`, { csrf: h.csrf });
  assert.equal(enabled.status, 302);
  assert.equal(users.get(h.db, alice.id).enabled, 1);

  const second = h.addOAuthToken(users.get(h.db, alice.id), client);
  const deleted = await h.post(h.adminCookie, `/users/${alice.id}/delete`, {
    csrf: h.csrf, confirm_name: "alice",
  });
  assert.equal(deleted.status, 302);
  assert.equal(users.get(h.db, alice.id), null);
  assert.equal((await mcp(h.base, second, "tools/list")).status, 401);
});

test("manual OAuth clients show the secret once, keep policy and can be revoked", async (t) => {
  const h = await start(t);
  const created = await h.post(h.adminCookie, "/oauth", {
    csrf: h.csrf,
    client_name: "ChatGPT",
    redirect_uris: "https://chatgpt.com/connector/oauth/abc",
    auth_method: "client_secret_post",
    tool_mode: "list",
    tool: ["list_accounts", "get_account"],
    window_mode: "none",
  });
  assert.equal(created.status, 200);
  const secret = created.html.match(/cs_[A-Za-z0-9_-]{20,}/)?.[0];
  const clientId = created.html.match(/pc_[A-Za-z0-9_-]{10,}/)?.[0];
  assert.ok(secret, "the new secret is shown in this response");
  assert.ok(clientId);
  const row = oauth.clients.byClientId(h.db, clientId);
  assert.ok(row);
  assert.equal(row.client_secret_hash, hashToken(secret));
  assert.deepEqual(row.toolPolicy, ["list_accounts", "get_account"]);

  const again = await h.get(h.adminCookie, "/oauth");
  assert.ok(!again.html.includes(secret), "the secret is never shown again");
  assert.match(again.html, /ChatGPT/);

  const user = h.addUser("alice");
  const raw = h.addOAuthToken(user, row);
  assert.equal((await callTool(h.base, raw, "list_accounts")).isError, false);

  const grants = await h.post(h.adminCookie, `/oauth/${row.id}/grants`, {
    csrf: h.csrf,
    tool_mode: "json",
    tool_grants_json: '[{"tool":"list_accounts","args":{"limit":1}}]',
    window_mode: "none",
  });
  assert.equal(grants.status, 302);
  assert.deepEqual(oauth.clients.get(h.db, row.id).toolPolicy,
    [{ tool: "list_accounts", args: { limit: 1 } }]);

  const revoked = await h.post(h.adminCookie, `/oauth/${row.id}/revoke-tokens`, { csrf: h.csrf });
  assert.equal(revoked.status, 302);
  assert.equal((await mcp(h.base, raw, "tools/list")).status, 401);

  const second = h.addOAuthToken(user, row);
  const deleted = await h.post(h.adminCookie, `/oauth/${row.id}/delete`, {
    csrf: h.csrf, confirm_name: "ChatGPT",
  });
  assert.equal(deleted.status, 302);
  assert.ok(oauth.clients.get(h.db, row.id).revoked_at > 0);
  assert.equal((await mcp(h.base, second, "tools/list")).status, 401);
});

test("a token's tool policy can be narrowed from the OAuth page", async (t) => {
  const h = await start(t);
  const user = h.addUser("alice");
  const client = h.addClient();
  const raw = h.addOAuthToken(user, client, { capabilities: ["list_accounts", "list_files"] });
  const row = h.db.prepare("SELECT id FROM oauth_tokens WHERE token_hash=?").get(hashToken(raw));
  assert.ok(row);

  const narrowed = await h.post(h.adminCookie, `/oauth/tokens/${row.id}/grants`, {
    csrf: h.csrf,
    tool_mode: "list",
    tool: ["list_accounts"],
    window_mode: "none",
  });
  assert.equal(narrowed.status, 302);
  assert.deepEqual(oauth.tokens.findAccess(h.db, hashToken(raw)).capabilities, ["list_accounts"]);
  const denied = await callTool(h.base, raw, "list_files", { provider: "baidu", accountId: h.a1, path: "/" });
  assert.equal(denied.isError, true);
  assert.equal(denied.payload.error, "GRANT_DENIED");

  const none = await h.post(h.adminCookie, `/oauth/tokens/${row.id}/grants`, {
    csrf: h.csrf, tool_mode: "list", window_mode: "none",
  });
  assert.equal(none.status, 302, "an explicit no-tools whitelist is a valid narrowing");
  assert.deepEqual(oauth.tokens.findAccess(h.db, hashToken(raw)).capabilities, ["__none__"]);

  const widened = await h.post(h.adminCookie, `/oauth/tokens/${row.id}/grants`, {
    csrf: h.csrf, tool_mode: "all", window_mode: "none",
  });
  assert.equal(widened.status, 422, "a token grant may only be narrowed");
  assert.deepEqual(oauth.tokens.findAccess(h.db, hashToken(raw)).capabilities, ["__none__"]);
});

test("TOTP can be enabled, recovery codes regenerate, and TOTP disabled", async (t) => {
  const h = await start(t);
  const initial = await h.get(h.adminCookie, "/security");
  assert.match(initial.html, /未启用/);

  const begun = await h.post(h.adminCookie, "/security/totp/begin", { csrf: h.csrf });
  assert.equal(begun.status, 200);
  const secret = hiddenValue(begun.html, "secret");
  assert.ok(secret);
  assert.match(begun.html, /otpauth:\/\/totp\//);

  const missingPassword = await h.post(h.adminCookie, "/security/totp/enable", {
    csrf: h.csrf, secret, code: totpCode(secret),
  });
  assert.equal(missingPassword.status, 422, "enabling TOTP requires the current password");

  const enabled = await h.post(h.adminCookie, "/security/totp/enable", {
    csrf: h.csrf, secret, code: totpCode(secret), password: ADMIN_PASSWORD,
  });
  assert.equal(enabled.status, 200);
  const codes = [...enabled.html.matchAll(/data-recovery-code>([A-Z0-9-]{10,})</g)]
    .map((match) => match[1]);
  assert.equal(codes.length, 10);
  assert.equal(settings.get(h.db, "admin_totp_enabled"), "1");
  assert.equal(decryptTotpSecret(h.config, settings.get(h.db, "admin_totp_secret")), secret);
  assert.equal(listRecoveryHashes(h.db).length, 10);
  assert.ok(!settings.get(h.db, "admin_recovery_codes").includes(normalizeRecoveryCode(codes[0])),
    "recovery codes are stored as hashes only");

  const page = await h.get(h.adminCookie, "/security");
  assert.match(page.html, /已启用/);
  assert.match(page.html, /10/);

  const regenCode = totpCode(secret);
  const regenerated = await h.post(h.adminCookie, "/security/recovery", {
    csrf: h.csrf, password: ADMIN_PASSWORD, code: regenCode,
  });
  assert.equal(regenerated.status, 200);
  assert.equal(listRecoveryHashes(h.db).length, 10);

  const replayed = await h.post(h.adminCookie, "/security/recovery", {
    csrf: h.csrf, password: ADMIN_PASSWORD, code: regenCode,
  });
  assert.equal(replayed.status, 422, "the same TOTP step cannot be used twice");
  assert.match(replayed.html, /已被使用/);

  const disableReplay = await h.post(h.adminCookie, "/security/totp/disable", {
    csrf: h.csrf, password: ADMIN_PASSWORD, code: regenCode,
  });
  assert.equal(disableReplay.status, 422, "disable also rejects a replayed step");

  const disabled = await h.post(h.adminCookie, "/security/totp/disable", {
    csrf: h.csrf, password: ADMIN_PASSWORD, code: totpCode(secret, Date.now() + 31_000),
  });
  assert.equal(disabled.status, 200);
  assert.equal(settings.get(h.db, "admin_totp_enabled"), "0");
  assert.equal(settings.get(h.db, "admin_totp_secret"), null);
  assert.equal(listRecoveryHashes(h.db).length, 0);
});

test("the admin password change revokes admin OAuth families and clears the TOTP step", async (t) => {
  const h = await start(t);
  const client = h.addClient();
  const raw = h.addOAuthToken(null, client);
  settings.set(h.db, "admin_totp_last_step", "12345");
  sessionsRepo.create(h.db, {
    sidHash: hashToken("other-admin-password"),
    subject: "admin",
    revision: 0,
    userAgent: "Other admin device",
    expiresAt: Date.now() + 3_600_000,
  });

  const wrong = await h.post(h.adminCookie, "/security/password", {
    csrf: h.csrf, current: "wrong", new_password: "another-password",
  });
  assert.equal(wrong.status, 422);
  const short = await h.post(h.adminCookie, "/security/password", {
    csrf: h.csrf, current: ADMIN_PASSWORD, new_password: "short",
  });
  assert.equal(short.status, 422);

  const changed = await h.post(h.adminCookie, "/security/password", {
    csrf: h.csrf, current: ADMIN_PASSWORD, new_password: "admin-password-2",
  });
  assert.equal(changed.status, 302);
  await h.login("admin", "admin-password-2");
  assert.equal(settings.get(h.db, "admin_totp_last_step"), null);
  assert.equal((await mcp(h.base, raw, "tools/list")).status, 401);
  assert.ok(sessionsRepo.find(h.db, hashToken("other-admin-password")).revoked_at > 0,
    "the other admin session is revoked");
  assert.equal((await h.get(h.adminCookie, "/security")).status, 200,
    "the request's own session survives");
});

test("the sessions page lists all subjects and revokes one, a subject or all others", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice");
  const now = Date.now();
  sessionsRepo.create(h.db, {
    sidHash: hashToken("user-session"), subject: `user:${alice.id}`,
    revision: alice.revision, userAgent: "Alice phone", expiresAt: now + 3_600_000,
  });
  sessionsRepo.create(h.db, {
    sidHash: hashToken("other-admin"), subject: "admin", revision: 0,
    userAgent: "Other laptop", expiresAt: now + 3_600_000,
  });
  const current = h.db.prepare("SELECT sid_hash FROM sessions WHERE subject='admin' AND sid_hash<>? ORDER BY created_at LIMIT 1")
    .get(hashToken("other-admin"));

  const page = await h.get(h.adminCookie, "/sessions");
  assert.equal(page.status, 200);
  assert.match(page.html, /Alice phone/);
  assert.match(page.html, /Other laptop/);
  assert.match(page.html, new RegExp(`/sessions/${hashToken("user-session")}/revoke`));

  const one = await h.post(h.adminCookie, `/sessions/${hashToken("user-session")}/revoke`, { csrf: h.csrf });
  assert.equal(one.status, 302);
  assert.ok(sessionsRepo.find(h.db, hashToken("user-session")).revoked_at > 0);

  sessionsRepo.create(h.db, {
    sidHash: hashToken("user-session-2"), subject: `user:${alice.id}`,
    revision: alice.revision, userAgent: "Alice second", expiresAt: now + 3_600_000,
  });
  const subject = await h.post(h.adminCookie, "/sessions/revoke-subject", {
    csrf: h.csrf, subject: `user:${alice.id}`,
  });
  assert.equal(subject.status, 302);
  const live = h.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE subject=? AND revoked_at IS NULL")
    .get(`user:${alice.id}`);
  assert.equal(live.n, 0);

  const others = await h.post(h.adminCookie, "/sessions/revoke-others", { csrf: h.csrf });
  assert.equal(others.status, 302);
  assert.ok(sessionsRepo.find(h.db, hashToken("other-admin")).revoked_at, "other sessions are revoked");
  const currentRow = h.db.prepare("SELECT * FROM sessions WHERE subject='admin' AND sid_hash<>?").get(hashToken("other-admin"));
  assert.ok(!currentRow.revoked_at, "the request's own session is kept");
  assert.equal((await h.get(h.adminCookie, "/sessions")).status, 200);
});

test("static tokens gained accounts, tool policy and a window, and keep NULL defaults", async (t) => {
  const h = await start(t);
  const created = await h.post(h.adminCookie, "/tokens", {
    csrf: h.csrf,
    label: "agent",
    role: "agent",
    accounts_mode: "list",
    account: [h.a1],
    tool_mode: "list",
    tool: ["list_accounts"],
    window_mode: "set",
    window_tz: "Asia/Shanghai",
    window_day: ["1", "2", "3", "4", "5"],
    window_start: "09:00",
    window_end: "22:00",
  });
  assert.equal(created.status, 200);
  const raw = created.html.match(/bp_[A-Za-z0-9_-]{20,}/)?.[0];
  assert.ok(raw);
  const row = tokensRepo.list(h.db)[0];
  assert.deepEqual(JSON.parse(row.allowed_accounts_json), [h.a1]);
  assert.deepEqual(JSON.parse(row.capabilities_json), ["list_accounts"]);
  assert.deepEqual(JSON.parse(row.window_json), {
    tz: "Asia/Shanghai", days: [1, 2, 3, 4, 5], start: "09:00", end: "22:00",
  });

  const listed = await h.get(h.adminCookie, "/tokens");
  assert.match(listed.html, /主号/, "the account scope is visible");
  assert.match(listed.html, /list_accounts|1 个工具/, "the policy summary is visible");
  assert.match(listed.html, /09:00–22:00/, "the static-token list shows the window summary");

  const cleared = await h.post(h.adminCookie, `/tokens/${row.id}/grants`, {
    csrf: h.csrf, accounts_mode: "all", tool_mode: "all", window_mode: "none",
  });
  assert.equal(cleared.status, 302);
  const after = tokensRepo.list(h.db)[0];
  assert.equal(after.allowed_accounts_json, null);
  assert.equal(after.capabilities_json, null);
  assert.equal(after.window_json, null);

  const legacy = await h.post(h.adminCookie, "/tokens", { csrf: h.csrf, label: "legacy", role: "agent" });
  assert.equal(legacy.status, 200);
  const legacyRow = tokensRepo.list(h.db).find((item) => item.label === "legacy");
  assert.equal(legacyRow.allowed_accounts_json, null, "existing NULL = every account");
  assert.equal(legacyRow.capabilities_json, null, "existing NULL = every tool");
  assert.equal(legacyRow.window_json, null, "existing NULL = no window");
});

test("corrupt JSON columns do not break the admin pages", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice");
  h.db.prepare(`UPDATE users SET scopes_json='{', tool_policy_json='nope',
    window_json='[', allowed_accounts_json='{' WHERE id=?`).run(alice.id);
  const client = h.addClient();
  h.db.prepare("UPDATE oauth_clients SET redirect_uris_json='{', tool_policy_json='x', window_json='[' WHERE id=?")
    .run(client.id);
  const tokenId = tokensRepo.create(h.db, { label: "bad", prefix: "bp_x", hash: "h", role: "agent" });
  h.db.prepare("UPDATE tokens SET capabilities_json='{', window_json='[', allowed_accounts_json='x' WHERE id=?")
    .run(tokenId);

  for (const path of ["/users", "/oauth", "/tokens", "/sessions", "/security"]) {
    const res = await h.get(h.adminCookie, path);
    assert.equal(res.status, 200, `${path} survives corrupt JSON`);
  }
});

test("corrupt policy JSON fails closed on the next MCP call", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice");
  const client = h.addClient();
  const raw = h.addOAuthToken(alice, client);
  assert.equal((await callTool(h.base, raw, "list_accounts")).isError, false);

  h.db.prepare("UPDATE users SET tool_policy_json='{bad' WHERE id=?").run(alice.id);
  const denied = await callTool(h.base, raw, "list_accounts");
  assert.equal(denied.isError, true);
  assert.equal(denied.payload.error, "GRANT_DENIED");

  h.db.prepare("UPDATE users SET tool_policy_json=NULL, window_json='[bad' WHERE id=?").run(alice.id);
  const outOfWindow = await callTool(h.base, raw, "get_health");
  assert.equal(outOfWindow.isError, true);
  assert.equal(outOfWindow.payload.error, "GRANT_DENIED");

  const staticRaw = mintRaw();
  tokensRepo.create(h.db, { label: "broken-static", prefix: staticRaw.slice(0, 12), hash: hashToken(staticRaw), role: "agent" });
  h.db.prepare("UPDATE tokens SET capabilities_json='{bad' WHERE label='broken-static'").run();
  const staticDenied = await callTool(h.base, staticRaw, "list_accounts");
  assert.equal(staticDenied.isError, true);
  assert.equal(staticDenied.payload.error, "GRANT_DENIED");
});


test("corrupt policy/window columns stay locked and routine saves do not widen them", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice", { allowedAccounts: [h.a1] });
  h.db.prepare("UPDATE users SET tool_policy_json='{bad', window_json='[bad' WHERE id=?").run(alice.id);

  const page = await h.get(h.adminCookie, "/users");
  assert.match(page.html, /保持损坏值/);
  assert.match(page.html, /name="tool_mode" value="keep" checked/);
  assert.match(page.html, /name="window_mode" value="keep" checked/);

  const saved = await h.post(h.adminCookie, `/users/${alice.id}`, {
    csrf: h.csrf,
    display_name: "Alice B",
    scope: ["mcp.read", "mcp.write"],
    accounts_mode: "list",
    account: [h.a1],
    tool_mode: "keep",
    window_mode: "keep",
  });
  assert.equal(saved.status, 302);
  const raw = h.db.prepare("SELECT * FROM users WHERE id=?").get(alice.id);
  assert.equal(raw.tool_policy_json, "{bad", "a routine save leaves the corrupt policy untouched");
  assert.equal(raw.window_json, "[bad", "a routine save leaves the corrupt window untouched");
  assert.equal(raw.display_name, "Alice B");

  const replaced = await h.post(h.adminCookie, `/users/${alice.id}`, {
    csrf: h.csrf,
    display_name: "Alice B",
    scope: ["mcp.read", "mcp.write"],
    accounts_mode: "list",
    account: [h.a1],
    tool_mode: "all",
    window_mode: "none",
  });
  assert.equal(replaced.status, 302);
  const fixed = h.db.prepare("SELECT * FROM users WHERE id=?").get(alice.id);
  assert.equal(fixed.tool_policy_json, null, "an explicit replacement may write NULL");
  assert.equal(fixed.window_json, null);
});

test("partial grants POSTs preserve every column that was not submitted", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice", {
    allowedAccounts: [h.a1],
    toolPolicy: ["list_accounts"],
    window: { tz: "UTC", start: "09:00", end: "10:00" },
  });
  const userSave = await h.post(h.adminCookie, `/users/${alice.id}`, {
    csrf: h.csrf, display_name: "Alice C",
  });
  assert.equal(userSave.status, 302);
  const userRow = users.get(h.db, alice.id);
  assert.equal(userRow.display_name, "Alice C");
  assert.deepEqual(userRow.allowedAccounts, [h.a1]);
  assert.deepEqual(userRow.toolPolicy, ["list_accounts"]);
  assert.deepEqual(userRow.window, { tz: "UTC", start: "09:00", end: "10:00" });
  assert.deepEqual(userRow.scopes, ["mcp.read", "mcp.write"]);

  const client = h.addClient("Partial Client");
  oauth.clients.setGrants(h.db, client.id, {
    toolPolicy: ["list_accounts"],
    window: { tz: "UTC" },
  });
  const clientSave = await h.post(h.adminCookie, `/oauth/${client.id}/grants`, { csrf: h.csrf });
  assert.equal(clientSave.status, 302);
  const clientRow = oauth.clients.get(h.db, client.id);
  assert.deepEqual(clientRow.toolPolicy, ["list_accounts"]);
  assert.deepEqual(clientRow.window, { tz: "UTC" });

  const raw = h.addOAuthToken(alice, client);
  const tokenRow = h.db.prepare("SELECT id FROM oauth_tokens WHERE token_hash=?").get(hashToken(raw));
  oauth.tokens.setGrants(h.db, tokenRow.id, {
    capabilities: ["list_accounts"],
    window: { tz: "UTC" },
  });
  const tokenSave = await h.post(h.adminCookie, `/oauth/tokens/${tokenRow.id}/grants`, { csrf: h.csrf });
  assert.equal(tokenSave.status, 302);
  const savedToken = oauth.tokens.getById(h.db, tokenRow.id);
  assert.deepEqual(savedToken.capabilities, ["list_accounts"]);
  assert.deepEqual(savedToken.window, { tz: "UTC" });

  const staticRow = tokensRepo.create(h.db, {
    label: "partial-static", prefix: "bp_partial", hash: "partial-hash", role: "agent", allowedAccounts: [h.a1],
  });
  tokensRepo.setGrants(h.db, staticRow, {
    capabilities: ["list_accounts"], window: { tz: "UTC" }, allowedAccounts: [h.a1],
  });
  const staticSave = await h.post(h.adminCookie, `/tokens/${staticRow}/grants`, { csrf: h.csrf });
  assert.equal(staticSave.status, 302);
  const savedStatic = tokensRepo.list(h.db).find((row) => row.id === staticRow);
  assert.deepEqual(JSON.parse(savedStatic.capabilities_json), ["list_accounts"]);
  assert.deepEqual(JSON.parse(savedStatic.window_json), { tz: "UTC" });
  assert.deepEqual(JSON.parse(savedStatic.allowed_accounts_json), [h.a1]);
});

test("the rendered window form uses its structured fields instead of the JSON textarea", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice", {
    allowedAccounts: [h.a1],
    window: { tz: "Asia/Shanghai", days: [1, 2, 3, 4, 5], start: "09:00", end: "22:00" },
  });
  const page = await h.get(h.adminCookie, "/users");
  assert.match(page.html, new RegExp(`id="user-${alice.id}-win-json"[^>]*></textarea>`),
    "a representable window leaves the JSON textarea empty");

  const saved = await h.post(h.adminCookie, `/users/${alice.id}`, {
    csrf: h.csrf,
    display_name: "Alice",
    scope: ["mcp.read", "mcp.write"],
    accounts_mode: "list",
    account: [h.a1],
    tool_mode: "all",
    window_mode: "set",
    window_tz: "Asia/Shanghai",
    window_day: ["1", "2", "3", "4", "5"],
    window_start: "10:00",
    window_end: "22:00",
    window_grants_json: "",
  });
  assert.equal(saved.status, 302);
  assert.deepEqual(users.get(h.db, alice.id).window, {
    tz: "Asia/Shanghai", days: [1, 2, 3, 4, 5], start: "10:00", end: "22:00",
  });
});

test("a corrupt token-level policy or window is shown locked and fails closed", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice");
  const client = h.addClient();
  const raw = h.addOAuthToken(alice, client);
  const row = h.db.prepare("SELECT id FROM oauth_tokens WHERE token_hash=?").get(hashToken(raw));

  h.db.prepare("UPDATE oauth_tokens SET capabilities_json='{}' WHERE id=?").run(row.id);
  const page = await h.get(h.adminCookie, "/oauth");
  assert.match(page.html, /JSON 损坏（按全部禁止处理）/);
  assert.match(page.html, /name="tool_mode" value="keep" checked/);

  const denied = await callTool(h.base, raw, "list_accounts");
  assert.equal(denied.status, 401, "a wrongly shaped token policy fails verification");
  assert.ok(oauth.tokens.getById(h.db, row.id).revoked_at > 0);

  const windowRaw = h.addOAuthToken(alice, client);
  const windowRow = h.db.prepare("SELECT id FROM oauth_tokens WHERE token_hash=?").get(hashToken(windowRaw));
  h.db.prepare("UPDATE oauth_tokens SET window_json='[]' WHERE id=?").run(windowRow.id);
  const windowPage = await h.get(h.adminCookie, "/oauth");
  assert.match(windowPage.html, /JSON 损坏（按全部拒绝处理）/);
  assert.equal((await callTool(h.base, windowRaw, "list_accounts")).status, 401);
  assert.ok(oauth.tokens.getById(h.db, windowRow.id).revoked_at > 0);
});

test("admin password change requires a TOTP step-up and revokes only other admin sessions", async (t) => {
  const h = await start(t);
  sessionsRepo.create(h.db, {
    sidHash: hashToken("other-admin-stepup"), subject: "admin", revision: 0,
    userAgent: "Other admin", expiresAt: Date.now() + 3_600_000,
  });
  const begun = await h.post(h.adminCookie, "/security/totp/begin", { csrf: h.csrf });
  const secret = hiddenValue(begun.html, "secret");
  const enabled = await h.post(h.adminCookie, "/security/totp/enable", {
    csrf: h.csrf, secret, code: totpCode(secret), password: ADMIN_PASSWORD,
  });
  assert.equal(enabled.status, 200);

  const before = settings.get(h.db, "admin_password");
  const missing = await h.post(h.adminCookie, "/security/password", {
    csrf: h.csrf, current: ADMIN_PASSWORD, new_password: "admin-password-2",
  });
  assert.equal(missing.status, 422, "a TOTP code is required while TOTP is enabled");
  assert.equal(settings.get(h.db, "admin_password"), before);

  const changed = await h.post(h.adminCookie, "/security/password", {
    csrf: h.csrf, current: ADMIN_PASSWORD, new_password: "admin-password-2",
    code: totpCode(secret),
  });
  assert.equal(changed.status, 302);
  assert.notEqual(settings.get(h.db, "admin_password"), before);
  assert.ok(sessionsRepo.find(h.db, hashToken("other-admin-stepup")).revoked_at > 0);
  assert.equal((await h.get(h.adminCookie, "/security")).status, 200);
  assert.notEqual(settings.get(h.db, "admin_totp_last_step"), null,
    "the step-up code remains consumed, so it cannot be replayed at login");
});

test("the /account admin password change requires TOTP and clears pending credential state", async (t) => {
  const h = await start(t);
  const begun = await h.post(h.adminCookie, "/security/totp/begin", { csrf: h.csrf });
  const secret = hiddenValue(begun.html, "secret");
  assert.equal((await h.post(h.adminCookie, "/security/totp/enable", {
    csrf: h.csrf, secret, code: totpCode(secret), password: ADMIN_PASSWORD,
  })).status, 200);

  const client = h.addClient("Account client");
  const raw = h.addOAuthToken(null, client);
  const grant = issueAdminCode(h, client);
  preauthRepo.put(h.db, {
    nonceHash: "admin-preauth-account", subject: "admin", expiresAt: Date.now() + 300_000,
  });
  preauthRepo.put(h.db, {
    nonceHash: "user-preauth-account", subject: "user:1", expiresAt: Date.now() + 300_000,
  });
  const pendingCodes = () => Number(h.db.prepare(
    "SELECT COUNT(*) AS n FROM oauth_codes WHERE consumed_at IS NULL AND user_id=0",
  ).get().n);
  assert.equal(pendingCodes(), 1);

  // Without a code the password must not change and the issued code must live.
  const missing = await h.post(h.adminCookie, "/account/password", {
    csrf: h.csrf, current: ADMIN_PASSWORD, new_password: "admin-password-2",
  });
  assert.equal(missing.status, 422);
  assert.match(missing.html, /验证码/);
  assert.equal((await mcp(h.base, raw, "tools/list")).status, 200, "the admin token still works");
  assert.equal(pendingCodes(), 1, "a refused change does not delete the code");

  const wrong = await h.post(h.adminCookie, "/account/password", {
    csrf: h.csrf, current: ADMIN_PASSWORD, new_password: "admin-password-2", code: "123",
  });
  assert.equal(wrong.status, 422);

  const changed = await h.post(h.adminCookie, "/account/password", {
    csrf: h.csrf, current: ADMIN_PASSWORD, new_password: "admin-password-2",
    code: totpCode(secret),
  });
  assert.equal(changed.status, 302, changed.html);
  assert.equal((await mcp(h.base, raw, "tools/list")).status, 401, "admin OAuth families are revoked");
  assert.equal(pendingCodes(), 0, "the unexchanged admin code is deleted");
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM admin_preauth WHERE subject='admin'").get().n, 0,
    "the admin preauth challenge is deleted");
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM admin_preauth WHERE subject='user:1'").get().n, 1,
    "another subject's preauth is untouched");

  const exchanged = await exchangeAt(h, client, grant);
  assert.equal(exchanged.status, 400);
  assert.equal(exchanged.body.error, "invalid_grant");
});

test("/security password change deletes pending admin codes and preauth challenges", async (t) => {
  const h = await start(t);
  const client = h.addClient("Pending client");
  const grant = issueAdminCode(h, client);
  preauthRepo.put(h.db, {
    nonceHash: "admin-preauth-security", subject: "admin", expiresAt: Date.now() + 300_000,
  });
  preauthRepo.put(h.db, {
    nonceHash: "user-preauth-security", subject: "user:1", expiresAt: Date.now() + 300_000,
  });

  const changed = await h.post(h.adminCookie, "/security/password", {
    csrf: h.csrf, current: ADMIN_PASSWORD, new_password: "admin-password-2",
  });
  assert.equal(changed.status, 302);
  assert.equal(h.db.prepare(
    "SELECT COUNT(*) AS n FROM oauth_codes WHERE consumed_at IS NULL AND user_id=0",
  ).get().n, 0);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM admin_preauth WHERE subject='admin'").get().n, 0);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM admin_preauth WHERE subject='user:1'").get().n, 1);

  const exchanged = await exchangeAt(h, client, grant);
  assert.equal(exchanged.status, 400);
  assert.equal(exchanged.body.error, "invalid_grant");
});

test("revoking a client's tokens deletes its unconsumed authorization codes", async (t) => {
  const h = await start(t);
  const client = h.addClient("Revoke pending");
  const grant = issueAdminCode(h, client);
  assert.equal(h.db.prepare(
    "SELECT COUNT(*) AS n FROM oauth_codes WHERE consumed_at IS NULL AND client_id=?",
  ).get(client.client_id).n, 1);

  const revoked = await h.post(h.adminCookie, `/oauth/${client.id}/revoke-tokens`, { csrf: h.csrf });
  assert.equal(revoked.status, 302);
  assert.equal(h.db.prepare(
    "SELECT COUNT(*) AS n FROM oauth_codes WHERE consumed_at IS NULL AND client_id=?",
  ).get(client.client_id).n, 0);

  const exchanged = await exchangeAt(h, client, grant);
  assert.equal(exchanged.status, 400);
  assert.equal(exchanged.body.error, "invalid_grant");
});

test("TOTP recovery regeneration uses the login limiter", async (t) => {
  const h = await start(t);
  const begun = await h.post(h.adminCookie, "/security/totp/begin", { csrf: h.csrf });
  const secret = hiddenValue(begun.html, "secret");
  assert.equal((await h.post(h.adminCookie, "/security/totp/enable", {
    csrf: h.csrf, secret, code: totpCode(secret), password: ADMIN_PASSWORD,
  })).status, 200);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const res = await h.post(h.adminCookie, "/security/recovery", {
      csrf: h.csrf, password: ADMIN_PASSWORD, code: "123",
    });
    assert.equal(res.status, 422);
  }
  const limited = await h.post(h.adminCookie, "/security/recovery", {
    csrf: h.csrf, password: ADMIN_PASSWORD, code: "123",
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("revoke-all also retires the current session, and an invalid subject is explained", async (t) => {
  const h = await start(t);
  sessionsRepo.create(h.db, {
    sidHash: hashToken("other-admin-all"), subject: "admin", revision: 0,
    userAgent: "Other", expiresAt: Date.now() + 3_600_000,
  });
  const invalid = await h.post(h.adminCookie, "/sessions/revoke-subject", {
    csrf: h.csrf, subject: "not-a-subject",
  });
  assert.equal(invalid.status, 422);
  assert.match(invalid.html, /主体格式无效/);

  const all = await h.post(h.adminCookie, "/sessions/revoke-all", { csrf: h.csrf });
  assert.equal(all.status, 302);
  assert.ok(sessionsRepo.find(h.db, hashToken("other-admin-all")).revoked_at > 0);
  const after = await h.get(h.adminCookie, "/sessions");
  assert.equal(after.status, 302);
  assert.equal(after.headers.get("location"), "/login");
});

test("a legacy static key with capabilities_json=[] stays unrestricted; wrong shapes deny", async (t) => {
  const h = await start(t);
  const raw = mintRaw();
  const id = tokensRepo.create(h.db, {
    label: "legacy-empty", prefix: raw.slice(0, 12), hash: hashToken(raw), role: "agent",
  });
  h.db.prepare("UPDATE tokens SET capabilities_json='[]' WHERE id=?").run(id);
  assert.equal((await callTool(h.base, raw, "list_accounts")).isError, false,
    "[] keeps the legacy unrestricted semantics");

  for (const stored of ["{}", '"string"', "42"]) {
    h.db.prepare("UPDATE tokens SET capabilities_json=?, revoked_at=NULL WHERE id=?").run(stored, id);
    const denied = await callTool(h.base, raw, "list_accounts");
    assert.equal(denied.isError, true, `capabilities_json=${stored} must fail closed`);
    assert.equal(denied.payload.error, "GRANT_DENIED");
  }
});


test("narrowing an access token applies to the whole family and survives refresh", async (t) => {
  const h = await start(t);
  const user = h.addUser("alice");
  const client = h.addClient();
  const raw = h.addOAuthToken(user, client, { capabilities: ["list_accounts", "list_files"] });
  const access = h.db.prepare("SELECT * FROM oauth_tokens WHERE token_hash=?").get(hashToken(raw));
  const refreshRaw = `or_${randomBytes(24).toString("base64url")}`;
  oauth.tokens.put(h.db, {
    tokenHash: hashToken(refreshRaw),
    prefix: refreshRaw.slice(0, 12),
    kind: "refresh",
    clientId: client.client_id,
    familyId: access.family_id,
    scopes: ["mcp.read", "mcp.write"],
    capabilities: ["list_accounts", "list_files"],
    window: null,
    userId: user.id,
    username: user.username,
    userRevision: user.revision,
    resource: `${h.base}/mcp`,
    expiresAt: Date.now() + 86_400_000,
  });

  const narrowed = await h.post(h.adminCookie, `/oauth/tokens/${access.id}/grants`, {
    csrf: h.csrf, tool_mode: "list", tool: ["list_accounts"], window_mode: "none",
  });
  assert.equal(narrowed.status, 302);
  const rows = h.db.prepare("SELECT kind,capabilities_json FROM oauth_tokens WHERE family_id=? AND revoked_at IS NULL")
    .all(access.family_id);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.deepEqual(JSON.parse(row.capabilities_json), ["list_accounts"], `${row.kind} row is narrowed`);
  }

  const next = refreshTokens(h.db,
    { clientId: client.client_id, refreshToken: refreshRaw },
    { canonicalResource: `${h.base}/mcp` });
  const denied = await callTool(h.base, next.access_token, "list_files", {
    provider: "baidu", accountId: h.a1, path: "/",
  });
  assert.equal(denied.isError, true, "the restriction survives the refresh");
  assert.equal(denied.payload.error, "GRANT_DENIED");
  assert.equal((await callTool(h.base, next.access_token, "list_accounts")).isError, false);
});

test("TOTP enable uses the password limiter and ignores wrong-code attempts", async (t) => {
  const h = await start(t);
  const begun = await h.post(h.adminCookie, "/security/totp/begin", { csrf: h.csrf });
  const secret = hiddenValue(begun.html, "secret");

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const res = await h.post(h.adminCookie, "/security/totp/enable", {
      csrf: h.csrf, secret, code: "123", password: ADMIN_PASSWORD,
    });
    assert.equal(res.status, 422, "a wrong code alone does not lock the password");
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const res = await h.post(h.adminCookie, "/security/totp/enable", {
      csrf: h.csrf, secret, code: totpCode(secret), password: "wrong-password",
    });
    assert.equal(res.status, 422);
  }
  const limited = await h.post(h.adminCookie, "/security/totp/enable", {
    csrf: h.csrf, secret, code: totpCode(secret), password: "wrong-password",
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.equal(settings.get(h.db, "admin_totp_enabled"), null);
});

test("legacy JSON-only capability and window fields are applied on token creation", async (t) => {
  const h = await start(t);
  const created = await h.post(h.adminCookie, "/tokens", {
    csrf: h.csrf,
    label: "legacy-json",
    role: "agent",
    capabilities: '["list_accounts"]',
    window: '{"tz":"UTC","start":"09:00","end":"10:00"}',
  });
  assert.equal(created.status, 200);
  const row = tokensRepo.list(h.db).find((item) => item.label === "legacy-json");
  assert.deepEqual(JSON.parse(row.capabilities_json), ["list_accounts"]);
  assert.deepEqual(JSON.parse(row.window_json), { tz: "UTC", start: "09:00", end: "10:00" });
});

test("every admin POST refuses a missing or wrong CSRF token", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice");
  const client = h.addClient();
  const tokenRaw = h.addOAuthToken(alice, client);
  const tokenId = h.db.prepare("SELECT id FROM oauth_tokens WHERE token_hash=?").get(hashToken(tokenRaw)).id;
  for (const [path, fields] of [
    ["/users", { username: "bob", display_name: "Bob", password: USER_PASSWORD, scope: ["mcp.read"] }],
    [`/users/${alice.id}`, { display_name: "Alice" }],
    [`/users/${alice.id}/toggle`, {}],
    [`/users/${alice.id}/password`, { password: "alice-password-2" }],
    [`/users/${alice.id}/delete`, { confirm_name: "alice" }],
    ["/oauth", { client_name: "X", redirect_uris: "https://example.com/cb", auth_method: "none" }],
    [`/oauth/${client.id}/grants`, {}],
    [`/oauth/${client.id}/revoke-tokens`, {}],
    [`/oauth/${client.id}/delete`, { confirm_name: "Test Client" }],
    [`/oauth/tokens/${tokenId}/grants`, {}],
    ["/security/totp/begin", {}],
    ["/security/totp/enable", { secret: "X", code: "123456", password: ADMIN_PASSWORD }],
    ["/security/totp/disable", { password: ADMIN_PASSWORD, code: "123456" }],
    ["/security/recovery", { password: ADMIN_PASSWORD, code: "123456" }],
    ["/security/password", { current: ADMIN_PASSWORD, new_password: "admin-password-2" }],
    ["/sessions/revoke", { sid: "x" }],
    ["/sessions/revoke-subject", { subject: "admin" }],
    ["/sessions/revoke-others", {}],
    ["/sessions/revoke-all", {}],
    [`/tokens/${tokensRepo.create(h.db, { label: "x", prefix: "bp_x", hash: "h", role: "agent" })}/revoke`, {}],
  ]) {
    const res = await h.post(h.adminCookie, path, { ...fields, csrf: "wrong" });
    assert.equal(res.status, 403, `${path} rejects a bad CSRF token`);
  }
});

test("Wake settings require admin and CSRF, and never render credential values", async (t) => {
  const h = await start(t);
  h.addUser("wake-reader");
  const userCookie = await h.login("wake-reader", USER_PASSWORD);
  assert.equal((await h.get(userCookie, "/wake")).headers.get("location"), "/account");
  assert.equal((await h.post(h.adminCookie, "/wake", { name: "no-csrf" })).status, 403);
  const fields = {
    csrf: h.csrf, name: "fixture wake", kind: "generic", url: "https://example.invalid/wake",
    minItems: 2, token: "fixture-write-only", onSaved: "on",
  };
  assert.equal((await h.post(h.adminCookie, "/wake", { ...fields, url: "file:///tmp/wake" })).status, 422);
  assert.equal(wakers.list(h.db).length, 0);
  assert.equal((await h.post(h.adminCookie, "/wake", fields)).status, 303);
  const [initial] = wakers.list(h.db);
  assert.equal(initial.enabled, false);
  assert.equal(initial.hasToken, true);
  const update = { ...fields, url: "", token: "", enabled: "on", subscriptions: String(h.a1) };
  assert.equal((await h.post(h.adminCookie, `/wake/${initial.id}`, update)).status, 303);
  assert.equal(wakers.get(h.db, initial.id).url, fields.url);
  assert.equal(wakers.get(h.db, initial.id).hasToken, true);
  assert.equal(wakers.get(h.db, initial.id).enabled, true);
  wakers.recordDelivery(h.db, { wakerId: initial.id, batchId: "fixture-batch", status: "sent", httpStatus: 204 });
  const page = await h.get(h.adminCookie, "/wake");
  assert.equal(page.status, 200);
  assert.match(page.html, /fixture-batch/);
  assert.match(page.html, /<td class="num">204<\/td>/);
  assert.doesNotMatch(page.html, /fixture-write-only/);
});
test("an event task shares one scope with the wakers under it", async (t) => {
  const h = await start(t);
  const created = await h.post(h.adminCookie, "/wake/tasks", {
    csrf: h.csrf, name: "杂志与视频", subscriptions: String(h.a1), tagGroups: "杂志\n视频, 4K",
    skill: "nas-download-filing", onSaved: "on", minItems: "2", enabled: "on",
  });
  assert.equal(created.status, 303);
  const [task] = wakeTasks.list(h.db);
  assert.equal(task.name, "杂志与视频");
  assert.deepEqual(task.subscriptionIds, [Number(h.a1)]);
  assert.deepEqual(task.tagGroups, [["杂志"], ["视频", "4K"]]);
  assert.equal(task.skill, "nas-download-filing");
  assert.equal(task.enabled, true);
  assert.equal(task.onSaved, true);
  assert.equal(task.onDownloaded, false, "an unchecked box means off, for the task itself");
  assert.equal(task.minItems, 2);

  // 挂上去的 waker 自己不填范围，就继承任务的那份。
  assert.equal((await h.post(h.adminCookie, "/wake", {
    csrf: h.csrf, name: "pocket", kind: "generic", url: "https://example.invalid/wake",
    taskId: String(task.id), minItems: 1, onSaved: "on",
  })).status, 303);
  const [waker] = wakers.list(h.db);
  assert.equal(waker.taskId, task.id);
  assert.equal(waker.subscriptionIds, null, "不填就是继承，不是复制一份");

  const page = await h.get(h.adminCookie, "/wake");
  assert.match(page.html, /事件任务/, "the page has a task section");
  assert.match(page.html, /杂志与视频/, "the task shows up");
  assert.match(page.html, /限\s*1 个订阅|1 个订阅/, "the task summary states its scope");
  assert.match(page.html, /至少 2 条/, "the task summary states its threshold");
  // 父子关系必须看得出来：任务卡片里包着目标卡片。
  assert.match(page.html, /class="card wake-card wake-task"[\s\S]*?class="card wake-card wake-sub"[\s\S]*?pocket/,
    "the waker card is nested inside its task card");
  assert.match(page.html, /1 个目标/, "the task says how many targets it has");

  // 不挂任务的目标单独一段，不能混进任务卡片里。
  wakers.create(h.db, { name: "loose-one", kind: "generic", url: "https://example.invalid/loose" });
  const withLoose = await h.get(h.adminCookie, "/wake");
  assert.match(withLoose.html, /未挂任务的目标[\s\S]*loose-one/, "a taskless waker has its own section");

  assert.equal((await h.post(h.adminCookie, `/wake/tasks/${task.id}`, {
    csrf: h.csrf, name: "杂志与视频", tagGroups: "杂志", enabled: "on",
  })).status, 303);
  assert.deepEqual(wakeTasks.get(h.db, task.id).subscriptionIds, null, "an empty field clears it");

  // 删任务不删目标：waker 退回自己的配置继续工作。
  assert.ok(wakeTasks.remove(h.db, task.id));
  assert.equal(wakers.get(h.db, waker.id).taskId, null);
});

test("Wake delivery history remains in the shared scrolling page shell", async t => {
  const h = await start(t);
  const id = wakers.create(h.db, { name: "layout", kind: "generic", url: "https://example.invalid", enabled: false });
  for(let i=0;i<35;i++) wakers.recordDelivery(h.db,{wakerId:id,batchId:"long-batch-"+i,status:"sent",httpStatus:202});
  const response = await h.get(h.adminCookie,"/wake");
  assert.equal(response.status,200);
  assert.match(response.html, /class="content scroll"><div class="page">/);
  assert.match(response.html, /<header class="bar"><h1><span class="ttl ell">批次唤醒/);
});
