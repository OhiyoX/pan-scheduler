import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, symlinkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { openDb } from "../../src/db/index.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import * as providersRepo from "../../src/db/repositories/providers.mjs";
import * as subsRepo from "../../src/db/repositories/subscriptions.mjs";
import * as itemsRepo from "../../src/db/repositories/items.mjs";
import * as downloadsRepo from "../../src/db/repositories/downloads.mjs";
import * as runsRepo from "../../src/db/repositories/runs.mjs";
import * as usersRepo from "../../src/db/repositories/users.mjs";
import * as oauthRepo from "../../src/db/repositories/oauth.mjs";
import { deriveKeys, decryptText } from "../../src/auth/crypto.mjs";
import { csrfFor } from "../../src/auth/session.mjs";
import { HubError } from "../../src/util/errors.mjs";
import { createTools } from "../../src/mcp/tools.mjs";
import { createScheduler } from "../../src/pipeline/scheduler.mjs";
import { createSubscriptionRoutes } from "../../src/web/routes/subscriptions.mjs";
import { createAccountRoutes } from "../../src/web/routes/accounts.mjs";
import { createFileRoutes } from "../../src/web/routes/files.mjs";
import { createProviderRoutes } from "../../src/web/routes/providers.mjs";
import { createDownloadRoutes } from "../../src/web/routes/downloads.mjs";
import { createOAuthAdminRoutes } from "../../src/web/routes/oauth.mjs";
import { createSessionRoutes } from "../../src/web/routes/sessions.mjs";
import * as sessionsRepo from "../../src/db/repositories/sessions.mjs";
import { createServer } from "../../src/web/server.mjs";
import { listenFetchable } from "../helpers/listen.mjs";
import { hashPassword } from "../../src/auth/crypto.mjs";
import { createDavInternalHandler } from "../../src/web/routes/dav-internal.mjs";
import { registerClient, validateAuthorize } from "../../src/oauth/provider.mjs";
import { annotate } from "../../src/domain/drive-search.mjs";
import { redact } from "../../src/util/redact.mjs";

const SECRET = "c".repeat(40);
const CONFIG = { appSecret: SECRET, trustProxy: false, sessionTtlMs: 3_600_000 };
const SESSION = { username: "admin", subject: "admin", sid: "sid-c-audit" };
const CSRF = csrfFor(CONFIG, SESSION);

function tempDb(t, prefix = "backend-audit-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const opened = openDb({ path: join(dir, "hub.db") });
  t.after(() => {
    try { opened.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  return { db: opened.db, dir };
}

function fakeRes() {
  const out = {
    code: null, headers: {}, body: "", writableEnded: false, destroyed: false,
    writeHead(code, headers = {}) { out.code = code; Object.assign(out.headers, headers); },
    end(body) { out.body = body ?? ""; out.writableEnded = true; },
    setHeader(key, value) { out.headers[String(key).toLowerCase()] = value; },
    getHeader(key) { return out.headers[String(key).toLowerCase()]; },
  };
  return out;
}

async function callRoute(routes, method, path, {
  db, config = CONFIG, session = SESSION, form = {}, services = {}, headers = {}, readable = null,
} = {}) {
  const url = new URL(`http://localhost${path}`);
  const route = routes.find((entry) => entry.method === method && entry.match(url.pathname));
  assert.ok(route, `no route for ${method} ${url.pathname}`);
  const req = readable ?? {};
  req.headers = { "x-csrf-token": CSRF, ...headers };
  req.method = method;
  const res = fakeRes();
  const formBody = form instanceof URLSearchParams ? form : new URLSearchParams(form);
  await route.handler({
    req, res, url, config, db, session, csrf: CSRF,
    form: async () => formBody,
    services,
    loginLimiter: null,
  });
  return res;
}

function makeEnv(t, { call, can = () => true, uploadRoots = [] } = {}) {
  const { db, dir } = tempDb(t, "backend-tools-");
  providersRepo.upsert(db, {
    provider: "baidu", displayName: "百度",
    manifest: { capabilities: ["share.probe", "share.transfer", "own.upload", "own.mkdir", "own.download", "own.list", "account.check"] },
    status: "ok",
  });
  providersRepo.upsert(db, {
    provider: "quark", displayName: "夸克",
    manifest: { capabilities: ["own.upload", "own.mkdir"] }, status: "ok",
  });
  const account = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "enc-baidu" });
  const other = accountsRepo.create(db, { provider: "quark", name: "q", credentialEnc: "enc-quark" });
  const calls = [];
  const behavior = { subscribeItems: [], probeItems: [] };
  const client = {
    async call(method, path, body) {
      calls.push({ method, path, body });
      if (call) {
        const custom = await call({ method, path, body, behavior });
        if (custom !== undefined) return custom;
      }
      if (path === "/v1/share/subscribe/list") return { ok: true, items: behavior.subscribeItems };
      if (path === "/v1/share/transfer") {
        return { ok: true, saved: (body.remote_keys ?? []).map((key) => ({ remote_key: key, path: `/dst/${key}` })), skipped: [] };
      }
      if (path === "/v1/share/probe") return { ok: true, items: behavior.probeItems };
      if (path === "/v1/own/upload") return { ok: true, handle: "up-1" };
      if (method === "GET" && path.startsWith("/v1/own/upload/")) return { ok: true, state: "done" };
      return { ok: true, entries: [] };
    },
  };
  const registry = { can, get: () => client, list: () => [] };
  const config = { appSecret: SECRET, uploadRoots, adapterUploadRoot: "/uploads" };
  const tools = createTools({
    db, actor: "tester", registry,
    runner: { run: async () => ({ runId: 0 }) },
    config,
    decryptCredential: (blob) => blob === "enc-baidu" ? "cred-baidu" : blob === "enc-quark" ? "cred-quark" : blob,
  });
  return { db, dir, account, other, calls, behavior, registry, client, config, tools };
}

function seedSub(db, account, overrides = {}) {
  return subsRepo.create(db, {
    sourceProvider: "baidu", sourceAccountId: account,
    targetProvider: "baidu", targetAccountId: account,
    name: "show", shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/dst/show", sourceSaveDir: null,
    transferMode: "native", cron: "0 3 * * *", nextRunAt: Date.now() + 60_000,
    ...overrides,
  });
}

// 1. search annotate must match savedContentIndex's name+size key separator.
test("annotate matches the name+size index key savedContentIndex produces", (t) => {
  const { db } = tempDb(t);
  const account = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "e" });
  const sub = seedSub(db, account);
  const { id } = itemsRepo.upsert(db, sub, {
    remoteKey: "k1", path: "/saved/one.pdf", name: "one.pdf", size: 30, md5: null, isDir: false,
  });
  itemsRepo.updateSave(db, id, { status: "saved", savedPath: "/saved/one.pdf" });
  const index = itemsRepo.savedContentIndex(db, { targetAccountId: account });
  const [hit] = annotate(
    [{ path: "/elsewhere/one.pdf", name: "one.pdf", size: 30, md5: null }],
    { byMd5: index.byMd5, byNameSize: index.byNameSize },
  );
  assert.equal(hit.recorded, "/saved/one.pdf");
  assert.equal(hit.recordedWhy, "name+size");
});

