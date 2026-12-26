import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import * as auditRepo from "../../src/db/repositories/audit.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as providersRepo from "../../src/db/repositories/providers.mjs";
import { createAccountRoutes } from "../../src/web/routes/accounts.mjs";
import { createServer } from "../../src/web/server.mjs";
import { deriveKeys, hashPassword } from "../../src/auth/crypto.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const PASSWORD = "qr-test-password";
const SECRET = "qr-test-secret";

function registryWith({ capabilities = ["account.check", "account.qr"], started, polled } = {}) {
  const calls = [];
  return {
    calls,
    can: (_provider, capability) => capabilities.includes(capability),
    get: (provider) => ({
      provider,
      async call(method, path, body) {
        calls.push({ method, path, body });
        if (path === "/v1/account/qr/start") {
          if (started instanceof Error) throw started;
          return { token: "a".repeat(32), image: "data:image/png;base64,AAAA", expires_in: 180, ...started };
        }
        if (path === "/v1/account/qr/poll") {
          if (polled instanceof Error) throw polled;
          return typeof polled === "function" ? polled(body.token) : polled;
        }
        if (path === "/v1/account/check") {
          return { quota_total: 1000, quota_used: 250, netdisk_name: "qr" };
        }
        throw new Error(`unexpected adapter call ${path}`);
      },
    }),
    list: () => [],
  };
}

async function harness(t, { registry = registryWith() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "account-qr-"));
  const opened = openDb({ path: join(dir, "hub.db") });
  settings.set(opened.db, "admin_password", hashPassword(PASSWORD));
  const config = { appSecret: SECRET, sessionTtlMs: 3600_000, port: 0 };
  // The add-account drawer offers the QR tab only for a provider whose stored
  // manifest declares account.qr.
  providersRepo.upsert(opened.db, {
    provider: "baidu",
    displayName: "百度网盘",
    manifest: { capabilities: ["account.check", "account.quota", "account.qr"] },
    status: "ok",
    lastSeenAt: 1_700_000_000_000,
  });

  const routes = [...createAccountRoutes({ config })];
  const app = createServer({
    config,
    db: opened.db,
    services: { routes, registry, decryptCredential: (enc) => `decrypted:${enc}` },
  });
  const server = await listenFetchable(app);
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    opened.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const login = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: "admin", password: PASSWORD }),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const page = await fetch(`${base}/accounts`, { headers: { cookie } });
  const csrf = (await page.text()).match(/name="csrf" value="([^"]+)"/)?.[1];
  assert.ok(csrf, "the accounts page exposes a csrf token");

  return {
    db: opened.db,
    base,
    cookie,
    csrf,
    post: (path, fields) => fetch(base + path, {
      method: "POST", redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    }),
    json: (path) => fetch(base + path, { headers: { cookie, accept: "application/json" } }),
  };
}

test("the add-account drawer carries both modes and the QR pane", async (t) => {
  const registry = registryWith();
  const h = await harness(t, { registry });
  const html = await (await fetch(`${h.base}/accounts`, { headers: { cookie: h.cookie } })).text();
  assert.match(html, /data-add-mode="cookie"/);
  assert.match(html, /data-add-mode="qr"/);
  assert.match(html, /data-qr-inline/);
  assert.match(html, /data-add-provider/);
  assert.match(html, /<option value="baidu"[^>]*data-qr="1"/, "the QR capability rides on the option");
  assert.match(html, /data-qr-begin/);
  assert.match(html, /data-add-pane="qr"/);
  assert.doesNotMatch(html, /action="\/accounts\/qr"/, "no separate QR page is offered any more");
  assert.equal(registry.calls.length, 0, "rendering the drawer starts nothing");
});

