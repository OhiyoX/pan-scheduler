import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as items from "../../src/db/repositories/items.mjs";
import * as downloads from "../../src/db/repositories/downloads.mjs";
import * as relays from "../../src/db/repositories/relays.mjs";
import * as runs from "../../src/db/repositories/runs.mjs";
import * as providers from "../../src/db/repositories/providers.mjs";
import * as tokens from "../../src/db/repositories/tokens.mjs";
import * as users from "../../src/db/repositories/users.mjs";
import * as oauth from "../../src/db/repositories/oauth.mjs";
import * as driveIndex from "../../src/db/repositories/drive-index.mjs";
import { hashToken, mintToken } from "../../src/auth/crypto.mjs";
import { createServer } from "../../src/web/server.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

// 设计 §8.4：隔离单位是账号；订阅、下载、relay、run 跟账号走；不可见按「不存在」处理。

const RPC_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function seed(db) {
  providers.upsert(db, { provider: "baidu", displayName: "百度", manifest: { capabilities: ["own.list", "own.search"] }, status: "ok" });
  providers.upsert(db, { provider: "quark", displayName: "夸克", manifest: { capabilities: ["own.list"] }, status: "ok" });

  const a1 = accounts.create(db, { provider: "baidu", name: "one", credentialEnc: "enc", status: "ok" });
  const a2 = accounts.create(db, { provider: "quark", name: "two", credentialEnc: "enc", status: "ok" });

  const makeSub = (source, target, name) => subs.create(db, {
    sourceProvider: "baidu",
    sourceAccountId: source,
    targetProvider: "quark",
    targetAccountId: target,
    name,
    shareUrl: `https://pan.baidu.com/s/${name}`,
    targetDir: `/${name}`,
    transferMode: "relay",
    cron: "0 3 * * *",
  });

  const s1 = makeSub(a1, a1, "one");
  const s2 = makeSub(a2, a2, "two");
  const cross = makeSub(a1, a2, "cross");

  const item1 = items.upsert(db, s1, { remoteKey: "k1", path: "/one/a.mkv", name: "a.mkv", size: 1, isDir: false });
  const item2 = items.upsert(db, s2, { remoteKey: "k2", path: "/two/b.mkv", name: "b.mkv", size: 1, isDir: false });

  const d1 = downloads.createManual(db, { provider: "baidu", accountId: a1, remotePath: "/one/a.mkv" }).id;
  const d2 = downloads.createManual(db, { provider: "quark", accountId: a2, remotePath: "/two/b.mkv" }).id;

  const r1 = relays.create(db, {
    itemId: item1.id, subscriptionId: s1, sourceProvider: "baidu", sourceAccountId: a1,
    targetProvider: "quark", targetAccountId: a1, sourcePath: "/relay/one/a.mkv",
    targetPath: "/one/a.mkv", stagingPath: "/staging/a",
  });
  const r2 = relays.create(db, {
    itemId: item2.id, subscriptionId: s2, sourceProvider: "quark", sourceAccountId: a2,
    targetProvider: "baidu", targetAccountId: a2, sourcePath: "/relay/two/b.mkv",
    targetPath: "/two/b.mkv", stagingPath: "/staging/b",
  });

  const run1 = runs.create(db, s1, "cron");
  const run2 = runs.create(db, s2, "cron");

  return { a1, a2, s1, s2, cross, item1, item2, d1, d2, r1, r2, run1, run2 };
}

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-isolation-"));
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
    appSecret: "x".repeat(40),
    sessionTtlMs: 3600_000,
    port: 0,
    uploadRoots: [],
    trustProxy: false,
  };
  const ids = seed(opened.db);

  const client = {
    async call(method, path, body) {
      if (path === "/v1/own/list") return { total: 1, entries: [{ name: "a.mkv", path: "/one/a.mkv" }] };
      if (path === "/v1/own/search") {
        return { total: 1, entries: [{ name: "a.mkv", path: "/one/a.mkv" }] };
      }
      return { ok: true };
    },
  };
  const services = {
    registry: {
      can: () => true,
      get: () => client,
      list: () => [{ provider: "baidu", status: "ok" }, { provider: "quark", status: "ok" }],
    },
    runner: { run: async () => ({ runId: 1 }) },
    decryptCredential: (blob) => blob,
  };
  const app = createServer({ config, db: opened.db, services });
  server = await listenFetchable(app);
  const base = `http://127.0.0.1:${server.address().port}`;

  // Static key: agent role, only account 1.
  const raw = mintToken();
  const tokenId = tokens.create(opened.db, {
    label: "alice-static",
    prefix: raw.slice(0, 8),
    hash: hashToken(raw),
    role: "agent",
    allowedAccounts: [ids.a1],
  });

  return { base, db: opened.db, ids, token: raw, tokenId };
}

