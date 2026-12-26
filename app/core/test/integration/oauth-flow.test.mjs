import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as users from "../../src/db/repositories/users.mjs";
import { hashPassword } from "../../src/auth/crypto.mjs";
import { challengeFor } from "../../src/oauth/pkce.mjs";
import { createServer } from "../../src/web/server.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const PASSWORD = "pw";
const REDIRECT = "http://127.0.0.1:9/callback";
const RPC_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

async function start(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "oauth-flow-"));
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
  settings.set(opened.db, "admin_password", hashPassword(PASSWORD));
  const config = {
    appSecret: "x".repeat(40),
    sessionTtlMs: 3600_000,
    port: 0,
    uploadRoots: [],
    trustProxy: false,
    ...extra,
  };
  const services = {
    registry: {
      can: () => true,
      get: () => null,
      list: () => [{ provider: "baidu", status: "ok" }, { provider: "quark", status: "ok" }],
    },
    runner: { run: async () => ({ runId: 1 }) },
    decryptCredential: (blob) => blob,
  };
  const app = createServer({ config, db: opened.db, services });
  server = await listenFetchable(app);
  // Without PUBLIC_BASE_URL the issuer is derived from this request's Host,
  // which is exactly this base URL. No post-create config mutation is needed.
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, db: opened.db, config };
}

async function signIn(base, { next = null, username = "admin" } = {}) {
  const body = new URLSearchParams({ username, password: PASSWORD });
  if (next) body.set("next", next);
  const res = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  assert.equal(res.status, 302, "login succeeds");
  return {
    cookie: res.headers.get("set-cookie").split(";")[0],
    location: res.headers.get("location"),
  };
}

async function register(base, overrides = {}) {
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test Client",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      ...overrides,
    }),
  });
  const text = await res.text();
  assert.equal(res.status, 201, text);
  return JSON.parse(text);
}

function authQuery(clientId, {
  verifier, scope = "mcp.read mcp.write", resource, state = "st-1", redirectUri = REDIRECT,
} = {}) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challengeFor(verifier),
    code_challenge_method: "S256",
    state,
  });
  if (scope !== null) params.set("scope", scope);
  if (resource) params.set("resource", resource);
  return params;
}

function hiddenValue(html, name) {
  const tags = [...html.matchAll(/<input\b[^>]*>/g)]
    .map((match) => match[0])
    .filter((tag) => tag.includes(`name="${name}"`));
  return tags[0]?.match(/value="([^"]*)"/)?.[1];
}

function csrfFrom(html) {
  return hiddenValue(html, "csrf");
}

function requestFrom(html) {
  return hiddenValue(html, "request");
}

// Read the checkbox values without depending on attribute order.
function scopeValues(html) {
  return [...html.matchAll(/<input\b[^>]*>/g)]
    .map((match) => match[0])
    .filter((tag) => /name="scope"/.test(tag))
    .map((tag) => tag.match(/value="([^"]*)"/)?.[1])
    .filter(Boolean);
}

function consentBody(requestToken, csrf, { granted = [], decision = "allow" } = {}) {
  const body = new URLSearchParams();
  body.set("request", requestToken);
  body.set("csrf", csrf);
  body.set("decision", decision);
  for (const scope of granted) body.append("scope", scope);
  return body;
}

async function authorize(base, clientId, { verifier, cookie, ...options } = {}) {
  const query = authQuery(clientId, { verifier, ...options });
  const page = await fetch(`${base}/authorize?${query}`, { headers: { cookie }, redirect: "manual" });
  const html = await page.text();
  assert.equal(page.status, 200, html);
  const csrf = csrfFrom(html);
  assert.ok(csrf, "consent page carries a csrf token");
  const requestToken = requestFrom(html);
  assert.ok(requestToken, "consent page carries the signed request");
  const granted = options.scope === null
    ? []
    : String(options.scope ?? "mcp.read mcp.write").split(/\s+/).filter(Boolean);
  const post = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: consentBody(requestToken, csrf, { granted }),
  });
  const postText = await post.text();
  assert.equal(post.status, 302, postText);
  return new URL(post.headers.get("location"));
}