// 2. create_subscription must honor dedupeByMd5 (number 1 from collect).
test("create_subscription stores dedupeByMd5=true", (t) => {
  const env = makeEnv(t, {});
  const out = env.tools.createSubscription({
    sourceProvider: "baidu", sourceAccountId: env.account,
    targetProvider: "baidu", targetAccountId: env.account,
    name: "show", shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/dst/show", transferMode: "native", cron: "0 3 * * *", dedupeByMd5: true,
  });
  assert.equal(subsRepo.get(env.db, out.id).dedupe_by_md5, 1);
});

// 3. update_subscription normalizes paths and trims cron like the web form.
test("update_subscription stores normalized targetDir and trimmed cron", (t) => {
  const env = makeEnv(t, {});
  const id = seedSub(env.db, env.account);
  env.tools.updateSubscription({ id, targetDir: " /dst//new/ ", cron: " 0 4 * * * " });
  const row = subsRepo.get(env.db, id);
  assert.equal(row.target_dir, "/dst/new");
  assert.equal(row.cron, "0 4 * * *");
});

// 4. preview_subscription must not upsert a "null" key row.
test("preview_subscription skips upserting a probe entry with no remote key", async (t) => {
  const env = makeEnv(t, {});
  const sub = seedSub(env.db, env.account);
  env.behavior.probeItems = [
    { remote_key: "111", path: "/c/old.pdf", name: "old.pdf", size: 10, is_dir: false },
    { remote_key: null, path: "/c/broken.pdf", name: "broken.pdf", size: 1, is_dir: false },
    { remote_key: "333", path: "/c/dir", name: "dir", size: 0, is_dir: true },
  ];
  await env.tools.previewSubscription({ subscriptionId: sub });
  const keys = env.db.prepare("SELECT remote_key FROM items WHERE subscription_id=? ORDER BY remote_key").all(sub)
    .map((row) => row.remote_key);
  assert.deepEqual(keys, ["111"]);
});