function rpc(base, token, body) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: { ...RPC_HEADERS, authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function call(base, token, name, args = {}, id = 1) {
  const res = await rpc(base, token, {
    jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  const text = body.result.content[0].text;
  return { body, isError: Boolean(body.result.isError), payload: JSON.parse(text) };
}

test("a static agent key sees only its own account, subscriptions, downloads, relays and runs", async (t) => {
  const { base, db, ids, token } = await start(t);

  const accountList = await call(base, token, "list_accounts");
  assert.deepEqual(accountList.payload.map((row) => row.id), [ids.a1]);

  const subList = await call(base, token, "list_subscriptions");
  assert.deepEqual(subList.payload.map((row) => row.id), [ids.s1], "a subscription with one hidden endpoint is invisible");

  const hidden = await call(base, token, "get_subscription", { id: ids.s2 });
  assert.equal(hidden.isError, true);
  assert.equal(hidden.payload.error, "NOT_FOUND", "a hidden row answers like a missing one");

  const downloadList = await call(base, token, "list_downloads");
  assert.deepEqual(downloadList.payload.map((row) => row.id), [ids.d1]);

  const relayList = await call(base, token, "list_relays");
  assert.deepEqual(relayList.payload.map((row) => row.id), [ids.r1]);

  const runList = await call(base, token, "list_runs");
  assert.deepEqual(runList.payload.map((row) => row.id), [ids.run1], "runs follow their subscription");

  // Queue counts in health use the same visible set.
  const health = await call(base, token, "get_health");
  assert.equal(health.payload.downloads.queued, 1);
  assert.equal(health.payload.relays.queued, 1);

  // Admin-only tools stay closed to an agent-role static key.
  const audit = await call(base, token, "list_audit", {});
  assert.equal(audit.isError, true);
  assert.equal(audit.payload.error, "GRANT_DENIED");
  assert.match(audit.payload.message, /仅管理员/);

  // Make sure the other account really has rows, so the assertions above mean something.
  assert.equal(accounts.list(db, { accountIds: [ids.a2] }).length, 1);
  assert.deepEqual(subs.list(db, { accountIds: [ids.a2] }).map((row) => Number(row.id)), [ids.s2]);
  assert.deepEqual(subs.list(db, { accountIds: [ids.a1] }).map((row) => Number(row.id)), [ids.s1],
    "the cross subscription needs both endpoints visible");
});

test("directory suggestions never name a hidden account", async (t) => {
  const { base, ids, token } = await start(t);
  const suggested = await call(base, token, "suggest_save_dirs", { name: "one" });
  const dirs = suggested.payload.suggestions.map((entry) => entry.targetDir);
  assert.ok(dirs.includes("/one"), "the visible subscription target is offered");
  assert.ok(!dirs.includes("/two"), "the hidden subscription target is not");
  assert.ok(dirs.every((dir) => !String(dir).includes("two")), "no hidden path leaks in a ranked entry");
  assert.ok(ids.a2 > ids.a1);
});

test("an OAuth user with allowedAccounts NULL sees every account", async (t) => {
  const { base, db, ids } = await start(t);
  const userId = users.create(db, {
    username: "unrestricted",
    displayName: "Unrestricted",
    passwordHash: "x",
    scopes: ["mcp.read", "mcp.write"],
    allowedAccounts: null,
  });
  oauth.clients.create(db, { clientId: "pc_unrestricted", clientName: "Unrestricted test", redirectUris: ["https://example.test/cb"] });
  const raw = `oa_${mintToken()}`;
  oauth.tokens.put(db, {
    tokenHash: hashToken(raw),
    prefix: raw.slice(0, 12),
    kind: "access",
    clientId: "pc_unrestricted",
    familyId: "fam-unrestricted",
    scopes: ["mcp.read", "mcp.write"],
    capabilities: null,
    window: null,
    userId,
    username: "unrestricted",
    userRevision: 1,
    resource: `${base}/mcp`,
    expiresAt: Date.now() + 3600_000,
  });

  const accountList = await call(base, raw, "list_accounts");
  assert.deepEqual(
    accountList.payload.map((row) => row.id).sort((a, b) => a - b),
    [ids.a1, ids.a2],
    "NULL is not the empty list: both accounts stay visible",
  );

  const files = await call(base, raw, "list_files", { provider: "quark", accountId: ids.a2 });
  assert.equal(files.isError, false, "a file call on the second account is allowed");

  const created = await call(base, raw, "create_subscription", {
    sourceProvider: "quark",
    sourceAccountId: ids.a2,
    targetProvider: "quark",
    targetAccountId: ids.a2,
    name: "unrestricted-sub",
    shareUrl: "https://pan.quark.cn/s/unrestricted",
    targetDir: "/unrestricted",
  });
  assert.equal(created.isError, false, "the second account can be used as a subscription endpoint");
  assert.ok(created.payload.id > 0);
});

test("admin-only tools are hidden from non-admins and present for an admin", async (t) => {
  const { base, db, token } = await start(t);
  const agentListed = await rpc(base, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const agentNames = (await agentListed.json()).result.tools.map((tool) => tool.name);
  for (const name of ["list_audit", "create_account", "upload_account_credential",
    "toggle_account_status", "start_account_login", "get_account_login"]) {
    assert.ok(!agentNames.includes(name), `${name} is not advertised to an agent key`);
  }

  const adminRaw = mintToken();
  const adminId = tokens.create(db, {
    label: "admin-static", prefix: adminRaw.slice(0, 8), hash: hashToken(adminRaw), role: "admin",
  });
  // A closed window proves the admin exemption end-to-end: enforcePolicy skips
  // windows for admin, and authorizeCall gets a NULL window copy.
  tokens.setGrants(db, adminId, {
    window: { tz: "UTC", from: "2000-01-01T00:00:00Z", until: "2001-01-01T00:00:00Z" },
  });

  const adminListed = await rpc(base, adminRaw, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const adminNames = (await adminListed.json()).result.tools.map((tool) => tool.name);
  for (const name of ["list_audit", "create_account", "upload_account_credential",
    "toggle_account_status", "start_account_login", "get_account_login"]) {
    assert.ok(adminNames.includes(name), `${name} is advertised to an admin key`);
  }
  const audit = await call(base, adminRaw, "list_audit", {});
  assert.equal(audit.isError, false, "admin can call past an expired window");

  // The same window on an agent key still denies the call.
  const agentId = tokens.create(db, {
    label: "agent-window", prefix: "bp_win", hash: hashToken("bp_window_token"), role: "agent",
  });
  tokens.setGrants(db, agentId, {
    window: { tz: "UTC", from: "2000-01-01T00:00:00Z", until: "2001-01-01T00:00:00Z" },
  });
  const denied = await call(base, "bp_window_token", "get_health", {});
  assert.equal(denied.isError, true);
  assert.equal(denied.payload.error, "GRANT_DENIED");
});

test("an orphaned run is invisible to an isolated caller", async (t) => {
  const { base, db, ids, token } = await start(t);
  const subId = subs.create(db, {
    sourceProvider: "baidu", sourceAccountId: ids.a1, targetProvider: "quark", targetAccountId: ids.a1,
    name: "orphan", shareUrl: "https://pan.baidu.com/s/orphan", targetDir: "/orphan",
    transferMode: "relay", cron: "0 3 * * *",
  });
  const runId = runs.create(db, subId, "manual");
  subs.remove(db, subId);
  const orphan = runs.get(db, runId);
  assert.equal(orphan.subscription_id, null, "deleting the subscription leaves a NULL run");

  const hidden = await call(base, token, "get_run", { id: runId });
  assert.equal(hidden.isError, true);
  assert.equal(hidden.payload.error, "NOT_FOUND");

  // The unfiltered admin path can still read the orphan.
  const adminRaw = mintToken();
  tokens.create(db, { label: "admin-orphan", prefix: adminRaw.slice(0, 8), hash: hashToken(adminRaw), role: "admin" });
  const visible = await call(base, adminRaw, "get_run", { id: runId });
  assert.equal(visible.isError, false);
  assert.equal(visible.payload.id, runId);
});

test("file tools reject a hidden account with GRANT_DENIED", async (t) => {
  const { base, ids, token } = await start(t);

  const files = await call(base, token, "list_files", { provider: "quark", accountId: ids.a2 });
  assert.equal(files.isError, true);
  assert.equal(files.payload.error, "GRANT_DENIED");
  assert.match(files.payload.message, /不在可见范围/);

  const search = await call(base, token, "search_drive", { provider: "quark", accountId: ids.a2, keyword: "x" });
  assert.equal(search.isError, true);
  assert.equal(search.payload.error, "GRANT_DENIED");

  // The visible account still works.
  const own = await call(base, token, "list_files", { provider: "baidu", accountId: ids.a1 });
  assert.equal(own.isError, false);
});

test("pagination totals count only the visible rows", async (t) => {
  const { db, ids } = await start(t);
  // Both rows use the same provider on purpose: only the account filter can
  // make the count 1, not the provider predicate.
  for (const [accountId, keyword] of [[ids.a1, "one"], [ids.a2, "two"]]) {
    driveIndex.upsertHits(db, {
      provider: "baidu",
      accountId,
      keyword,
      hits: [{ path: `/${keyword}/a.mkv`, name: "a.mkv", remoteKey: "k" }],
    });
  }
  const visible = driveIndex.listIndex(db, { provider: "baidu", accountIds: [ids.a1] });
  assert.equal(visible.total, 1);
  assert.equal(visible.rows.length, 1);
  assert.ok(visible.rows.every((row) => Number(row.account_id) === ids.a1));

  const none = driveIndex.listIndex(db, { provider: "baidu", accountIds: [] });
  assert.equal(none.total, 0);
  assert.deepEqual(none.rows, []);
});

test("an OAuth token reads the user's visible accounts on every call", async (t) => {
  const { base, db, ids } = await start(t);
  const userId = users.create(db, {
    username: "alice",
    displayName: "Alice",
    passwordHash: "x",
    scopes: ["mcp.read", "mcp.write"],
    allowedAccounts: [ids.a1],
  });
  oauth.clients.create(db, { clientId: "pc_isolation", clientName: "Isolation test", redirectUris: ["https://example.test/cb"] });
  const raw = `oa_${mintToken()}`;
  oauth.tokens.put(db, {
    tokenHash: hashToken(raw),
    prefix: raw.slice(0, 12),
    kind: "access",
    clientId: "pc_isolation",
    familyId: "fam-isolation",
    scopes: ["mcp.read", "mcp.write"],
    capabilities: null,
    window: null,
    userId,
    username: "alice",
    userRevision: 1,
    resource: `${base}/mcp`,
    expiresAt: Date.now() + 3600_000,
  });

  const first = await call(base, raw, "list_accounts");
  assert.deepEqual(first.payload.map((row) => row.id), [ids.a1]);

  const userListed = await rpc(base, raw, { jsonrpc: "2.0", id: 8, method: "tools/list" });
  const userNameList = (await userListed.json()).result.tools.map((tool) => tool.name);
  for (const name of ["list_audit", "create_account", "upload_account_credential",
    "toggle_account_status", "start_account_login", "get_account_login"]) {
    assert.ok(!userNameList.includes(name), `${name} is not advertised to a normal user`);
  }

  users.update(db, userId, { allowedAccounts: [ids.a2] });
  const second = await call(base, raw, "list_accounts");
  assert.deepEqual(second.payload.map((row) => row.id), [ids.a2], "the next call sees the new grant immediately");

  // tools/list follows the user's tool policy as well.
  users.update(db, userId, { toolPolicy: ["list_accounts"] });
  const listed = await rpc(base, raw, { jsonrpc: "2.0", id: 9, method: "tools/list" });
  const names = (await listed.json()).result.tools.map((tool) => tool.name);
  assert.deepEqual(names, ["list_accounts"]);

  const denied = await call(base, raw, "list_subscriptions");
  assert.equal(denied.isError, true);
  assert.equal(denied.payload.error, "GRANT_DENIED");
});