async function exchange(base, clientId, code, verifier, extra = {}) {
  return fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      ...extra,
    }),
  });
}

function rpc(base, token, body) {
  const headers = { ...RPC_HEADERS };
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
}

// ---------------------------------------------------------------------------
// Step 1: discovery and the MCP 401 challenge
// ---------------------------------------------------------------------------
test("resource metadata describes the canonical /mcp resource", async (t) => {
  const { base } = await start(t);
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: ["mcp.read", "mcp.write"],
      resource_name: "pan-scheduler MCP",
    });
  }
});

test("authorization server metadata points at this issuer's endpoints", async (t) => {
  const { base } = await start(t);
  const res = await fetch(`${base}/.well-known/oauth-authorization-server`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    revocation_endpoint: `${base}/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    scopes_supported: ["mcp.read", "mcp.write"],
  });
});

test("POST /mcp without a token returns 401 with a resource_metadata challenge", async (t) => {
  const { base } = await start(t);
  const res = await rpc(base, null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(res.status, 401);
  assert.equal(
    res.headers.get("www-authenticate"),
    `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
  );
  assert.deepEqual(await res.json(), { error: "unauthorized" });
});

test("PUBLIC_BASE_URL wins over the request, and trustProxy gates x-forwarded-proto", async (t) => {
  const explicit = await start(t, { publicBaseUrl: "https://pan.example/" });
  const res = await fetch(`${explicit.base}/.well-known/oauth-authorization-server`, {
    headers: { "x-forwarded-proto": "http" },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).issuer, "https://pan.example");

  const untrusted = await start(t, { publicBaseUrl: null });
  const spoofed = await fetch(`${untrusted.base}/.well-known/oauth-protected-resource/mcp`, {
    headers: { "x-forwarded-proto": "https" },
  });
  assert.equal((await spoofed.json()).resource, `${untrusted.base}/mcp`, "trustProxy=0 ignores XFP");

  const trusted = await start(t, { publicBaseUrl: null, trustProxy: true });
  const proxied = await fetch(`${trusted.base}/.well-known/oauth-protected-resource/mcp`, {
    headers: { "x-forwarded-proto": "https" },
  });
  const body = await proxied.json();
  assert.equal(body.resource, `${trusted.base.replace(/^http:/, "https:")}/mcp`);
});

test("production refuses a plain-http issuer", async (t) => {
  const { base } = await start(t, { production: true, publicBaseUrl: "http://pan.example" });
  const res = await fetch(`${base}/.well-known/oauth-authorization-server`);
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, "CONFIG_ERROR");
});