// 5. import_native_subscriptions must not leak extraction codes in plan; provider optional.
test("import_native_subscriptions omits pwd from its plan and infers provider", async (t) => {
  const env = makeEnv(t, {});
  env.behavior.subscribeItems = [{
    share_url: "https://pan.baidu.com/s/abc", susrl: "abc", title: "Show", pwd: "s3cret",
  }];
  const dry = await env.tools.importNativeSubscriptions({
    accountId: env.account, targetDir: "/TV", enabled: false,
  });
  assert.equal(dry.plan[0].action, "create");
  assert.ok(!JSON.stringify(dry).includes("s3cret"), "plan must not leak pwd");

  const quarkPlan = await env.tools.importNativeSubscriptions({
    accountId: env.other, targetDir: "/TV", enabled: false,
  });
  assert.equal(quarkPlan.dryRun, true, "provider can be omitted for a non-baidu account");
  assert.equal(quarkPlan.plan[0].action, "create");

  const created = await env.tools.importNativeSubscriptions({
    accountId: env.account, targetDir: "/TV", enabled: false, dryRun: false,
  });
  assert.equal(created.created, 1);
  const row = subsRepo.list(env.db)[0];
  assert.ok(row.pwd_enc);
  assert.equal(decryptText(deriveKeys(SECRET).cookieKey, row.pwd_enc), "s3cret");
});

// 6. apply_placement validates target paths (both MCP and web).
test("apply_placement rejects traversal target directories", async (t) => {
  const env = makeEnv(t, {});
  const sub = seedSub(env.db, env.account);
  const { id } = itemsRepo.upsert(env.db, sub, {
    remoteKey: "k1", path: "/s/a.mkv", name: "a.mkv", size: 1, isDir: false,
  });
  assert.throws(
    () => env.tools.applyPlacement({ subscriptionId: sub, targets: { k1: "/a/../b" }, confirm: "1" }),
    (error) => error.code === "VALIDATION_ERROR" && error.status === 422,
  );
  assert.equal(itemsRepo.get(env.db, id).save_target, null);

  const routes = createSubscriptionRoutes({ runner: null });
  await assert.rejects(
    () => callRoute(routes, "POST", `/subscriptions/${sub}/placement/apply`, {
      db: env.db, form: { targets: JSON.stringify({ k1: "/a/../b" }) },
    }),
    (error) => error.code === "VALIDATION_ERROR" && error.status === 422,
  );
  assert.equal(itemsRepo.get(env.db, id).save_target, null);
});

// 7. subscription_item_action dirScopes root and trailing slash.
test("subscriptionItemAction expands root and trailing-slash dirScopes", async (t) => {
  const env = makeEnv(t, {});
  const sub = seedSub(env.db, env.account);
  const a = itemsRepo.upsert(env.db, sub, { remoteKey: "a", path: "/a.mkv", name: "a.mkv", size: 1, isDir: false });
  const b = itemsRepo.upsert(env.db, sub, { remoteKey: "b", path: "/d/b.mkv", name: "b.mkv", size: 1, isDir: false });
  itemsRepo.updateSave(env.db, a.id, { status: "saved", savedPath: "/dst/a.mkv" });
  itemsRepo.updateSave(env.db, b.id, { status: "saved", savedPath: "/dst/d/b.mkv" });

  const all = await env.tools.subscriptionItemAction({
    subscriptionId: sub, action: "download", dirScopes: ["/"], confirm: 1,
  });
  assert.equal(all.queued, 2);
  const onlyDir = await env.tools.subscriptionItemAction({
    subscriptionId: sub, action: "download", dirScopes: ["/d/"], confirm: 1,
  });
  assert.equal(onlyDir.queued, 1);
  assert.equal(onlyDir.requested, 1);
});

// 8. upload_local refuses a symlink under UPLOAD_ROOTS.
test("uploadLocal refuses a symlink inside the upload root", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "c-upload-symlink-"));
  const root = join(base, "root");
  mkdirSync(root, { recursive: true });
  const outside = join(base, "secret.txt");
  writeFileSync(outside, "secret");
  const link = join(root, "link.txt");
  symlinkSync(outside, link);
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const env = makeEnv(t, { uploadRoots: [root] });
  const before = env.calls.length;
  await assert.rejects(
    () => env.tools.uploadLocal({
      provider: "baidu", accountId: env.account, localPath: link, targetPath: "/dst/x", confirm: true,
    }),
    (error) => error.code === "UPLOAD_PATH_DENIED",
  );
  assert.equal(env.calls.length, before, "no adapter call for a symlink escape");
});

// 9. native_subscription_action feedback code should match action add.
test("native subscription add redirects with sub.native.on", async (t) => {
  const { db } = tempDb(t);
  const account = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "e" });
  const sub = seedSub(db, account);
  const calls = [];
  const registry = {
    can: () => true,
    get: () => ({ async call(method, path, body) { calls.push({ method, path, body }); return { ok: true }; } }),
  };
  const routes = createSubscriptionRoutes({});
  const add = await callRoute(routes, "POST", `/subscriptions/${sub}/native`, {
    db, form: { action: "add" },
    services: { registry, decryptCredential: () => "cred" },
  });
  assert.equal(add.code, 302);
  assert.equal(add.headers.location, `/subscriptions/${sub}?done=sub.native.on`);
  const cancel = await callRoute(routes, "POST", `/subscriptions/${sub}/native`, {
    db, form: { action: "cancel" },
    services: { registry, decryptCredential: () => "cred" },
  });
  assert.equal(cancel.headers.location, `/subscriptions/${sub}?done=sub.native.off`);
});

