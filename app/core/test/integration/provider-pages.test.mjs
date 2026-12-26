import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as providersRepo from "../../src/db/repositories/providers.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import * as subsRepo from "../../src/db/repositories/subscriptions.mjs";
import * as itemsRepo from "../../src/db/repositories/items.mjs";
import * as downloadsRepo from "../../src/db/repositories/downloads.mjs";
import * as relaysRepo from "../../src/db/repositories/relays.mjs";
import * as runsRepo from "../../src/db/repositories/runs.mjs";
import * as runItemsRepo from "../../src/db/repositories/run-items.mjs";
import * as tokensRepo from "../../src/db/repositories/tokens.mjs";
import { deriveKeys, decryptText, encryptText, hashPassword, hashToken } from "../../src/auth/crypto.mjs";
import { createServer } from "../../src/web/server.mjs";
import { createProviderRoutes } from "../../src/web/routes/providers.mjs";
import { createAccountRoutes } from "../../src/web/routes/accounts.mjs";
import { createSubscriptionRoutes } from "../../src/web/routes/subscriptions.mjs";
import { createDownloadRoutes } from "../../src/web/routes/downloads.mjs";
import { createRelayRoutes } from "../../src/web/routes/relays.mjs";
import { createRunRoutes } from "../../src/web/routes/runs.mjs";
import { createTokenRoutes } from "../../src/web/routes/tokens.mjs";
import { dashboardData } from "../../src/web/views/dashboard.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const PASSWORD = "pw";
const SECRET = "x".repeat(40);
const config = { appSecret: SECRET, sessionTtlMs: 3600_000, port: 0 };
const COOKIE_KEY = deriveKeys(SECRET).cookieKey;

function htmlToken(html) {
  return html.match(/name="csrf" value="([^"]+)"/)?.[1];
}

function fakeRegistry(check = async () => ({ quota_total: 1000, quota_used: 250 }), {
  can = () => true,
} = {}) {
  const checks = [];
  const calls = [];
  return {
    checks,
    calls,
    get: (provider) => ({
      provider,
      async call(method, path, body) {
        calls.push({ provider, method, path, body });
        if (/^\/v1\/own\/(?:download|upload)\/[^/]+\/cancel$/.test(path)) return { ok: true };
        if (path === "/v1/manifest") {
          return { ok: true, provider, display_name: provider, capabilities: ["own.list", "own.download"] };
        }
        if (path !== "/v1/account/check") throw new Error(`unexpected adapter call ${path}`);
        checks.push({ provider, method, body });
        return check(provider, body);
      },
    }),
    can,
    list: () => [],
  };
}