// ---------------------------------------------------------------------------
// Step 4: the whole flow
// ---------------------------------------------------------------------------
test("register → login → consent → code → tools/list → refresh", async (t) => {
  const { base, db } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  assert.equal(client.token_endpoint_auth_method, "none");
  assert.equal(client.client_secret, undefined);

  const query = authQuery(client.client_id, { verifier, resource: `${base}/mcp` });
  const anonymous = await fetch(`${base}/authorize?${query}`, { redirect: "manual" });
  assert.equal(anonymous.status, 302);
  const login = new URL(anonymous.headers.get("location"), base);
  assert.equal(login.pathname, "/login");
  assert.equal(login.searchParams.get("next"), `/authorize?${query}`);

  const { cookie } = await signIn(base);
  const page = await fetch(`${base}/authorize?${query}`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Test Client/);
  assert.match(html, /127\.0\.0\.1:9/, "the redirect host is shown");
  assert.deepEqual(scopeValues(html), ["mcp.read", "mcp.write"]);
  assert.match(html, /name="decision"/);
  const csrf = csrfFrom(html);
  const requestToken = requestFrom(html);
  assert.ok(requestToken, "consent page carries the signed request");

  const post = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: consentBody(requestToken, csrf, { granted: ["mcp.read", "mcp.write"] }),
  });
  assert.equal(post.status, 302);
  const callback = new URL(post.headers.get("location"));
  assert.equal(`${callback.origin}${callback.pathname}`, REDIRECT);
  assert.equal(callback.searchParams.get("state"), "st-1");
  const code = callback.searchParams.get("code");
  assert.match(code, /^oc_/);

  const tokenRes = await exchange(base, client.client_id, code, verifier);
  const tokenText = await tokenRes.text();
  assert.equal(tokenRes.status, 200, tokenText);
  assert.equal(tokenRes.headers.get("cache-control"), "no-store");
  const tokens = JSON.parse(tokenText);
  assert.match(tokens.access_token, /^oa_/);
  assert.match(tokens.refresh_token, /^or_/);
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 3600);
  assert.equal(tokens.scope, "mcp.read mcp.write");

  const listed = await rpc(base, tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const listedText = await listed.text();
  assert.equal(listed.status, 200, listedText);
  const names = JSON.parse(listedText).result.tools.map((tool) => tool.name);
  assert.ok(names.includes("get_health"));
  assert.ok(names.includes("create_subscription"));

  const health = await rpc(base, tokens.access_token, {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_health", arguments: {} },
  });
  assert.equal(health.status, 200);
  assert.equal(JSON.parse((await health.json()).result.content[0].text).status, "ok");

  const refreshed = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
    }),
  });
  const refreshedText = await refreshed.text();
  assert.equal(refreshed.status, 200, refreshedText);
  const next = JSON.parse(refreshedText);
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.equal(next.scope, "mcp.read mcp.write");

  const rotated = await rpc(base, next.access_token, { jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.equal(rotated.status, 200);

  // Presenting the retired refresh token is reuse: the whole family dies.
  const reuse = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
    }),
  });
  assert.equal(reuse.status, 400);
  assert.equal((await reuse.json()).error, "invalid_grant");
  const dead = await rpc(base, next.access_token, { jsonrpc: "2.0", id: 4, method: "tools/list" });
  assert.equal(dead.status, 401);

  // The audit trail exists, and it never contains a token or code.
  const rows = db.prepare("SELECT action,payload_json FROM audit_log").all();
  const actions = rows.map((row) => row.action);
  for (const action of ["oauth.client.register", "oauth.consent.allow",
    "oauth.token.issue", "oauth.token.refresh"]) {
    assert.ok(actions.includes(action), `audit row ${action}`);
  }
  const payloads = rows.map((row) => row.payload_json).join("\n");
  for (const secret of [code, tokens.access_token, tokens.refresh_token, next.access_token, next.refresh_token]) {
    assert.ok(!payloads.includes(secret), "audit payload carries no token or code");
  }
});

test("refresh-token reuse writes an audit row with ids and no token values", async (t) => {
  const { base, db } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  const { cookie } = await signIn(base);
  const callback = await authorize(base, client.client_id, { verifier, cookie });
  const first = await (await exchange(base, client.client_id, callback.searchParams.get("code"), verifier)).json();

  const refreshedRes = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: client.client_id,
    }),
  });
  const refreshed = await refreshedRes.json();
  assert.equal(refreshedRes.status, 200);

  const reuse = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: client.client_id,
    }),
  });
  assert.equal(reuse.status, 400);

  const row = db.prepare(
    "SELECT actor,action,payload_json,result FROM audit_log WHERE action=?",
  ).get("oauth.token.reuse_detected");
  assert.ok(row, "reuse is audited");
  assert.equal(row.actor, "oauth");
  assert.equal(row.result, "denied");
  const payload = JSON.parse(row.payload_json);
  assert.equal(payload.client_id, client.client_id);
  assert.equal(typeof payload.family_id, "string");
  assert.ok(payload.family_id.length > 0);
  for (const secret of [
    first.access_token, first.refresh_token, refreshed.access_token, refreshed.refresh_token,
  ]) {
    assert.ok(!row.payload_json.includes(secret), "the audit row carries no token value");
  }
});