// 10. enabling a paused row through the web toggle arms next_run_at.
test("toggle re-arms next_run_at when enabling a paused subscription", async (t) => {
  const { db } = tempDb(t);
  const account = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "e" });
  const sub = subsRepo.create(db, {
    sourceProvider: "baidu", sourceAccountId: account, targetProvider: "baidu", targetAccountId: account,
    name: "paused", shareUrl: "https://pan.baidu.com/s/abc", targetDir: "/TV",
    transferMode: "native", cron: "0 3 * * *", enabled: false, status: "active", nextRunAt: null,
  });
  const routes = createSubscriptionRoutes({});
  const res = await callRoute(routes, "POST", `/subscriptions/${sub}/toggle`, { db });
  assert.equal(res.code, 302);
  const row = subsRepo.get(db, sub);
  assert.equal(row.enabled, 1);
  assert.ok(row.next_run_at > Date.now(), "enabled subscription gets a fresh next run");
});

// 11. import native applies dedupe_by_md5 and normalized target_dir.
test("native import keeps dedupe_by_md5 and normalizes target_dir", async (t) => {
  const { db, dir } = tempDb(t);
  providersRepo.upsert(db, {
    provider: "baidu", displayName: "百度",
    manifest: { capabilities: ["share.probe", "share.transfer", "own.download"] }, status: "ok",
  });
  const account = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "enc-baidu" });
  const registry = {
    can: () => true,
    get: () => ({
      async call(method, path, body) {
        if (path === "/v1/share/subscribe/list") {
          return { ok: true, items: [{ share_url: "https://pan.baidu.com/s/abc", title: "Show", pwd: "pw" }] };
        }
        return { ok: true };
      },
    }),
  };
  const routes = createSubscriptionRoutes({});
  const res = await callRoute(routes, "POST", "/subscriptions/import", {
    db,
    form: {
      source_account: String(account), target_account_id: String(account),
      target_dir: "/TV//show/", cron: "0 3 * * *", enabled: "on",
      download_enabled: "on", dedupe_by_md5: "on", picks: "abc",
    },
    services: { registry, decryptCredential: () => "cred" },
  });
  assert.equal(res.code, 302);
  const row = subsRepo.list(db)[0];
  assert.ok(row, "one subscription created");
  assert.equal(row.target_dir, "/TV/show");
  assert.equal(row.dedupe_by_md5, 1);
  assert.equal(row.download_enabled, 1);
  assert.equal(decryptText(deriveKeys(CONFIG.appSecret).cookieKey, row.pwd_enc), "pw");
});

// 12. scheduler must not re-arm a subscription the runner parked.
test("scheduler does not re-arm a subscription parked by the runner", async (t) => {
  const { db } = tempDb(t);
  const account = accountsRepo.create(db, { provider: "baidu", name: "src", credentialEnc: "e" });
  const sub = subsRepo.create(db, {
    sourceProvider: "baidu", sourceAccountId: account,
    targetProvider: "baidu", targetAccountId: account,
    name: "dead", shareUrl: "https://pan.baidu.com/s/dead", targetDir: "/TV",
    transferMode: "native", cron: "0 3 * * *", nextRunAt: 0,
  });
  const scheduler = createScheduler({
    db, log: () => {},
    runner: {
      async run() {
        subsRepo.update(db, sub, {
          status: "invalid", enabled: 0, status_reason: "分享失效", next_run_at: null,
        });
        return { runId: 1, error: "分享失效" };
      },
    },
  });
  await scheduler.tick();
  const row = subsRepo.get(db, sub);
  assert.equal(row.status, "invalid");
  assert.equal(row.enabled, 0);
  assert.equal(row.next_run_at, null, "a parked row keeps no next run");
});

// 13. account disable uses the right feedback code.
test("account disable redirects with account.update feedback", async (t) => {
  const { db } = tempDb(t);
  const account = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "e" });
  const routes = createAccountRoutes();
  const res = await callRoute(routes, "POST", `/accounts/${account}/disable`, { db });
  assert.equal(res.code, 302);
  assert.equal(res.headers.location, "/accounts?done=account.update");
});