test("the drawer starts a ticket over JSON with the CSRF header", async (t) => {
  const registry = registryWith();
  const h = await harness(t, { registry });

  const res = await fetch(`${h.base}/api/v1/accounts/qr`, {
    method: "POST",
    headers: { cookie: h.cookie, "content-type": "application/json", "x-csrf-token": h.csrf },
    body: JSON.stringify({ provider: "baidu" }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, "started");
  assert.equal(body.token, "a".repeat(32));
  assert.match(body.image, /^data:image\/png;base64,/);
  assert.deepEqual(registry.calls.map((call) => call.path), ["/v1/account/qr/start"]);

  // Without the CSRF header the ticket is refused before the adapter is asked.
  registry.calls.length = 0;
  const blocked = await fetch(`${h.base}/api/v1/accounts/qr`, {
    method: "POST",
    headers: { cookie: h.cookie, "content-type": "application/json" },
    body: JSON.stringify({ provider: "baidu" }),
  });
  assert.equal(blocked.status, 403);
  assert.equal(registry.calls.length, 0);
});

test("a poll reports waiting/scanned without creating anything", async (t) => {
  for (const status of ["waiting", "scanned"]) {
    const h = await harness(t, { registry: registryWith({ polled: { status } }) });
    const res = await h.json(`/api/v1/accounts/qr/${"a".repeat(32)}?provider=baidu`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status, message: null });
    assert.equal(accountsRepo.list(h.db).length, 0);
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM audit_log").get().n, 0);
  }
});

test("a confirmed scan creates the account, audits it and hides the cookie", async (t) => {
  const credential = "BDUSS=secret-bduss; STOKEN=secret-stoken";
  const h = await harness(t, {
    registry: registryWith({
      polled: { status: "confirmed", credential, display_name: "我的网盘" },
    }),
  });

  const res = await h.json(`/api/v1/accounts/qr/${"b".repeat(32)}?provider=baidu`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, "confirmed");
  assert.equal(typeof body.accountId, "number");

  const [account] = accountsRepo.list(h.db);
  assert.equal(account.provider, "baidu");
  assert.equal(account.name, "我的网盘");
  assert.notEqual(account.credential_enc, credential, "the cookie is stored encrypted");
  assert.ok(!String(account.credential_enc).includes("secret-bduss"));

  const [audit] = h.db.prepare("SELECT * FROM audit_log ORDER BY id").all();
  assert.equal(audit.action, "account_login_qr");
  assert.deepEqual(JSON.parse(audit.payload_json), {
    provider: "baidu", accountId: body.accountId, method: "qr",
  });
  assert.ok(!JSON.stringify(audit).includes("secret-bduss"), "the cookie never reaches the audit log");
});

test("a repeated name from a second scan gets a suffix", async (t) => {
  const h = await harness(t, {
    registry: registryWith({ polled: { status: "confirmed", credential: "BDUSS=a", display_name: "同一账号" } }),
  });
  await h.json(`/api/v1/accounts/qr/${"c".repeat(32)}?provider=baidu`);
  await h.json(`/api/v1/accounts/qr/${"d".repeat(32)}?provider=baidu`);
  assert.deepEqual(accountsRepo.list(h.db).map((row) => row.name), ["同一账号", "同一账号 (2)"]);
});

test("QR login is refused when the provider does not declare the capability", async (t) => {
  const h = await harness(t, { registry: registryWith({ capabilities: ["account.check"] }) });
  providersRepo.upsert(h.db, {
    provider: "baidu",
    displayName: "百度网盘",
    manifest: { capabilities: ["account.check"] },
    status: "ok",
    lastSeenAt: 1_700_000_000_000,
  });
  const res = await fetch(`${h.base}/api/v1/accounts/qr`, {
    method: "POST",
    headers: { cookie: h.cookie, "content-type": "application/json", "x-csrf-token": h.csrf },
    body: JSON.stringify({ provider: "quark" }),
  });
  assert.equal(res.status, 502);
  assert.match((await res.json()).message, /不支持扫码登录/);
  const page = await (await fetch(`${h.base}/accounts`, { headers: { cookie: h.cookie } })).text();
  // The provider option carries no QR flag, so the drawer never offers it.
  assert.doesNotMatch(page, /data-qr="1"/, "the provider is not marked as QR-capable");
});

test("an invalid or missing token is rejected without calling the adapter", async (t) => {
  const registry = registryWith();
  const h = await harness(t, { registry });
  const bad = await h.json("/api/v1/accounts/qr/not-a-token?provider=baidu");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).status, "invalid");
  assert.equal(registry.calls.length, 0);
});

test("an adapter failure is reported as a status payload, not a 500", async (t) => {
  const h = await harness(t, {
    registry: registryWith({ polled: Object.assign(new Error("passport unreachable"), { code: "UPSTREAM_ERROR" }) }),
  });
  const res = await h.json(`/api/v1/accounts/qr/${"e".repeat(32)}?provider=baidu`);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).status, "error");
});