test("only the granted scopes reach the tools", async (t) => {
  const { base } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  const { cookie } = await signIn(base);
  const callback = await authorize(base, client.client_id, {
    verifier, cookie, scope: "mcp.read",
  });
  const tokens = await (await exchange(base, client.client_id, callback.searchParams.get("code"), verifier)).json();

  const read = await rpc(base, tokens.access_token, {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_health", arguments: {} },
  });
  assert.equal(read.status, 200);
  assert.equal(JSON.parse((await read.json()).result.content[0].text).status, "ok");

  const write = await rpc(base, tokens.access_token, {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sweep_search_index", arguments: {} },
  });
  const writeText = await write.text();
  assert.equal(write.status, 200, writeText);
  const denied = JSON.parse(JSON.parse(writeText).result.content[0].text);
  assert.equal(denied.error, "GRANT_DENIED");
});

test("consent shows only the scopes the client asked for, not the whole ceiling", async (t) => {
  const { base } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  const { cookie } = await signIn(base);
  const query = authQuery(client.client_id, { verifier, scope: "mcp.read" });
  const page = await fetch(`${base}/authorize?${query}`, { headers: { cookie } });
  const html = await page.text();
  assert.equal(page.status, 200, html);
  assert.deepEqual(scopeValues(html), ["mcp.read"]);
});

test("a tampered consent POST cannot widen the requested scope", async (t) => {
  const { base, db } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  const { cookie } = await signIn(base);
  const query = authQuery(client.client_id, { verifier, scope: "mcp.read" });
  const page = await fetch(`${base}/authorize?${query}`, { headers: { cookie } });
  const html = await page.text();
  assert.equal(page.status, 200, html);
  assert.deepEqual(scopeValues(html), ["mcp.read"]);
  const csrf = csrfFrom(html);
  const requestToken = requestFrom(html);

  // The admin may grant mcp.write in general, but this client never asked for
  // it: a hidden-field rewrite must not turn that into consent.
  const tampered = consentBody(requestToken, csrf, { granted: ["mcp.write"] });
  tampered.set("requested_scope", "mcp.write");
  const res = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: tampered,
  });
  assert.equal(res.status, 302);
  assert.equal(new URL(res.headers.get("location")).searchParams.get("error"), "invalid_scope");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM oauth_codes").get().n, 0);

  const allowed = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: consentBody(requestToken, csrf, { granted: ["mcp.read"] }),
  });
  assert.equal(allowed.status, 302);
  const code = new URL(allowed.headers.get("location")).searchParams.get("code");
  const tokens = await (await exchange(base, client.client_id, code, verifier)).json();
  assert.equal(tokens.scope, "mcp.read");
});

test("a read-only user cannot consent to or mint mcp.write", async (t) => {
  const { base, db } = await start(t);
  users.create(db, {
    username: "reader",
    displayName: "Reader",
    passwordHash: hashPassword(PASSWORD),
    scopes: ["mcp.read"],
    allowedAccounts: null,
  });
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  const { cookie } = await signIn(base, { username: "reader" });

  // A client asking beyond the user's ceiling is refused before any page.
  const over = await fetch(
    `${base}/authorize?${authQuery(client.client_id, { verifier, scope: "mcp.read mcp.write" })}`,
    { headers: { cookie }, redirect: "manual" },
  );
  assert.equal(over.status, 302);
  assert.equal(new URL(over.headers.get("location")).searchParams.get("error"), "invalid_scope");

  const query = authQuery(client.client_id, { verifier, scope: "mcp.read" });
  const page = await fetch(`${base}/authorize?${query}`, { headers: { cookie } });
  const html = await page.text();
  assert.equal(page.status, 200, html);
  assert.deepEqual(scopeValues(html), ["mcp.read"], "only the requested scope inside the ceiling is offered");
  const csrf = csrfFrom(html);
  const requestToken = requestFrom(html);

  // Forged signature: no redirect, because nothing about the request is trusted.
  const forgedToken = `${requestToken.slice(0, -1)}${requestToken.endsWith("A") ? "B" : "A"}`;
  const forged = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: consentBody(forgedToken, csrf, { granted: ["mcp.read"] }),
  });
  assert.equal(forged.status, 400);
  assert.equal(forged.headers.get("location"), null);

  // Tampering with the request field or the checkbox cannot add a scope.
  const tampered = consentBody(requestToken, csrf, { granted: ["mcp.write"] });
  tampered.set("requested_scope", "mcp.write");
  const tamperedRes = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: tampered,
  });
  assert.equal(tamperedRes.status, 302);
  assert.equal(new URL(tamperedRes.headers.get("location")).searchParams.get("error"), "invalid_scope");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM oauth_codes").get().n, 0, "no code was issued");

  const allowed = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: consentBody(requestToken, csrf, { granted: ["mcp.read"] }),
  });
  assert.equal(allowed.status, 302);
  const callback = new URL(allowed.headers.get("location"));
  const tokens = await (await exchange(
    base, client.client_id, callback.searchParams.get("code"), verifier,
  )).json();
  assert.equal(tokens.scope, "mcp.read");

  const write = await rpc(base, tokens.access_token, {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sweep_search_index", arguments: {} },
  });
  const writeText = await write.text();
  assert.equal(write.status, 200, writeText);
  assert.equal(JSON.parse(JSON.parse(writeText).result.content[0].text).error, "GRANT_DENIED");
});