// 14. manual check preserves disabled; failed check stamps last_checked_at.
test("account check preserves disabled and stamps last_checked_at on failure", async (t) => {
  const { db } = tempDb(t);
  const account = accountsRepo.create(db, {
    provider: "baidu", name: "main", credentialEnc: "enc-baidu", status: "disabled", lastCheckedAt: 123,
  });
  const calls = [];
  const registry = {
    get: () => ({ async call(...args) { calls.push(args); return { quota_total: 1, quota_used: 0 }; } }),
  };
  const routes = createAccountRoutes();
  const disabled = await callRoute(routes, "POST", `/api/v1/accounts/${account}/check`, {
    db, services: { registry, decryptCredential: () => "cred" },
  });
  assert.equal(disabled.code, 200);
  assert.equal(calls.length, 0, "a disabled account is never checked back to life");
  assert.equal(accountsRepo.get(db, account).status, "disabled");

  accountsRepo.setStatus(db, account, "ok");
  db.prepare("UPDATE accounts SET last_checked_at=123 WHERE id=?").run(account);
  const failing = createAccountRoutes();
  const dead = accountsRepo.create(db, { provider: "baidu", name: "dead", credentialEnc: "e", lastCheckedAt: 123 });
  const deadCalls = [];
  const deadRegistry = {
    get: () => ({ async call() { deadCalls.push(1); throw new HubError("AUTH_EXPIRED", "expired", 401); } }),
  };
  const res = await callRoute(failing, "POST", `/api/v1/accounts/${dead}/check`, {
    db, services: { registry: deadRegistry, decryptCredential: () => "cred" },
  });
  assert.equal(res.code, 502);
  const row = accountsRepo.get(db, dead);
  assert.equal(row.status, "auth_error");
  assert.ok(row.last_checked_at > 123, "failure still stamps last_checked_at");
  assert.equal(deadCalls.length, 1);

  // MCP checkAccount follows the same rule for a disabled row.
  const env = makeEnv(t, {});
  accountsRepo.setStatus(env.db, env.account, "disabled");
  const out = await env.tools.checkAccount({ id: env.account });
  assert.equal(out.status, "disabled");
  assert.equal(accountsRepo.get(env.db, env.account).status, "disabled");
});

// 15. QR JSON endpoint maps oversize/malformed bodies correctly.
test("QR JSON endpoint rejects oversized and malformed bodies", async (t) => {
  const { db } = tempDb(t);
  const routes = createAccountRoutes();
  const services = {
    registry: { can: () => true, get: () => ({ async call() { return { token: "x", image: "y" }; } }) },
  };
  const huge = Readable.from([Buffer.from(JSON.stringify({ pad: "x".repeat(9000) }))]);
  await assert.rejects(
    () => callRoute(routes, "POST", "/api/v1/accounts/qr", { db, services, readable: huge }),
    (error) => error instanceof HubError && error.code === "FIELD_TOO_LARGE" && error.status === 413,
  );
  const malformed = Readable.from([Buffer.from("{bad json")]);
  await assert.rejects(
    () => callRoute(routes, "POST", "/api/v1/accounts/qr", { db, services, readable: malformed }),
    (error) => error instanceof HubError && error.code === "VALIDATION_ERROR" && error.status === 400,
  );
});

// 16. share cancel uses the share.cancel feedback code.
test("cancelling a share redirects with share.cancel feedback", async (t) => {
  const { db, dir } = tempDb(t);
  const account = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "enc-baidu" });
  const registry = { can: () => true, get: () => ({ async call() { return { ok: true }; } }) };
  const routes = createFileRoutes({
    db, registry, config: CONFIG, uploadDir: dir, decryptCredential: () => "cred",
  });
  const res = await callRoute(routes, "POST", "/shares/cancel", {
    db, form: { provider: "baidu", account: String(account), share_id: "sh-1", confirm: "sh-1" },
    services: { registry, decryptCredential: () => "cred" },
  });
  assert.equal(res.code, 303);
  assert.match(res.headers.location, /done=share\.cancel/);
});

// 17. OAuth authorize errors keep state.
test("validateAuthorize returns state on error redirects", (t) => {
  const { db } = tempDb(t);
  const client = registerClient(db, {
    client_name: "C", redirect_uris: ["http://127.0.0.1:9/cb"],
    token_endpoint_auth_method: "none",
  });
  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: "http://127.0.0.1:9/cb",
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
    state: "st-1",
    scope: "mcp.unknown",
  });
  const out = validateAuthorize(db, params, { canonicalResource: "http://127.0.0.1:9/mcp" });
  assert.equal(out.error.code, "invalid_scope");
  assert.equal(out.redirectUri, "http://127.0.0.1:9/cb");
  assert.equal(out.state, "st-1", "state must ride along on error redirects");
});