async function harness(t, {
  registry = fakeRegistry(),
  runner = { run: async () => ({ runId: 0 }) },
  decryptCredential = (enc) => `decrypted:${enc}`,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "provider-pages-"));
  const opened = openDb({ path: join(dir, "hub.db") });
  settings.set(opened.db, "admin_password", hashPassword(PASSWORD));

  const routes = [
    ...createProviderRoutes(),
    ...createAccountRoutes({ config }),
    ...createSubscriptionRoutes({ runner }),
    ...createDownloadRoutes(),
    ...createRelayRoutes(),
    ...createRunRoutes(),
    ...createTokenRoutes(),
  ];
  const app = createServer({
    config,
    db: opened.db,
    services: { routes, registry, runner, dashboard: dashboardData, decryptCredential },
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
  assert.equal(login.status, 302, "login succeeds");
  const cookie = login.headers.get("set-cookie").split(";")[0];

  let sessionCsrf = null;
  async function token() {
    if (sessionCsrf) return sessionCsrf;
    const page = await fetch(`${base}/accounts`, { headers: { cookie } });
    sessionCsrf = htmlToken(await page.text());
    assert.ok(sessionCsrf, "pages expose a csrf token");
    return sessionCsrf;
  }

  function get(path) {
    return fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
  }

  function post(path, fields) {
    return fetch(`${base}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    });
  }

  return { base, cookie, db: opened.db, token, get, post, registry, runner };
}

function seedProviders(db, list = [
  { provider: "baidu", displayName: "百度网盘", capabilities: ["share.probe", "share.transfer", "own.download"] },
  { provider: "quark", displayName: "夸克网盘", capabilities: ["own.upload", "own.mkdir"] },
]) {
  for (const item of list) {
    providersRepo.upsert(db, {
      provider: item.provider,
      displayName: item.displayName,
      manifest: { provider: item.provider, display_name: item.displayName, capabilities: item.capabilities },
      status: "ok",
      lastSeenAt: 1_700_000_000_000,
      error: null,
    });
  }
}

function seedAccounts(db) {
  seedProviders(db);
  const main = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "enc-baidu" });
  const backup = accountsRepo.create(db, { provider: "quark", name: "backup", credentialEnc: "enc-quark" });
  return { main, backup };
}

function subscriptionForm(csrf, overrides = {}) {
  return {
    csrf,
    source_provider: "baidu",
    source_account_id: "1",
    target_provider: "baidu",
    target_account_id: "1",
    name: "show",
    share_url: "https://pan.baidu.com/s/abc",
    pwd: "",
    target_dir: "/TV/show",
    source_save_dir: "",
    transfer_mode: "native",
    keep_source_copy: "",
    download_enabled: "on",
    cron: "0 3 * * *",
    ...overrides,
  };
}

// The page also carries the same words in hints and labels; only the rendered
// field error proves the specific rule fired.
function assertFieldError(html, message) {
  const line = `<p class="field-error" role="alert">${message}</p>`;
  assert.ok(html.includes(line), `expected field error ${JSON.stringify(message)}`);
}

test("providers page and API expose display names, status and capabilities", async (t) => {
  const h = await harness(t);
  seedProviders(h.db);

  const page = await h.get("/providers");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /百度网盘/);
  assert.match(html, /夸克网盘/);
  assert.match(html, /share\.probe/);
  assert.match(html, /own\.upload/);
  assert.match(html, /在线/);

  const api = await h.get("/api/v1/providers");
  assert.equal(api.status, 200);
  const data = await api.json();
  assert.equal(data.providers.length, 2);
  const baidu = data.providers.find((row) => row.provider === "baidu");
  assert.equal(baidu.displayName, "百度网盘");
  assert.equal(baidu.status, "ok");
  assert.equal(baidu.lastSeenAt, 1_700_000_000_000);
  assert.equal(baidu.error, null);
  assert.deepEqual(baidu.capabilities, ["share.probe", "share.transfer", "own.download"]);
});

test("account creation checks the adapter, encrypts the cookie and never echoes it", async (t) => {
  const registry = fakeRegistry(() => ({ quota_total: 2000, quota_used: 500 }));
  const h = await harness(t, { registry });
  seedProviders(h.db);
  const csrf = await h.token();

  const res = await h.post("/accounts", {
    csrf, provider: "baidu", name: "main", cookie: "BDUSS=super-secret-cookie",
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/accounts?done=account.create");

  const rows = accountsRepo.list(h.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, "baidu");
  assert.equal(rows[0].name, "main");
  assert.notEqual(rows[0].credential_enc, "BDUSS=super-secret-cookie");
  assert.ok(!rows[0].credential_enc.includes("super-secret"));
  assert.equal(decryptText(COOKIE_KEY, rows[0].credential_enc), "BDUSS=super-secret-cookie");
  assert.equal(rows[0].quota_total, 2000);
  assert.equal(rows[0].quota_used, 500);
  assert.equal(registry.checks.length, 1);
  assert.equal(registry.checks[0].body.credential, "BDUSS=super-secret-cookie");

  const page = await h.get("/accounts");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /main/);
  assert.ok(!html.includes("super-secret-cookie"), "the raw cookie never reaches the page");
});

test("an expired credential maps to authored copy and creates no account", async (t) => {
  const registry = fakeRegistry(() => {
    throw Object.assign(new Error("expired"), { code: "AUTH_EXPIRED" });
  });
  const h = await harness(t, { registry });
  seedProviders(h.db);
  const csrf = await h.token();

  const res = await h.post("/accounts", { csrf, provider: "baidu", name: "main", cookie: "bad" });
  assert.equal(res.status, 422);
  const html = await res.text();
  assert.match(html, /凭据无效或已过期/);
  assert.match(html, /role="alert"/);
  assert.equal(accountsRepo.list(h.db).length, 0);
  assert.ok(!html.includes('value="bad"'), "the submitted cookie is not echoed back");
});

test("account creation rejects rate limits, unknown providers and duplicate names", async (t) => {
  const limited = fakeRegistry(() => {
    throw Object.assign(new Error("slow down"), { code: "RATE_LIMITED" });
  });
  const h = await harness(t, { registry: limited });
  const { main } = seedAccounts(h.db);
  const csrf = await h.token();

  const rateLimited = await h.post("/accounts", {
    csrf, provider: "baidu", name: "second", cookie: "BDUSS=rate",
  });
  assert.equal(rateLimited.status, 422);
  assert.match(await rateLimited.text(), /网盘接口限流，请稍后重试/);
  assert.equal(accountsRepo.list(h.db).length, 2, "a rate-limited check writes nothing");

  const unknown = await h.post("/accounts", {
    csrf, provider: "nope", name: "x", cookie: "BDUSS=x",
  });
  assert.equal(unknown.status, 422);
  assert.match(await unknown.text(), /该服务商尚未上线/);
  assert.equal(limited.checks.length, 1, "an unknown provider never reaches the adapter");

  const duplicate = await h.post("/accounts", {
    csrf, provider: "baidu", name: "main", cookie: "BDUSS=dup",
  });
  assert.equal(duplicate.status, 422);
  assert.match(await duplicate.text(), /同名账号已存在。/);
  assert.equal(limited.checks.length, 1, "a duplicate name is rejected before the check");
  assert.equal(accountsRepo.get(h.db, main).name, "main");
});

test("a failed cookie update leaves the stored ciphertext and status untouched", async (t) => {
  const registry = fakeRegistry(() => {
    throw Object.assign(new Error("expired"), { code: "AUTH_EXPIRED" });
  });
  const h = await harness(t, { registry });
  const { main } = seedAccounts(h.db);
  const before = accountsRepo.get(h.db, main);
  const csrf = await h.token();

  const res = await h.post(`/accounts/${main}/cookie`, { csrf, cookie: "BDUSS=bad" });
  assert.equal(res.status, 422);
  const html = await res.text();
  assert.match(html, /凭据无效或已过期/);
  assert.ok(!html.includes("BDUSS=bad"), "the rejected cookie is not echoed");

  const after = accountsRepo.get(h.db, main);
  assert.equal(after.credential_enc, before.credential_enc, "the old ciphertext is kept");
  assert.equal(after.status, before.status);
});

test("account cookie update can be re-checked, and the disable toggle flips status", async (t) => {
  const registry = fakeRegistry(() => ({ quota_total: 4000, quota_used: 1000 }));
  const h = await harness(t, { registry });
  const { main } = seedAccounts(h.db);
  const csrf = await h.token();

  const update = await h.post(`/accounts/${main}/cookie`, { csrf, cookie: "BDUSS=new-cookie" });
  assert.equal(update.status, 302);
  let row = accountsRepo.get(h.db, main);
  assert.equal(decryptText(COOKIE_KEY, row.credential_enc), "BDUSS=new-cookie");
  assert.equal(row.quota_total, 4000);

  const disable = await h.post(`/accounts/${main}/disable`, { csrf });
  assert.equal(disable.status, 302);
  row = accountsRepo.get(h.db, main);
  assert.equal(row.status, "disabled");

  await h.post(`/accounts/${main}/disable`, { csrf });
  assert.equal(accountsRepo.get(h.db, main).status, "ok");
});

test("native subscription creates a scheduled row and the list shows source and target", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrf = await h.token();

  const res = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_account_id: String(main),
    pwd: "abcd",
  }));
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location"), /^\/subscriptions\?done=sub\.(create|delete|pause|resume)$/);

  const [row] = subsRepo.list(h.db);
  assert.equal(row.transfer_mode, "native");
  assert.equal(row.status, "active");
  assert.ok(row.next_run_at > Date.now(), "next_run_at is scheduled in the future");
  assert.equal(decryptText(COOKIE_KEY, row.pwd_enc), "abcd");

  const page = await h.get("/subscriptions");
  const html = await page.text();
  assert.match(html, /百度网盘/);
  assert.match(html, /main/);
  assert.match(html, /原生/);
  assert.match(html, /→/);

  // The list drawer shows the share with its code -- link + ?pwd= and the code
  // alone with a copy button -- exactly like the subscription's own page. It used
  // to say 「无提取码」 for every row because the list route never passed pwd.
  const decrypted = `decrypted:${row.pwd_enc}`;
  assert.ok(
    html.includes(`${row.share_url}?pwd=${encodeURIComponent(decrypted)}`),
    "the list drawer carries the share link with its extraction code",
  );
  assert.ok(
    html.includes(`data-copy-text="${decrypted}"`),
    "the extraction code is shown on its own so it can be copied alone",
  );
  assert.ok(!html.includes("无提取码"), "a link with a code is not announced as having none");
});

test("relay subscription stores its mode and requires a source save dir", async (t) => {
  const h = await harness(t);
  const { main, backup } = seedAccounts(h.db);
  const csrf = await h.token();

  const ok = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_provider: "quark",
    target_account_id: String(backup),
    transfer_mode: "relay",
    source_save_dir: "/save",
  }));
  assert.equal(ok.status, 302);

  let [row] = subsRepo.list(h.db);
  assert.equal(row.transfer_mode, "relay");
  assert.equal(row.source_save_dir, "/save");

  const missing = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_provider: "quark",
    target_account_id: String(backup),
    transfer_mode: "relay",
    source_save_dir: "",
    name: "missing-dir",
  }));
  assert.equal(missing.status, 422);
  assertFieldError(await missing.text(), "跨服务商或跨账号需要填写以 / 开头的暂存目录。");
  assert.equal(subsRepo.list(h.db).length, 1, "no row is written on validation failure");
});

test("subscription save rejects an unhealthy provider with a field error", async (t) => {
  const h = await harness(t);
  const { main, backup } = seedAccounts(h.db);
  providersRepo.upsert(h.db, {
    provider: "quark",
    displayName: "夸克网盘",
    manifest: { capabilities: ["own.upload", "own.mkdir"] },
    status: "down",
    error: "adapter unreachable",
  });
  const csrf = await h.token();

  const res = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_provider: "quark",
    target_account_id: String(backup),
    transfer_mode: "relay",
    source_save_dir: "/relay",
    name: "down-target",
  }));
  assert.equal(res.status, 422);
  assertFieldError(await res.text(), "目标服务商夸克网盘当前不可用（down），请先在服务商页恢复。");
  assert.equal(subsRepo.list(h.db).length, 0);
});

test("subscription save names a missing capability at create time", async (t) => {
  const registry = fakeRegistry(undefined, {
    can: (provider, capability) => !(provider === "quark" && capability === "own.upload"),
  });
  const h = await harness(t, { registry });
  const { main, backup } = seedAccounts(h.db);
  const csrf = await h.token();

  const res = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_provider: "quark",
    target_account_id: String(backup),
    transfer_mode: "relay",
    source_save_dir: "/relay",
    name: "no-upload",
  }));
  assert.equal(res.status, 422);
  assertFieldError(await res.text(), "目标服务商夸克网盘缺少能力：own.upload。");
  assert.equal(subsRepo.list(h.db).length, 0);

  // The same form passes once every required relay capability exists.
  const okRegistry = fakeRegistry();
  const ok = await harness(t, { registry: okRegistry });
  const okAccounts = seedAccounts(ok.db);
  const okCsrf = await ok.token();
  const passed = await ok.post("/subscriptions", subscriptionForm(okCsrf, {
    source_account_id: String(okAccounts.main),
    target_provider: "quark",
    target_account_id: String(okAccounts.backup),
    transfer_mode: "relay",
    source_save_dir: "/relay",
    name: "all-caps",
  }));
  assert.equal(passed.status, 302);
  assert.equal(subsRepo.list(ok.db).length, 1);
});

test("retrying an in-flight download or upload cancels the live adapter handle first", async (t) => {
  const h = await harness(t);
  const { main, backup } = seedAccounts(h.db);
  const subId = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "quark",
    targetAccountId: backup,
    name: "relay-show",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/TV",
    sourceSaveDir: "/save",
    transferMode: "relay",
    cron: "0 3 * * *",
  });
  const { id: downloadItem } = itemsRepo.upsert(h.db, subId, {
    remoteKey: "d1", path: "/save/d1.mkv", name: "d1.mkv", size: 10,
  });
  const downloadId = downloadsRepo.create(h.db, {
    itemId: downloadItem, provider: "baidu", accountId: main, remotePath: "/save/d1.mkv",
  });
  downloadsRepo.update(h.db, downloadId, { state: "downloading", handle: "dl-1" });
  itemsRepo.setDownload(h.db, downloadItem, "downloading");

  const { id: relayItem } = itemsRepo.upsert(h.db, subId, {
    remoteKey: "r1", path: "/save/r1.mkv", name: "r1.mkv", size: 10,
  });
  itemsRepo.updateRelay(h.db, relayItem, "queued", "/save/r1.mkv");
  const relayId = relaysRepo.create(h.db, {
    itemId: relayItem,
    subscriptionId: subId,
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "quark",
    targetAccountId: backup,
    sourcePath: "/save/r1.mkv",
    targetPath: "/TV/r1.mkv",
    stagingPath: "/downloads/.relay/1/r1.mkv",
  });
  relaysRepo.update(h.db, relayId, { state: "uploading", handle: "up-1" });

  const csrf = await h.token();

  const downloadRetry = await h.post(`/api/v1/downloads/${downloadId}/retry`, { csrf });
  assert.equal(downloadRetry.status, 200);
  const downloadCancel = h.registry.calls.find(
    (call) => call.path === "/v1/own/download/dl-1/cancel",
  );
  assert.ok(downloadCancel, "the download phase is canceled on its own provider");
  assert.equal(downloadCancel.provider, "baidu");
  assert.equal(downloadCancel.body.credential, "decrypted:enc-baidu");
  assert.equal(downloadsRepo.get(h.db, downloadId).state, "queued");
  assert.equal(itemsRepo.get(h.db, downloadItem).download_status, "queued");

  const relayRetry = await h.post(`/api/v1/relays/${relayId}/retry`, { csrf });
  assert.equal(relayRetry.status, 200);
  const relayCancel = h.registry.calls.find(
    (call) => call.path === "/v1/own/upload/up-1/cancel",
  );
  assert.ok(relayCancel, "the upload phase is canceled on the target");
  assert.equal(relayCancel.provider, "quark");
  assert.equal(relayCancel.body.credential, "decrypted:enc-quark");
  assert.equal(relaysRepo.get(h.db, relayId).state, "queued");
  const item = itemsRepo.get(h.db, relayItem);
  assert.equal(item.save_status, "pending");
  assert.equal(item.relay_status, "queued");
});

test("a finished download refuses retry and cancel with 409", async (t) => {
  const h = await harness(t);
  const { main, backup } = seedAccounts(h.db);
  const subId = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "quark",
    targetAccountId: backup,
    name: "terminal-dl",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/TV",
    sourceSaveDir: "/save",
    transferMode: "relay",
    cron: "0 3 * * *",
  });
  const { id: itemId } = itemsRepo.upsert(h.db, subId, {
    remoteKey: "d1", path: "/save/d1.mkv", name: "d1.mkv", size: 10,
  });
  const downloadId = downloadsRepo.create(h.db, {
    itemId, provider: "baidu", accountId: main, remotePath: "/save/d1.mkv",
  });
  downloadsRepo.update(h.db, downloadId, { state: "done" });
  itemsRepo.setDownload(h.db, itemId, "done");
  const csrf = await h.token();

  for (const [surface, path] of [
    ["html", `/downloads/${downloadId}/retry`],
    ["html", `/downloads/${downloadId}/cancel`],
    ["json", `/api/v1/downloads/${downloadId}/retry`],
    ["json", `/api/v1/downloads/${downloadId}/cancel`],
  ]) {
    const res = await h.post(path, { csrf });
    assert.equal(res.status, 409, `${surface} ${path}`);
    const body = await res.json();
    assert.equal(body.error, "TERMINAL_STATE");
    assert.match(body.message, /已结束/);
  }
  assert.equal(downloadsRepo.get(h.db, downloadId).state, "done", "the row is untouched");
  assert.equal(itemsRepo.get(h.db, itemId).download_status, "done", "the item is untouched");
});

test("an uploaded relay refuses retry and cancel and keeps the item saved", async (t) => {
  const h = await harness(t);
  const { main, backup } = seedAccounts(h.db);
  const subId = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "quark",
    targetAccountId: backup,
    name: "terminal-relay",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/TV",
    sourceSaveDir: "/save",
    transferMode: "relay",
    cron: "0 3 * * *",
  });
  const { id: itemId } = itemsRepo.upsert(h.db, subId, {
    remoteKey: "r1", path: "/save/r1.mkv", name: "r1.mkv", size: 10,
  });
  itemsRepo.updateSave(h.db, itemId, { status: "saved", savedPath: "/TV/r1.mkv" });
  itemsRepo.updateRelay(h.db, itemId, "done", "/save/r1.mkv");
  const relayId = relaysRepo.create(h.db, {
    itemId,
    subscriptionId: subId,
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "quark",
    targetAccountId: backup,
    sourcePath: "/save/r1.mkv",
    targetPath: "/TV/r1.mkv",
    stagingPath: "/downloads/.relay/1/r1.mkv",
  });
  relaysRepo.update(h.db, relayId, { state: "uploaded" });
  const csrf = await h.token();

  for (const path of [
    `/relays/${relayId}/retry`,
    `/relays/${relayId}/cancel`,
    `/api/v1/relays/${relayId}/retry`,
    `/api/v1/relays/${relayId}/cancel`,
  ]) {
    const res = await h.post(path, { csrf });
    assert.equal(res.status, 409, path);
    assert.equal((await res.json()).error, "TERMINAL_STATE");
  }
  assert.equal(relaysRepo.get(h.db, relayId).state, "uploaded");
  const item = itemsRepo.get(h.db, itemId);
  assert.equal(item.save_status, "saved", "a saved item is never flipped to canceled/skipped");
  assert.equal(item.relay_status, "done");
});

test("web account and subscription mutations write one audit row each", async (t) => {
  const h = await harness(t);
  const { main, backup } = seedAccounts(h.db);
  const csrf = await h.token();

  await h.post("/accounts", {
    csrf, provider: "baidu", name: "second", cookie: "BDUSS=super-secret-cookie",
  });
  const second = accountsRepo.list(h.db).find((row) => row.name === "second");
  assert.ok(second);
  await h.post(`/accounts/${second.id}/cookie`, { csrf, cookie: "BDUSS=new-secret" });
  await h.post(`/accounts/${second.id}/disable`, { csrf });

  await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_provider: "quark",
    target_account_id: String(backup),
    transfer_mode: "relay",
    source_save_dir: "/relay",
    pwd: "share-secret",
    name: "audited",
  }));
  const [subscription] = subsRepo.list(h.db);
  await h.post(`/subscriptions/${subscription.id}`, subscriptionForm(csrf, {
    source_account_id: String(main),
    target_provider: "quark",
    target_account_id: String(backup),
    transfer_mode: "relay",
    source_save_dir: "/relay-2",
    name: "audited-2",
  }));
  await h.post(`/subscriptions/${subscription.id}/run`, { csrf });
  await h.post(`/subscriptions/${subscription.id}/delete`, { csrf, confirm: "1" });

  const rows = h.db.prepare("SELECT actor,action,payload_json FROM audit_log ORDER BY id").all();
  assert.deepEqual(rows.map((row) => row.action), [
    "create_account",
    "update_account_cookie",
    "toggle_account_status",
    "create_subscription",
    "update_subscription",
    "run_subscription_now",
    "delete_subscription",
  ]);
  for (const row of rows) {
    assert.equal(row.actor, "admin", `${row.action} records the signed-in actor`);
    assert.ok(!row.payload_json.includes("super-secret-cookie"));
    assert.ok(!row.payload_json.includes("new-secret"));
    assert.ok(!row.payload_json.includes("share-secret"));
  }
  const created = JSON.parse(rows[0].payload_json);
  assert.deepEqual(created, { id: second.id, provider: "baidu", name: "second" });
  const createdSubscription = JSON.parse(rows[3].payload_json);
  assert.equal(createdSubscription.id, subscription.id);
  assert.equal(createdSubscription.name, "audited");
  assert.equal(createdSubscription.transferMode, "relay");
});

test("auto mode across providers requires a relay dir, exactly like explicit relay", async (t) => {
  const h = await harness(t);
  const { main, backup } = seedAccounts(h.db);
  const csrf = await h.token();

  const missing = await h.post("/subscriptions", subscriptionForm(csrf, {
    transfer_mode: "auto",
    target_provider: "quark",
    target_account_id: String(backup),
    source_save_dir: "",
    name: "auto-cross",
  }));
  assert.equal(missing.status, 422);
  assertFieldError(await missing.text(), "跨服务商或跨账号需要填写以 / 开头的暂存目录。");
  assert.equal(subsRepo.list(h.db).length, 0);

  const ok = await h.post("/subscriptions", subscriptionForm(csrf, {
    transfer_mode: "auto",
    target_provider: "quark",
    target_account_id: String(backup),
    source_save_dir: "/relay",
    name: "auto-cross",
  }));
  assert.equal(ok.status, 302);
  const [row] = subsRepo.list(h.db);
  assert.equal(row.transfer_mode, "auto");
  assert.equal(row.source_save_dir, "/relay");
});

test("subscription directories reject traversal, backslashes and control characters", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrf = await h.token();

  const cases = [
    ["target_dir", "/TV/../etc", "保存目录不能包含 &quot;..&quot;。"],
    ["target_dir", "/TV\\show", "保存目录不能包含反斜杠。"],
    ["target_dir", "/TV\u0001show", "保存目录包含控制字符。"],
    ["source_save_dir", "/save/../etc", "暂存目录不能包含 &quot;..&quot;。"],
    ["source_save_dir", "/save\\show", "暂存目录不能包含反斜杠。"],
    ["source_save_dir", "/save\u0001show", "暂存目录包含控制字符。"],
  ];
  for (const [field, value, message] of cases) {
    const res = await h.post("/subscriptions", subscriptionForm(csrf, {
      target_account_id: String(main),
      [field]: value,
      name: `bad-${field}-${value.length}`,
    }));
    assert.equal(res.status, 422, `${field}=${JSON.stringify(value)}`);
    assertFieldError(await res.text(), message);
  }
  assert.equal(subsRepo.list(h.db).length, 0);

  // The same rules pass a normal absolute path (and normalise it).
  const ok = await h.post("/subscriptions", subscriptionForm(csrf, {
    target_account_id: String(main),
    target_dir: "/TV/show/",
    name: "clean",
  }));
  assert.equal(ok.status, 302);
  assert.equal(subsRepo.list(h.db)[0].target_dir, "/TV/show");
});

test("web form values are trimmed before validation and storage", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrf = await h.token();

  const res = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_account_id: String(main),
    name: "  show  ",
    target_dir: " /TV/show ",
    cron: " 15 4 * * * ",
  }));
  assert.equal(res.status, 302, "a padded path and cron are still valid input");

  const [row] = subsRepo.list(h.db);
  assert.equal(row.name, "show");
  assert.equal(row.target_dir, "/TV/show");
  assert.equal(row.cron, "15 4 * * *");
  assert.ok(row.next_run_at > Date.now(), "the trimmed cron is scheduled");
});

test("subscription validation rejects native across providers, bad paths and bad cron", async (t) => {
  const h = await harness(t);
  const { main, backup } = seedAccounts(h.db);
  const csrf = await h.token();

  const native = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_provider: "quark",
    target_account_id: String(backup),
    transfer_mode: "native",
    name: "cross",
  }));
  assert.equal(native.status, 422);
  assertFieldError(
    await native.text(),
    "原生转存要求源与目标使用同一服务商、同一账号。跨盘或跨账号请选择中转或自动。",
  );

  const badPath = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_account_id: String(main),
    target_dir: "TV/show",
    name: "bad-path",
  }));
  assert.equal(badPath.status, 422);
  assertFieldError(await badPath.text(), "保存目录必须以 / 开头。");

  const badCron = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_account_id: String(main),
    cron: "not a cron",
    name: "bad-cron",
  }));
  assert.equal(badCron.status, 422);
  assertFieldError(await badCron.text(), "Cron 表达式无效，请使用 5 段格式，例如 0 3 * * *。");

  const mismatch = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_provider: "quark",
    source_account_id: String(main),
    target_provider: "baidu",
    target_account_id: String(main),
    name: "mismatch",
  }));
  assert.equal(mismatch.status, 422);
  assertFieldError(await mismatch.text(), "源账号不属于所选服务商。");

  const noCsrfFields = subscriptionForm(csrf, { name: "no-csrf" });
  delete noCsrfFields.csrf;
  const noCsrf = await h.post("/subscriptions", noCsrfFields);
  assert.equal(noCsrf.status, 403);
  assert.equal(subsRepo.list(h.db).length, 0);
});

test("editing a parked subscription restores active status and reschedules it", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const id = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "baidu",
    targetAccountId: main,
    name: "parked",
    shareUrl: "https://pan.baidu.com/s/old",
    pwdEnc: "cipher-old",
    targetDir: "/TV/old",
    transferMode: "native",
    cron: "0 3 * * *",
    status: "error",
    statusReason: "invalid cron: nope",
    nextRunAt: null,
    enabled: false,
  });
  const csrf = await h.token();

  const res = await h.post(`/subscriptions/${id}`, subscriptionForm(csrf, {
    source_account_id: String(main),
    target_account_id: String(main),
    name: "recovered",
    target_dir: "/TV/new",
    cron: "15 4 * * *",
  }));
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `/subscriptions/${id}?done=sub.update`);

  const row = subsRepo.get(h.db, id);
  assert.equal(row.name, "recovered");
  assert.equal(row.target_dir, "/TV/new");
  assert.equal(row.status, "active");
  assert.equal(row.status_reason, null);
  assert.equal(row.enabled, 1, "saving an edit un-parks the subscription");
  assert.equal(row.pwd_enc, "cipher-old", "an empty pwd on edit keeps the stored ciphertext");
  assert.ok(row.next_run_at > Date.now());

  const bad = await h.post(`/subscriptions/${id}`, subscriptionForm(csrf, {
    source_account_id: String(main),
    target_account_id: String(main),
    name: "still-parked",
    cron: "bad",
  }));
  assert.equal(bad.status, 422);
  const unchanged = subsRepo.get(h.db, id);
  assert.equal(unchanged.name, "recovered");
  assert.equal(unchanged.status, "active");
});

test("run endpoint triggers the runner once and redirects to the detail page", async (t) => {
  const calls = [];
  const runner = {
    async run(id, trigger) {
      calls.push({ id, trigger });
      return { runId: 9 };
    },
  };
  const h = await harness(t, { runner });
  const { main } = seedAccounts(h.db);
  const id = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "baidu",
    targetAccountId: main,
    name: "show",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/TV",
    transferMode: "native",
    cron: "0 3 * * *",
    nextRunAt: Date.now() + 60_000,
  });
  const csrf = await h.token();

  const res = await h.post(`/subscriptions/${id}/run`, { csrf });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `/subscriptions/${id}?done=sub.run`);
  assert.deepEqual(calls, [{ id, trigger: "manual" }]);

  const detail = await h.get(`/subscriptions/${id}?ran=1`);
  assert.equal(detail.status, 200);
  assert.match(await detail.text(), /已触发运行/);
});

test("a 422 never echoes the extraction code", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrf = await h.token();
  const secret = "s3cret-code";

  const create = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_account_id: String(main),
    pwd: secret,
    cron: "not a cron",
  }));
  assert.equal(create.status, 422);
  const createHtml = await create.text();
  assert.ok(!createHtml.includes(secret), "a failed create does not echo the pwd");
  assert.match(createHtml, /提交失败后需要重新输入/);

  const id = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "baidu",
    targetAccountId: main,
    name: "with-pwd",
    shareUrl: "https://pan.baidu.com/s/abc",
    pwdEnc: "cipher-old",
    targetDir: "/TV",
    transferMode: "native",
    cron: "0 3 * * *",
  });

  const edit = await h.post(`/subscriptions/${id}`, subscriptionForm(csrf, {
    source_account_id: String(main),
    target_account_id: String(main),
    pwd: secret,
    cron: "not a cron",
  }));
  assert.equal(edit.status, 422);
  assert.ok(!(await edit.text()).includes(secret), "a failed edit does not echo the pwd");
  assert.equal(subsRepo.get(h.db, id).pwd_enc, "cipher-old", "the stored pwd is untouched");
});

test("manual run refuses a disabled subscription and 404s an unknown one", async (t) => {
  const calls = [];
  const runner = {
    async run(id, trigger) {
      calls.push({ id, trigger });
      return { runId: 1 };
    },
  };
  const h = await harness(t, { runner });
  const { main } = seedAccounts(h.db);
  const id = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "baidu",
    targetAccountId: main,
    name: "paused",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/TV",
    transferMode: "native",
    cron: "0 3 * * *",
    enabled: false,
  });
  const csrf = await h.token();

  const refused = await h.post(`/subscriptions/${id}/run`, { csrf });
  assert.equal(refused.status, 422);
  assert.match(await refused.text(), /订阅已停用，请先启用/);
  assert.deepEqual(calls, [], "a disabled subscription never reaches the runner");

  const missing = await h.post("/subscriptions/999/run", { csrf });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /页面不存在/);
});

test("browser 404s render HTML while /api paths keep JSON", async (t) => {
  const h = await harness(t);

  const detail = await h.get("/subscriptions/999");
  assert.equal(detail.status, 404);
  assert.match(detail.headers.get("content-type"), /text\/html/);
  const html = await detail.text();
  assert.match(html, /页面不存在/);
  assert.match(html, /返回概览/);

  const unknown = await h.get("/no-such-page");
  assert.equal(unknown.status, 404);
  assert.match(unknown.headers.get("content-type"), /text\/html/);

  const api = await h.get("/api/v1/nope");
  assert.equal(api.status, 404);
  assert.match(api.headers.get("content-type"), /application\/json/);
  assert.deepEqual(await api.json(), { error: "NOT_FOUND", message: "not found" });
});

test("subscription deletion requires the confirm field", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const id = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "baidu",
    targetAccountId: main,
    name: "show",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/TV",
    transferMode: "native",
    cron: "0 3 * * *",
  });
  const csrf = await h.token();

  const refused = await h.post(`/subscriptions/${id}/delete`, { csrf });
  assert.equal(refused.status, 422);
  assert.ok(subsRepo.get(h.db, id));

  const deleted = await h.post(`/subscriptions/${id}/delete`, { csrf, confirm: "1" });
  assert.equal(deleted.status, 302);
  assert.equal(subsRepo.get(h.db, id), null);
});

test("downloads page and API list rows and retry/cancel update the item", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const subId = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "baidu",
    targetAccountId: main,
    name: "show",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/TV",
    transferMode: "native",
    cron: "0 3 * * *",
  });
  const { id: itemId } = itemsRepo.upsert(h.db, subId, {
    remoteKey: "k1", path: "/TV/e01.mkv", name: "e01.mkv", size: 100,
  });
  const downloadId = downloadsRepo.create(h.db, {
    itemId, provider: "baidu", accountId: main, remotePath: "/TV/e01.mkv",
  });
  downloadsRepo.update(h.db, downloadId, { state: "failed", attempts: 2, error: "boom", handle: "h1" });

  const page = await h.get("/downloads");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /data-downloads/);
  assert.match(html, /百度网盘/);
  assert.match(html, /失败/);
  assert.match(html, /e01\.mkv/);

  const api = await h.get("/api/v1/downloads");
  assert.equal(api.status, 200);
  const listed = await api.json();
  assert.equal(listed.downloads.length, 1);
  assert.equal(listed.downloads[0].id, downloadId);
  assert.deepEqual(await (await h.get("/api/v1/downloads?state=done")).json(), { downloads: [] });

  const csrf = await h.token();
  const retry = await h.post(`/api/v1/downloads/${downloadId}/retry`, { csrf });
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { ok: true });
  let row = downloadsRepo.get(h.db, downloadId);
  assert.equal(row.state, "queued");
  assert.equal(row.attempts, 0);
  assert.equal(row.next_retry_at, null);
  assert.equal(row.error, null);
  assert.equal(itemsRepo.get(h.db, itemId).download_status, "queued");

  downloadsRepo.update(h.db, downloadId, { state: "running", handle: "h2" });
  const cancel = await h.post(`/api/v1/downloads/${downloadId}/cancel`, { csrf });
  assert.equal(cancel.status, 200);
  row = downloadsRepo.get(h.db, downloadId);
  assert.equal(row.state, "canceled");
  assert.equal(row.handle, null);
  assert.equal(itemsRepo.get(h.db, itemId).download_status, "canceled");

  // The page forms post to HTML endpoints, not the JSON API.
  assert.match(html, new RegExp(`action="/downloads/${downloadId}/retry"`));
  assert.match(html, new RegExp(`action="/downloads/${downloadId}/cancel"`));

  downloadsRepo.update(h.db, downloadId, { state: "failed", handle: "h3" });
  const htmlRetry = await h.post(`/downloads/${downloadId}/retry`, { csrf });
  assert.equal(htmlRetry.status, 303);
  assert.equal(htmlRetry.headers.get("location"), "/downloads?done=retry");
  row = downloadsRepo.get(h.db, downloadId);
  assert.equal(row.state, "queued");
  assert.equal(row.attempts, 0);
  assert.equal(itemsRepo.get(h.db, itemId).download_status, "queued");
  assert.match(await (await h.get("/downloads?done=retry")).text(), /已重新排队/);

  downloadsRepo.update(h.db, downloadId, { state: "running", handle: "h4" });
  const htmlCancel = await h.post(`/downloads/${downloadId}/cancel`, { csrf });
  assert.equal(htmlCancel.status, 303);
  assert.equal(htmlCancel.headers.get("location"), "/downloads?done=cancel");
  row = downloadsRepo.get(h.db, downloadId);
  assert.equal(row.state, "canceled");
  assert.equal(itemsRepo.get(h.db, itemId).download_status, "canceled");

  const htmlNoCsrf = await h.post(`/downloads/${downloadId}/retry`, {});
  assert.equal(htmlNoCsrf.status, 403);
  assert.match(htmlNoCsrf.headers.get("content-type"), /text\/html/);

  const missingRow = await h.post("/downloads/9999/retry", { csrf });
  assert.equal(missingRow.status, 404);
  assert.match(await missingRow.text(), /页面不存在/);

  // A canceled download may be retried explicitly.
  const apiAgain = await h.post(`/api/v1/downloads/${downloadId}/retry`, { csrf });
  assert.equal(apiAgain.status, 200);
  assert.deepEqual(await apiAgain.json(), { ok: true });
  assert.equal(downloadsRepo.get(h.db, downloadId).state, "queued");

  // A finished download is the terminal case.
  downloadsRepo.update(h.db, downloadId, { state: "done" });
  const terminalCancel = await h.post(`/api/v1/downloads/${downloadId}/cancel`, { csrf });
  assert.equal(terminalCancel.status, 409);
  assert.equal((await terminalCancel.json()).error, "TERMINAL_STATE");

  const noCsrf = await h.post(`/api/v1/downloads/${downloadId}/retry`, {});
  assert.equal(noCsrf.status, 403);
  assert.deepEqual(await noCsrf.json(), { error: "CSRF_INVALID" });
});

test("relays page and API list jobs and retry/cancel update the item", async (t) => {
  const h = await harness(t);
  const { main, backup } = seedAccounts(h.db);
  const subId = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "quark",
    targetAccountId: backup,
    name: "relay-show",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/TV",
    sourceSaveDir: "/save",
    transferMode: "relay",
    cron: "0 3 * * *",
  });
  const { id: itemId } = itemsRepo.upsert(h.db, subId, {
    remoteKey: "k1", path: "/save/e01.mkv", name: "e01.mkv", size: 100,
  });
  const jobId = relaysRepo.create(h.db, {
    itemId,
    subscriptionId: subId,
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "quark",
    targetAccountId: backup,
    sourcePath: "/save/e01.mkv",
    targetPath: "/TV/e01.mkv",
    stagingPath: "/downloads/.relay/1/e01.mkv",
  });
  relaysRepo.update(h.db, jobId, { state: "failed", attempts: 3, error: "boom", handle: "h1" });
  itemsRepo.updateRelay(h.db, itemId, "failed");

  const page = await h.get("/relays");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /百度网盘/);
  assert.match(html, /夸克网盘/);
  assert.match(html, /失败/);
  assert.match(html, /\/save\/e01\.mkv/);

  const api = await h.get("/api/v1/relays");
  const listed = await api.json();
  assert.equal(listed.relays.length, 1);
  assert.equal(listed.relays[0].id, jobId);

  const csrf = await h.token();
  const retry = await h.post(`/api/v1/relays/${jobId}/retry`, { csrf });
  assert.deepEqual(await retry.json(), { ok: true });
  let job = relaysRepo.get(h.db, jobId);
  assert.equal(job.state, "queued");
  assert.equal(job.handle, null);
  assert.equal(job.attempts, 0);
  assert.equal(job.next_retry_at, null);
  assert.equal(job.error, null);
  assert.equal(itemsRepo.get(h.db, itemId).relay_status, "queued");
  assert.equal(itemsRepo.get(h.db, itemId).save_status, "pending");

  const cancel = await h.post(`/api/v1/relays/${jobId}/cancel`, { csrf });
  assert.deepEqual(await cancel.json(), { ok: true });
  job = relaysRepo.get(h.db, jobId);
  assert.equal(job.state, "canceled");
  assert.equal(job.handle, null);
  let item = itemsRepo.get(h.db, itemId);
  assert.equal(item.relay_status, "canceled");
  assert.equal(item.save_status, "skipped", "a canceled relay is terminal for the runner");
  assert.equal(item.save_error, "relay canceled");

  // The page forms post to HTML endpoints, not the JSON API.
  assert.match(html, new RegExp(`action="/relays/${jobId}/retry"`));
  assert.match(html, new RegExp(`action="/relays/${jobId}/cancel"`));

  // A canceled row may be retried explicitly (operator changed their mind).
  const canceledRetry = await h.post(`/relays/${jobId}/retry`, { csrf });
  assert.equal(canceledRetry.status, 303);
  assert.equal(relaysRepo.get(h.db, jobId).state, "queued");
  assert.equal(itemsRepo.get(h.db, itemId).save_status, "pending");

  relaysRepo.update(h.db, jobId, { state: "failed", handle: "h3" });
  const htmlRetry = await h.post(`/relays/${jobId}/retry`, { csrf });
  assert.equal(htmlRetry.status, 303);
  assert.equal(htmlRetry.headers.get("location"), "/relays?done=retry");
  job = relaysRepo.get(h.db, jobId);
  assert.equal(job.state, "queued");
  item = itemsRepo.get(h.db, itemId);
  assert.equal(item.relay_status, "queued");
  assert.equal(item.save_status, "pending", "a retry makes the item eligible again");
  assert.match(await (await h.get("/relays?done=retry")).text(), /已重新排队/);

  relaysRepo.update(h.db, jobId, { state: "downloading", handle: "h4" });
  const htmlCancel = await h.post(`/relays/${jobId}/cancel`, { csrf });
  assert.equal(htmlCancel.status, 303);
  assert.equal(htmlCancel.headers.get("location"), "/relays?done=cancel");
  job = relaysRepo.get(h.db, jobId);
  assert.equal(job.state, "canceled");
  item = itemsRepo.get(h.db, itemId);
  assert.equal(item.relay_status, "canceled");
  assert.equal(item.save_status, "skipped");

  const htmlNoCsrf = await h.post(`/relays/${jobId}/retry`, {});
  assert.equal(htmlNoCsrf.status, 403);
  assert.match(htmlNoCsrf.headers.get("content-type"), /text\/html/);

  // An uploaded relay (or a finished download) is the terminal case.
  relaysRepo.update(h.db, jobId, { state: "uploaded" });
  const apiAgain = await h.post(`/api/v1/relays/${jobId}/cancel`, { csrf });
  assert.equal(apiAgain.status, 409);
  assert.equal((await apiAgain.json()).error, "TERMINAL_STATE");
});

test("token creation shows the raw token once, stores only its hash, and revoke works", async (t) => {
  const h = await harness(t);
  const csrf = await h.token();

  const created = await h.post("/tokens", { csrf, label: "ci-agent", role: "agent" });
  assert.equal(created.status, 200);
  const html = await created.text();
  const raw = html.match(/bp_[A-Za-z0-9_-]{20,}/)?.[0];
  assert.ok(raw, "the one-time block contains the raw token");
  assert.match(html, /不会再次显示/);

  const [row] = tokensRepo.list(h.db);
  assert.equal(row.label, "ci-agent");
  assert.equal(row.role, "agent");
  assert.equal(row.prefix, raw.slice(0, 12));
  const stored = h.db.prepare("SELECT hash FROM tokens WHERE id=?").get(row.id);
  assert.equal(stored.hash, hashToken(raw));
  assert.notEqual(stored.hash, raw);
  assert.ok(!JSON.stringify(row).includes(raw), "the raw token is not stored");

  const listed = await h.get("/tokens");
  const listedHtml = await listed.text();
  assert.match(listedHtml, /ci-agent/);
  assert.ok(!listedHtml.includes(raw), "the raw token is not shown again");

  const revoke = await h.post(`/tokens/${row.id}/revoke`, { csrf });
  assert.equal(revoke.status, 302);
  assert.ok(tokensRepo.list(h.db)[0].revoked_at > 0);

  const noCsrf = await h.post("/tokens", { label: "nope", role: "agent" });
  assert.equal(noCsrf.status, 403);
});

test("user-controlled values are escaped in list pages", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrf = await h.token();

  const res = await h.post("/subscriptions", subscriptionForm(csrf, {
    source_account_id: String(main),
    target_account_id: String(main),
    name: "<img src=x>",
  }));
  assert.equal(res.status, 302);

  const html = await (await h.get("/subscriptions")).text();
  assert.ok(!html.includes("<img src=x>"), "the raw tag is escaped");
  assert.match(html, /&lt;img src=x&gt;/);
});

test("dashboard summarises counts, recent runs and provider outages", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  providersRepo.upsert(h.db, {
    provider: "quark", displayName: "夸克网盘", manifest: { capabilities: [] },
    status: "down", lastSeenAt: 1_700_000_000_000, error: "adapter unreachable",
  });
  const subId = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "baidu",
    targetAccountId: main,
    name: "show",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/TV",
    transferMode: "native",
    cron: "0 3 * * *",
  });
  const runId = runsRepo.create(h.db, subId, "manual");
  runsRepo.finish(h.db, runId, "ok", { discovered: 3, newItems: 2, saved: 2, relayed: 0, skipped: 0, failed: 0 });
  const item = itemsRepo.upsert(h.db, subId, {
    remoteKey: "k1", path: "/TV/e01.mkv", name: "e01.mkv", size: 10, isDir: false,
  });
  itemsRepo.updateSave(h.db, item.id, { status: "saved", savedPath: "/TV/e01.mkv" });
  const downloadId = downloadsRepo.create(h.db, {
    itemId: item.id, provider: "baidu", accountId: main, remotePath: "/TV/e01.mkv",
  });
  downloadsRepo.update(h.db, downloadId, {
    state: "done", bytes_total: 10, bytes_done: 10,
    local_path: "/downloads/TV/e01.mkv",
  });
  runItemsRepo.record(h.db, runId, {
    itemId: item.id, remoteKey: "k1", name: "e01.mkv", size: 10,
    sourcePath: "/share/e01.mkv", outcome: "saved",
    savedPath: "/TV/e01.mkv", downloadId,
  });

  const page = await h.get("/");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /概览/);
  assert.match(html, /夸克网盘/);
  assert.match(html, /adapter unreachable/);
  assert.match(html, /show/);
  assert.match(html, /手动/);
  assert.match(html, /e01\.mkv/, "the dashboard drawer names the saved file");
  assert.match(html, /\/TV\/e01\.mkv/, "and where it was saved");
  assert.match(html, /运行详细页/);
  assert.match(html, /查看订阅内容/);

  const api = await h.get("/api/v1/runs");
  const runs = await api.json();
  assert.equal(runs.runs.length, 1);
  assert.equal(runs.runs[0].id, runId);

  const runsPage = await h.get("/runs");
  assert.equal(runsPage.status, 200);
  const runsPageHtml = await runsPage.text();
  assert.match(runsPageHtml, /保存 2/);
  assert.match(runsPageHtml, /→ \/TV/, "the list says where the run saved");
  assert.match(runsPageHtml, /e01\.mkv/, "the run drawer lists the saved file");

  const runPage = await h.get(`/runs/${runId}`);
  assert.equal(runPage.status, 200);
  const runPageHtml = await runPage.text();
  assert.match(runPageHtml, /运行 #\d+/);
  assert.match(runPageHtml, /e01\.mkv/);
  assert.match(runPageHtml, /\/TV\/e01\.mkv/, "the full page shows the save path");
  assert.match(runPageHtml, /\/downloads\/TV\/e01\.mkv/, "and the download's local path");

  const detail = await h.get(`/subscriptions/${subId}`);
  assert.equal(detail.status, 200);
  assert.match(await detail.text(), /保存更改/);
});

test("subscription form offers the account's native share list", async (t) => {
  const h = await harness(t);
  seedAccounts(h.db);
  const res = await h.get("/subscriptions/new");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /data-share-import/);
  assert.match(html, /id="share-import"/);
  assert.match(html, /data-share-list/);
});

test("a provider check re-reads the manifest and records the latency", async (t) => {
  const registry = fakeRegistry();
  const h = await harness(t, { registry });
  const csrf = await h.token();

  const ok = await fetch(`${h.base}/api/v1/providers/baidu/check`, {
    method: "POST",
    headers: { cookie: h.cookie, "x-csrf-token": csrf },
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.status, "ok");
  assert.ok(Number.isInteger(body.latencyMs) && body.latencyMs >= 0);
  assert.ok(Array.isArray(body.capabilities));

  // Without the CSRF header nothing is probed.
  const blocked = await fetch(`${h.base}/api/v1/providers/baidu/check`, {
    method: "POST", headers: { cookie: h.cookie },
  });
  assert.equal(blocked.status, 403);
});

test("a failing provider check marks the row down instead of throwing", async (t) => {
  const registry = fakeRegistry();
  registry.get = () => ({ provider: "baidu", async call() { throw new Error("x"); }, async manifest() { throw new Error("boom"); } });
  const h = await harness(t, { registry });
  const csrf = await h.token();
  const res = await fetch(`${h.base}/api/v1/providers/baidu/check`, {
    method: "POST",
    headers: { cookie: h.cookie, "x-csrf-token": csrf },
  });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).status, "down");
});

test("an account check refreshes quota and quarantines a dead cookie", async (t) => {
  const healthy = await harness(t);
  const csrf = await healthy.token();
  const accountId = accountsRepo.create(healthy.db, {
    provider: "baidu", name: "main",
    credentialEnc: encryptText(deriveKeys(SECRET).cookieKey, "BDUSS=abc; STOKEN=def"),
  });
  const ok = await fetch(`${healthy.base}/api/v1/accounts/${accountId}/check`, {
    method: "POST",
    headers: { cookie: healthy.cookie, "x-csrf-token": csrf },
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.status, "ok");
  assert.equal(body.quotaTotal, 1000);
  assert.equal(body.quotaUsed, 250);
  assert.ok(!JSON.stringify(body).includes("cookie"), "the credential is never echoed");

  // A revoked cookie: the row must stop claiming to be usable.
  const dead = await harness(t, {
    registry: fakeRegistry(async () => { throw Object.assign(new Error("凭据失效"), { code: "AUTH_EXPIRED" }); }),
  });
  const deadCsrf = await dead.token();
  const deadId = accountsRepo.create(dead.db, {
    provider: "baidu", name: "main",
    credentialEnc: encryptText(deriveKeys(SECRET).cookieKey, "BDUSS=abc; STOKEN=def"),
  });
  const failed = await fetch(`${dead.base}/api/v1/accounts/${deadId}/check`, {
    method: "POST",
    headers: { cookie: dead.cookie, "x-csrf-token": deadCsrf },
  });
  assert.equal(failed.status, 502);
  const payload = await failed.json();
  assert.equal(payload.status, "auth_error");
  const row = accountsRepo.get(dead.db, deadId);
  assert.equal(row.status, "auth_error");
});