test("invalid_client never advertises unsupported Basic auth", async (t) => {
  const { base } = await start(t);
  const client = await register(base, {
    client_name: "Confidential",
    token_endpoint_auth_method: "client_secret_post",
  });
  const res = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      client_secret: "wrong",
      code: "oc_unknown",
      redirect_uri: REDIRECT,
      code_verifier: "a".repeat(43),
    }),
  });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("www-authenticate"), null);
  assert.equal((await res.json()).error, "invalid_client");
});

test("authorize is limited to thirty per minute per address", async (t) => {
  const { base } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  const query = authQuery(client.client_id, { verifier });
  for (let i = 0; i < 30; i += 1) {
    const res = await fetch(`${base}/authorize?${query}`, { redirect: "manual" });
    assert.equal(res.status, 302, `request ${i + 1}`);
  }
  const limited = await fetch(`${base}/authorize?${query}`, { redirect: "manual" });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("token and revoke share the sixty-per-minute bucket", async (t) => {
  const { base } = await start(t);
  for (let i = 0; i < 60; i += 1) {
    const res = await fetch(`${base}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: "oc_unknown" }),
    });
    assert.equal(res.status, 200, `revoke ${i + 1}`);
  }
  const limitedRevoke = await fetch(`${base}/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: "oc_unknown" }),
  });
  assert.equal(limitedRevoke.status, 429, "revoke is limited");
  const limitedToken = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "or_x", client_id: "pc_x" }),
  });
  assert.equal(limitedToken.status, 429, "token shares the same bucket");
});

test("denying consent redirects with access_denied and keeps state", async (t) => {
  const { base, db } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  const { cookie } = await signIn(base);
  const query = authQuery(client.client_id, { verifier });
  const page = await fetch(`${base}/authorize?${query}`, { headers: { cookie } });
  const html = await page.text();
  const csrf = csrfFrom(html);
  const res = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: consentBody(requestFrom(html), csrf, { decision: "deny" }),
  });
  assert.equal(res.status, 302);
  const target = new URL(res.headers.get("location"));
  assert.equal(target.searchParams.get("error"), "access_denied");
  assert.equal(target.searchParams.get("state"), "st-1");
  assert.equal(target.searchParams.get("code"), null);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action='oauth.consent.deny' AND result='denied'")
    .get(), "deny is audited");
});

test("authorize refuses an unregistered redirect without redirecting", async (t) => {
  const { base } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  const query = authQuery(client.client_id, {
    verifier, redirectUri: "http://127.0.0.1:9/other",
  });
  const res = await fetch(`${base}/authorize?${query}`, { redirect: "manual" });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("location"), null);
  assert.match(res.headers.get("content-type"), /^text\/html/);
});