// 18. downloads API supports provider/account/sub/state filters.
test("downloads API filters by provider, account, subscription and state", async (t) => {
  const { db } = tempDb(t);
  const a = accountsRepo.create(db, { provider: "baidu", name: "a", credentialEnc: "e" });
  const b = accountsRepo.create(db, { provider: "quark", name: "b", credentialEnc: "e" });
  const s1 = seedSub(db, a, { sourceProvider: "quark", targetProvider: "quark", sourceAccountId: b, targetAccountId: b, name: "qsub", targetDir: "/q" });
  const s2 = seedSub(db, a, { name: "bsub", targetDir: "/b" });
  const i1 = itemsRepo.upsert(db, s1, { remoteKey: "q1", path: "/q/1.mkv", name: "1.mkv", size: 1, isDir: false }).id;
  const i2 = itemsRepo.upsert(db, s2, { remoteKey: "b1", path: "/b/1.mkv", name: "1.mkv", size: 1, isDir: false }).id;
  downloadsRepo.create(db, { itemId: i1, provider: "quark", accountId: b, remotePath: "/q/1.mkv" });
  downloadsRepo.create(db, { itemId: i2, provider: "baidu", accountId: a, remotePath: "/b/1.mkv" });

  const routes = createDownloadRoutes();
  const filtered = await callRoute(routes, "GET", `/api/v1/downloads?provider=quark&account=${b}&sub=${s1}&state=queued`, { db });
  assert.equal(filtered.code, 200);
  const body = JSON.parse(filtered.body);
  assert.equal(body.downloads.length, 1);
  assert.equal(body.downloads[0].provider, "quark");
  const none = await callRoute(routes, "GET", `/api/v1/downloads?sub=${s2}&state=done`, { db });
  assert.equal(JSON.parse(none.body).downloads.length, 0);
});

// 19. dav-internal guards the credential root as move/copy destination and upload target.
test("dav internal refuses moving or uploading onto the credential root", async (t) => {
  const { db, dir } = tempDb(t, "c-dav-");
  const account = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "e" });
  const dataDir = join(dir, "data");
  const downloadRoot = join(dir, "downloads");
  const calls = [];
  const client = {
    async call(method, path, body) {
      calls.push({ method, path, body });
      if (path === "/v1/own/meta") return { ok: true, entries: [] };
      if (path === "/v1/own/list") return { ok: true, entries: [], has_more: false };
      if (path === "/v1/own/upload") return { ok: true, handle: "h1" };
      if (method === "GET" && path.startsWith("/v1/own/upload/")) return { ok: true, state: "done" };
      return { ok: true };
    },
  };
  const registry = { can: () => true, get: () => client };
  const config = {
    appSecret: SECRET, dataDir, downloadRoot, adapterUploadRoot: "/uploads",
    webdavInternalToken: "dav-token", webdavTransferTimeoutMs: 60_000,
  };
  const handler = createDavInternalHandler({
    db, config, registry, decryptCredential: () => "cred", logger: () => {},
    options: {},
  });
  // Use the handler's own spool directory.
  const spoolDir = join(dataDir, "tmp", "webdav");

  async function post(body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.headers = { "x-dav-token": "dav-token", "content-type": "application/json" };
    req.method = "POST";
    const res = fakeRes();
    await handler({ req, res });
    return { code: res.code, body: res.body ? JSON.parse(res.body) : null };
  }
  const cred = { username: "alice", provider: "baidu", accountId: account, root: "/TV" };

  const moved = await post({ op: "move", credential: cred, path: "/TV/e01.mkv", to: "/TV" });
  assert.equal(moved.code, 403);
  assert.equal(moved.body.error, "ROOT_PROTECTED");
  assert.equal(calls.some((c) => c.path === "/v1/own/rename"), false);

  const spool = "abcdef1234";
  mkdirSync(spoolDir, { recursive: true });
  writeFileSync(join(spoolDir, spool), "hello");
  const uploaded = await post({ op: "upload", credential: cred, spool });
  assert.equal(uploaded.code, 403);
  assert.equal(uploaded.body.error, "ROOT_PROTECTED");
  assert.equal(calls.some((c) => c.path === "/v1/own/upload"), false);
});

// 20. batch-wake in-flight count includes downloading rows.
test("countInFlightBySubscription counts downloading rows too", (t) => {
  const { db } = tempDb(t);
  const account = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "e" });
  const sub = seedSub(db, account);
  const item = itemsRepo.upsert(db, sub, { remoteKey: "k1", path: "/a.mkv", name: "a.mkv", size: 1, isDir: false }).id;
  const downloadId = downloadsRepo.create(db, { itemId: item, provider: "baidu", accountId: account, remotePath: "/a.mkv" });
  downloadsRepo.update(db, downloadId, { state: "downloading" });
  const counts = downloadsRepo.countInFlightBySubscription(db);
  assert.equal(counts.get(sub), 1);
});

// 21. provider check failure preserves display name and capabilities.
test("failed provider check preserves persisted manifest and display name", async (t) => {
  const { db } = tempDb(t);
  providersRepo.upsert(db, {
    provider: "baidu", displayName: "百度网盘",
    manifest: { capabilities: ["share.probe", "own.list"] }, status: "ok",
  });
  const env = makeEnv(t, { call: () => { throw new Error("boom"); } });
  // Check MCP path against a fresh row in env.db
  providersRepo.upsert(env.db, {
    provider: "baidu", displayName: "百度网盘",
    manifest: { capabilities: ["share.probe", "own.list"] }, status: "ok",
  });
  await assert.rejects(() => env.tools.checkProvider({ provider: "baidu" }));
  const mcpRow = providersRepo.get(env.db, "baidu");
  assert.equal(mcpRow.display_name, "百度网盘");
  assert.deepEqual(JSON.parse(mcpRow.manifest_json).capabilities, ["share.probe", "own.list"]);

  const registry = { get: () => ({ async manifest() { throw new Error("boom"); } }), can: () => true };
  const routes = createProviderRoutes();
  const res = await callRoute(routes, "POST", "/api/v1/providers/baidu/check", {
    db, services: { registry },
  });
  assert.equal(res.code, 502);
  const webRow = providersRepo.get(db, "baidu");
  assert.equal(webRow.display_name, "百度网盘");
  assert.deepEqual(JSON.parse(webRow.manifest_json).capabilities, ["share.probe", "own.list"]);
});

// 22. JSON array columns fail closed on valid-but-wrong-shape data.
test("user and oauth array columns treat wrong-shaped JSON as empty", (t) => {
  const { db } = tempDb(t);
  const userId = usersRepo.create(db, {
    username: "alice", displayName: "Alice", passwordHash: "h", allowedAccounts: [1], scopes: ["mcp.read"],
  });
  db.prepare("UPDATE users SET allowed_accounts_json=?, scopes_json=? WHERE id=?")
    .run('{"not":"array"}', '{"not":"array"}', userId);
  const user = usersRepo.get(db, userId);
  assert.deepEqual(user.allowedAccounts, []);
  assert.deepEqual(user.scopes, []);

  oauthRepo.clients.create(db, {
    clientId: "pc_shape", clientName: "Shape", redirectUris: ["https://ok.test/cb"],
    grantTypes: ["authorization_code"], tokenEndpointAuthMethod: "none",
  });
  db.prepare("UPDATE oauth_clients SET redirect_uris_json=?, grant_types_json=? WHERE client_id=?")
    .run('"https://evil.test/cb"', '"authorization_code"', "pc_shape");
  const client = oauthRepo.clients.byClientId(db, "pc_shape");
  assert.deepEqual(client.redirectUris, []);
  assert.deepEqual(client.grantTypes, []);
});
// 23. token-level window narrowing cannot silently change the effective timezone.
test("token window grants reject a timezone change that widens the window", async (t) => {
  const { db } = tempDb(t);
  const tokenId = oauthRepo.tokens.put(db, {
    tokenHash: "hash-c-window", prefix: "oa_c", kind: "access",
    clientId: "pc_c", familyId: "fam-c", scopes: ["mcp.read"], capabilities: null,
    window: { start: "09:00", end: "10:00" }, userId: 0, username: "admin",
    userRevision: 0, resource: "http://localhost/mcp", expiresAt: Date.now() + 3_600_000,
  });
  const routes = createOAuthAdminRoutes();
  const res = await callRoute(routes, "POST", `/oauth/tokens/${tokenId}/grants`, {
    db,
    form: {
      window_mode: "json",
      window_json: JSON.stringify({ tz: "UTC", start: "09:00", end: "10:00" }),
    },
  });
  assert.equal(res.code, 422);
  assert.deepEqual(oauthRepo.tokens.getById(db, tokenId).window, { start: "09:00", end: "10:00" });
});

// 24. MCP own-drive path tools validate remote paths before calling the adapter.
test("MCP file tools reject remote path traversal", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "c-mcp-paths-"));
  const root = join(base, "upload");
  mkdirSync(root, { recursive: true });
  const file = join(root, "x.bin");
  writeFileSync(file, "x");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = makeEnv(t, { uploadRoots: [root] });
  const sub = seedSub(env.db, env.account);
  const before = env.calls.length;
  await assert.rejects(
    () => env.tools.mkdir({ provider: "baidu", accountId: env.account, path: "/a/../b" }),
    (error) => error.code === "INVALID_PATH" && error.status === 422,
  );
  await assert.rejects(
    () => env.tools.uploadLocal({
      provider: "baidu", accountId: env.account, localPath: file, targetPath: "/a/../b", confirm: true,
    }),
    (error) => error.code === "INVALID_PATH" && error.status === 422,
  );
  await assert.rejects(
    () => env.tools.transferShareItems({
      subscriptionId: sub, remoteKeys: ["k1"], targetDir: "/a/../b", confirm: "k1",
    }),
    (error) => error.code === "VALIDATION_ERROR" && error.status === 422,
  );
  assert.equal(env.calls.length, before, "no adapter call for invalid paths");
});