test("authorize redirects a mismatched resource and an unknown scope as errors", async (t) => {
  const { base } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);

  const badResource = await fetch(
    `${base}/authorize?${authQuery(client.client_id, { verifier, resource: `${base}/other` })}`,
    { redirect: "manual" },
  );
  assert.equal(badResource.status, 302);
  assert.equal(new URL(badResource.headers.get("location")).searchParams.get("error"), "invalid_request");

  const badScope = await fetch(
    `${base}/authorize?${authQuery(client.client_id, { verifier, scope: "mcp.admin" })}`,
    { redirect: "manual" },
  );
  assert.equal(badScope.status, 302);
  assert.equal(new URL(badScope.headers.get("location")).searchParams.get("error"), "invalid_scope");
});

test("authorize POST without a valid CSRF token is refused", async (t) => {
  const { base } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  const { cookie } = await signIn(base);
  const query = authQuery(client.client_id, { verifier });
  const res = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: consentBody("not-a-signed-request", "not-the-token", { granted: ["mcp.read"] }),
  });
  assert.equal(res.status, 403);
});

test("token endpoint rejects a wrong verifier, a reused code and a mismatched resource", async (t) => {
  const { base } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  const { cookie } = await signIn(base);

  const wrong = await authorize(base, client.client_id, { verifier, cookie });
  const wrongRes = await exchange(
    base, client.client_id, wrong.searchParams.get("code"), randomBytes(32).toString("base64url"),
  );
  assert.equal(wrongRes.status, 400);
  assert.equal((await wrongRes.json()).error, "invalid_grant");

  const good = await authorize(base, client.client_id, { verifier, cookie });
  const first = await exchange(base, client.client_id, good.searchParams.get("code"), verifier);
  assert.equal(first.status, 200);
  const second = await exchange(base, client.client_id, good.searchParams.get("code"), verifier);
  assert.equal(second.status, 400);
  assert.equal((await second.json()).error, "invalid_grant");

  const mismatched = await authorize(base, client.client_id, {
    verifier, cookie, resource: `${base}/mcp`,
  });
  const res = await exchange(base, client.client_id, mismatched.searchParams.get("code"), verifier, {
    resource: `${base}/other`,
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "invalid_grant");
});

test("revoking a refresh token kills its access token", async (t) => {
  const { base, db } = await start(t);
  const verifier = randomBytes(32).toString("base64url");
  const client = await register(base);
  const { cookie } = await signIn(base);
  const callback = await authorize(base, client.client_id, { verifier, cookie });
  const tokens = await (await exchange(base, client.client_id, callback.searchParams.get("code"), verifier)).json();

  assert.equal((await rpc(base, tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 200);
  const revoked = await fetch(`${base}/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: tokens.refresh_token,
      token_type_hint: "refresh_token",
      client_id: client.client_id,
    }),
  });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.headers.get("cache-control"), "no-store");
  const after = await rpc(base, tokens.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(after.status, 401);
  const audit = db.prepare("SELECT payload_json FROM audit_log WHERE action='oauth.token.revoke'").get();
  assert.ok(audit, "revocation is audited");
  assert.ok(!audit.payload_json.includes(tokens.refresh_token), "no token in the audit payload");
});

test("login honours a safe next path and drops unsafe ones", async (t) => {
  const { base } = await start(t);
  const next = "/authorize?client_id=x";
  const signed = await signIn(base, { next });
  assert.equal(signed.location, next);
  const evil = await signIn(base, { next: "https://evil.example/" });
  assert.equal(evil.location, "/");
});

test("registration is limited to ten per hour per address", async (t) => {
  const { base } = await start(t);
  for (let i = 0; i < 10; i += 1) await register(base, { client_name: `client-${i}` });
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "one-too-many", redirect_uris: [REDIRECT] }),
  });
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("retry-after")) > 0);
});

test("OAuth endpoints cap request bodies at 16 KiB", async (t) => {
  const { base } = await start(t);
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "x".repeat(20 * 1024), redirect_uris: [REDIRECT] }),
  });
  assert.equal(res.status, 413);
});