// 25. redaction covers prefixed token keys and OAuth token prefixes.
test("redact masks access_token, client_secret and OAuth token values", () => {
  const json = redact('{"access_token":"oa_secretvalue12345","client_secret":"cs_abcdefghijk"}');
  assert.ok(!json.includes("oa_secretvalue12345"));
  assert.ok(!json.includes("cs_abcdefghijk"));
  assert.ok(!redact("raw oa_abcdefghij12345 token").includes("oa_abcdefghij12345"));
  assert.equal(redact({ access_token: "oa_secretvalue12345" }).access_token, "[REDACTED]");
  assert.equal(redact({ client_secret: "cs_abcdefghijk" }).client_secret, "[REDACTED]");
});

// 26. runs API honours the documented sub/status filters.
test("runs API filters by subscription and status", async (t) => {
  const { db } = tempDb(t);
  const account = accountsRepo.create(db, { provider: "baidu", name: "a", credentialEnc: "e" });
  const s1 = seedSub(db, account, { name: "one" });
  const s2 = seedSub(db, account, { name: "two" });
  const r1 = runsRepo.create(db, s1, "cron"); runsRepo.finish(db, r1, "ok", {});
  const r2 = runsRepo.create(db, s2, "cron"); runsRepo.finish(db, r2, "failed", {});
  const { createRunRoutes } = await import("../../src/web/routes/runs.mjs");
  const routes = createRunRoutes();
  const bySub = await callRoute(routes, "GET", `/api/v1/runs?sub=${s2}`, { db });
  assert.deepEqual(JSON.parse(bySub.body).runs.map((r) => r.id), [r2]);
  const byStatus = await callRoute(routes, "GET", "/api/v1/runs?status=ok", { db });
  assert.deepEqual(JSON.parse(byStatus.body).runs.map((r) => r.id), [r1]);
});

// 27. MCP subscription views expose tags and update returns the new tags.
test("subscription views expose tags", (t) => {
  const env = makeEnv(t, {});
  const out = env.tools.createSubscription({
    sourceProvider: "baidu", sourceAccountId: env.account,
    targetProvider: "baidu", targetAccountId: env.account,
    name: "show", shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/dst/show", transferMode: "native", cron: "0 3 * * *", tags: ["杂志"],
  });
  assert.deepEqual(out.tags, ["杂志"]);
  assert.deepEqual(env.tools.getSubscription({ id: out.id }).tags, ["杂志"]);
  const updated = env.tools.updateSubscription({ id: out.id, tags: ["视频", "4K"] });
  assert.deepEqual(updated.tags, ["视频", "4K"]);
  assert.deepEqual(env.tools.listSubscriptions()[0].tags, ["视频", "4K"]);
});

// 28. logout accepts the documented x-csrf-token header.
test("logout accepts x-csrf-token header as well as the form field", async (t) => {
  const { db } = tempDb(t);
  db.prepare("INSERT INTO settings(key,value) VALUES('admin_password',?)").run(hashPassword("pw-logout"));
  const app = createServer({ config: { ...CONFIG, port: 0 }, db, services: { routes: [] } });
  const server = await listenFetchable(app);
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/login`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: "admin", password: "pw-logout" }),
  });
  assert.equal(login.status, 302);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const rawCookie = cookie.split("=")[1];
  const payload = JSON.parse(Buffer.from(rawCookie.split(".")[0], "base64url").toString("utf8"));
  const token = csrfFor(CONFIG, { sid: payload.sid });
  const logout = await fetch(`${base}/logout`, {
    method: "POST", redirect: "manual",
    headers: { cookie, "x-csrf-token": token },
  });
  assert.equal(logout.status, 302);
  assert.equal(logout.headers.get("location"), "/login");
  const after = await fetch(`${base}/`, { headers: { cookie }, redirect: "manual" });
  assert.equal(after.status, 302);
  assert.equal(after.headers.get("location"), "/login");
});

// 29. malformed percent-encoding in path segments is a client error, not a 500.
test("malformed percent-encoded session and QR tokens do not crash", async (t) => {
  const { db } = tempDb(t);
  const sessionRoutes = createSessionRoutes();
  await assert.rejects(
    () => callRoute(sessionRoutes, "POST", "/sessions/%E0%A4%A/revoke", { db }),
    (error) => error.code === "NOT_FOUND" && error.status === 404,
  );
  sessionsRepo.create(db, {
    sidHash: "hash-c-session", subject: "admin", revision: 0, userAgent: "x", expiresAt: Date.now() + 60_000,
  });
  const revoked = await callRoute(sessionRoutes, "POST", "/sessions/revoke", {
    db, form: { sid: "", sid_hash: "hash-c-session" },
  });
  assert.equal(revoked.code, 302);
  assert.ok(sessionsRepo.find(db, "hash-c-session").revoked_at > 0);

  const accountRoutes = createAccountRoutes();
  const res = await callRoute(accountRoutes, "GET", "/api/v1/accounts/qr/%E0%A4%A", { db });
  assert.equal(res.code, 400);
  assert.equal(JSON.parse(res.body).status, "invalid");
});
