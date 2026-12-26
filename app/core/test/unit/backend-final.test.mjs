import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import * as subsRepo from "../../src/db/repositories/subscriptions.mjs";
import * as itemsRepo from "../../src/db/repositories/items.mjs";
import * as relaysRepo from "../../src/db/repositories/relays.mjs";
import * as runsRepo from "../../src/db/repositories/runs.mjs";
import * as dirCacheRepo from "../../src/db/repositories/dir-cache.mjs";
import * as wakeTasksRepo from "../../src/db/repositories/wake-tasks.mjs";
import * as wakersRepo from "../../src/db/repositories/wakers.mjs";
import { createRunner } from "../../src/pipeline/runner.mjs";
import { createRelayWorker } from "../../src/pipeline/relay-worker.mjs";
import { createIndexSweeper } from "../../src/pipeline/index-sweeper.mjs";
import { createTools } from "../../src/mcp/tools.mjs";
import { createSubscriptionRoutes } from "../../src/web/routes/subscriptions.mjs";
import { createWakeRoutes } from "../../src/web/routes/wake.mjs";
import { csrfFor } from "../../src/auth/session.mjs";
import { HubError } from "../../src/util/errors.mjs";

const SECRET = "f".repeat(40);
const CONFIG = { appSecret: SECRET, trustProxy: false, sessionTtlMs: 3_600_000 };
const SESSION = { username: "admin", subject: "admin", sid: "sid-backend-final" };
const CSRF = csrfFor(CONFIG, SESSION);

function tempDb(t, prefix = "backend-final-") {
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
  db, form = {}, services = {}, headers = {}, session = SESSION, config = CONFIG,
} = {}) {
  const url = new URL(`http://localhost${path}`);
  const route = routes.find((entry) => entry.method === method && entry.match(url.pathname));
  assert.ok(route, `no route for ${method} ${url.pathname}`);
  const res = fakeRes();
  const req = { method, headers: { "x-csrf-token": CSRF, ...headers } };
  const formBody = form instanceof URLSearchParams ? form : new URLSearchParams(form);
  await route.handler({
    req, res, url, db, config, session, csrf: CSRF,
    form: async () => formBody,
    services,
    loginLimiter: null,
  });
  return res;
}

function seedRelayWorkerEnv(t, {
  sourceStatus = "ok", targetStatus = "ok",
  downloadEnabled = false, keepSourceCopy = true, sourceSaveDir = "/relay",
} = {}) {
  const { db, dir } = tempDb(t, "backend-relay-");
  const downloadRoot = join(dir, "downloads");
  mkdirSync(downloadRoot, { recursive: true });
  const sourceAccount = accountsRepo.create(db, {
    provider: "baidu", name: "src", credentialEnc: "src-enc", status: sourceStatus,
  });
  const targetAccount = accountsRepo.create(db, {
    provider: "quark", name: "dst", credentialEnc: "dst-enc", status: targetStatus,
  });
  const subId = subsRepo.create(db, {
    sourceProvider: "baidu", sourceAccountId: sourceAccount,
    targetProvider: "quark", targetAccountId: targetAccount,
    name: "show", shareUrl: "https://example.test/s/1",
    targetDir: "/dst", sourceSaveDir,
    transferMode: "relay", keepSourceCopy, downloadEnabled,
    cron: "0 3 * * *",
  });
  const itemId = itemsRepo.upsert(db, subId, {
    remoteKey: "1", path: "/Show/e01.mkv", name: "e01.mkv", size: 10, isDir: false,
  }).id;
  const sourcePath = "/relay/e01.mkv";
  const targetPath = "/dst/e01.mkv";
  const stagingPath = join(downloadRoot, ".relay", String(itemId), "e01.mkv");
  itemsRepo.updateRelay(db, itemId, "queued", sourcePath);
  const jobId = relaysRepo.create(db, {
    itemId, subscriptionId: subId,
    sourceProvider: "baidu", sourceAccountId: sourceAccount,
    targetProvider: "quark", targetAccountId: targetAccount,
    sourcePath, targetPath, stagingPath,
  });
  return {
    db, dir, downloadRoot, sourceAccount, targetAccount, subId, itemId, jobId,
    sourcePath, targetPath, stagingPath,
  };
}

function makeRelayFake() {
  const calls = [];
  const clientFor = (provider) => ({
    provider,
    async call(method, path, body) {
      calls.push({ provider, method, path, body });
      if (path === "/v1/own/download" && method === "POST") return { handle: "d-1" };
      if (path === "/v1/own/download/d-1") return { state: "done", bytes_done: 10, bytes_total: 10 };
      if (path === "/v1/own/upload" && method === "POST") return { handle: "u-1" };
      if (path === "/v1/own/upload/u-1") return { state: "done", bytes_done: 10, bytes_total: 10 };
      if (path === "/v1/own/remove") return { ok: true };
      return { ok: true };
    },
  });
  return { calls, registry: { get: clientFor, can: () => true } };
}

function makeRelayWorker(env, registry, overrides = {}) {
  const events = [];
  const notes = [];
  const worker = createRelayWorker({
    db: env.db,
    registry,
    notifier: { send: async (event) => { events.push(event); } },
    downloadRoot: env.downloadRoot,
    decryptCredential: (blob) => `decoded:${blob}`,
    log: () => {},
    freeBytes: () => Number.POSITIVE_INFINITY,
    batchWake: { noteDownload: (event) => notes.push(event) },
    ...overrides,
  });
  return { worker, events, notes };
}

// 1. disabled accounts are refused by runner, relay-worker and index-sweeper.
test("runner refuses a disabled source or target account before any adapter call", async (t) => {
  const { db } = tempDb(t, "backend-runner-");
  const calls = [];
  const client = { async call(...args) { calls.push(args); return { ok: true }; } };
  const registry = { get: () => client, can: () => true };
  const runner = createRunner({
    db, registry, notifier: { send: async () => {} }, decryptCredential: () => "cred", log: () => {},
  });

  const disabledSource = accountsRepo.create(db, {
    provider: "baidu", name: "src-off", credentialEnc: "e", status: "disabled",
  });
  const targetOk = accountsRepo.create(db, { provider: "quark", name: "dst", credentialEnc: "e" });
  const subSourceOff = subsRepo.create(db, {
    sourceProvider: "baidu", sourceAccountId: disabledSource,
    targetProvider: "quark", targetAccountId: targetOk,
    name: "src-off", shareUrl: "https://example.test/s/a", targetDir: "/dst",
    sourceSaveDir: "/relay", transferMode: "relay", cron: "0 3 * * *",
  });
  const first = await runner.run(subSourceOff, "manual");
  assert.ok(first.runId > 0);
  assert.match(first.error, new RegExp(`账号 #${disabledSource} 已停用`));
  assert.equal(calls.length, 0, "no adapter call for a disabled source");
  assert.equal(runsRepo.get(db, first.runId).status, "failed");
  assert.equal(accountsRepo.get(db, disabledSource).status, "disabled");
  assert.equal(subsRepo.get(db, subSourceOff).status, "active");
  assert.equal(subsRepo.get(db, subSourceOff).enabled, 1);

  const sourceOk = accountsRepo.create(db, { provider: "baidu", name: "src", credentialEnc: "e" });
  const disabledTarget = accountsRepo.create(db, {
    provider: "quark", name: "dst-off", credentialEnc: "e", status: "disabled",
  });
  const subTargetOff = subsRepo.create(db, {
    sourceProvider: "baidu", sourceAccountId: sourceOk,
    targetProvider: "quark", targetAccountId: disabledTarget,
    name: "dst-off", shareUrl: "https://example.test/s/b", targetDir: "/dst",
    sourceSaveDir: "/relay", transferMode: "relay", cron: "0 3 * * *",
  });
  const second = await runner.run(subTargetOff, "manual");
  assert.match(second.error, new RegExp(`账号 #${disabledTarget} 已停用`));
  assert.equal(calls.length, 0, "no adapter call for a disabled target");
  assert.equal(accountsRepo.get(db, disabledTarget).status, "disabled");
  assert.equal(subsRepo.get(db, subTargetOff).status, "active");
});

test("relay-worker refuses disabled source/target accounts without calling an adapter", async (t) => {
  for (const variant of ["source-queued", "target-queued", "target-downloaded"]) {
    const env = seedRelayWorkerEnv(t, {
      sourceStatus: variant === "source-queued" ? "disabled" : "ok",
      targetStatus: variant === "target-queued" || variant === "target-downloaded" ? "disabled" : "ok",
    });
    const { registry, calls } = makeRelayFake();
    const { worker } = makeRelayWorker(env, registry);
    if (variant === "target-downloaded") {
      relaysRepo.update(env.db, env.jobId, { state: "downloaded" });
    }
    await worker.tick();
    const job = relaysRepo.get(env.db, env.jobId);
    assert.equal(calls.length, 0, `${variant}: no adapter call`);
    assert.equal(job.state, "failed", `${variant}: job failed`);
    assert.match(job.error, /已停用/);
  }
});

test("index-sweeper only uses healthy searchable accounts", async (t) => {
  const { db } = tempDb(t, "backend-sweeper-");
  const account = accountsRepo.create(db, {
    provider: "baidu", name: "bad", credentialEnc: "e", status: "error",
  });
  subsRepo.create(db, {
    sourceProvider: "baidu", sourceAccountId: account,
    targetProvider: "baidu", targetAccountId: account,
    name: "Show", shareUrl: "https://example.test/s/1", targetDir: "/TV",
    transferMode: "native", cron: "0 3 * * *",
  });
  const calls = [];
  const sweeper = createIndexSweeper({
    db,
    registry: { can: (provider, capability) => provider === "baidu" && capability === "own.search" },
    decryptCredential: () => "e",
    access: { async ownCall(...args) { calls.push(args); return { entries: [], total: 0 }; } },
    log: () => {},
  });
  const result = await sweeper.sweep();
  assert.equal(result, null);
  assert.equal(calls.length, 0, "a non-ok account is not used as fallback");
});

// 2. items.upsert preserves a known md5.
test("items.upsert keeps a stored md5 when a later probe omits it", (t) => {
  const { db } = tempDb(t, "backend-items-");
  const account = accountsRepo.create(db, { provider: "baidu", name: "a", credentialEnc: "e" });
  const sub = subsRepo.create(db, {
    sourceProvider: "baidu", sourceAccountId: account,
    targetProvider: "baidu", targetAccountId: account,
    name: "S", shareUrl: "https://example.test/s/1", targetDir: "/TV",
    transferMode: "native", cron: "0 3 * * *",
  });
  const { id } = itemsRepo.upsert(db, sub, {
    remoteKey: "k1", path: "/TV/one.mkv", name: "one.mkv", size: 10, md5: "ABC", isDir: false,
  });
  itemsRepo.upsert(db, sub, {
    remoteKey: "k1", path: "/TV/one.mkv", name: "one.mkv", size: 10, md5: null, isDir: false,
  });
  assert.equal(itemsRepo.get(db, id).md5, "ABC");
  itemsRepo.upsert(db, sub, {
    remoteKey: "k1", path: "/TV/one.mkv", name: "one.mkv", size: 10, md5: "DEF", isDir: false,
  });
  assert.equal(itemsRepo.get(db, id).md5, "DEF");
});

// 3. relay handoff records a batch-wake download only on real success.
test("relay worker notes a completed local handoff to batchWake", async (t) => {
  const env = seedRelayWorkerEnv(t, { downloadEnabled: true, keepSourceCopy: true });
  mkdirSync(dirname(env.stagingPath), { recursive: true });
  writeFileSync(env.stagingPath, "downloaded");
  const { registry } = makeRelayFake();
  const { worker, notes } = makeRelayWorker(env, registry);
  await worker.tick();
  await worker.tick();
  await worker.tick();
  assert.equal(relaysRepo.get(env.db, env.jobId).state, "uploaded");
  assert.deepEqual(notes, [{ subscriptionId: env.subId, itemId: env.itemId }]);
});

test("relay worker does not note download when handoff is off or fails", async (t) => {
  const offEnv = seedRelayWorkerEnv(t, { downloadEnabled: false });
  mkdirSync(dirname(offEnv.stagingPath), { recursive: true });
  writeFileSync(offEnv.stagingPath, "downloaded");
  const off = makeRelayWorker(offEnv, makeRelayFake().registry);
  await off.worker.tick();
  await off.worker.tick();
  await off.worker.tick();
  assert.equal(relaysRepo.get(offEnv.db, offEnv.jobId).state, "uploaded");
  assert.deepEqual(off.notes, [], "download disabled means no download note");

  const failEnv = seedRelayWorkerEnv(t, { downloadEnabled: true });
  mkdirSync(dirname(failEnv.stagingPath), { recursive: true });
  writeFileSync(failEnv.stagingPath, "downloaded");
  const failed = makeRelayWorker(failEnv, makeRelayFake().registry, {
    moveFile: async () => { throw new Error("handoff boom"); },
  });
  await failed.worker.tick();
  await failed.worker.tick();
  await failed.worker.tick();
  assert.equal(relaysRepo.get(failEnv.db, failEnv.jobId).state, "uploaded");
  assert.equal(itemsRepo.get(failEnv.db, failEnv.itemId).download_status, "failed");
  assert.deepEqual(failed.notes, [], "a failed handoff is not a download");
});

// 4. manual selected transfer honours relay mode on web and MCP.
function seedManualRelay(t, mode = "relay") {
  const { db } = tempDb(t, "backend-manual-relay-");
  const source = accountsRepo.create(db, { provider: "baidu", name: "src", credentialEnc: "src-enc" });
  const target = accountsRepo.create(db, { provider: "quark", name: "dst", credentialEnc: "dst-enc" });
  const subId = subsRepo.create(db, {
    sourceProvider: "baidu", sourceAccountId: source,
    targetProvider: "quark", targetAccountId: target,
    name: "S", shareUrl: "https://example.test/s/1",
    targetDir: "/dst/S", sourceSaveDir: "/relay/S",
    transferMode: mode, cron: "0 3 * * *",
  });
  const a = itemsRepo.upsert(db, subId, {
    remoteKey: "11", path: "/S/a.mkv", name: "a.mkv", size: 10, isDir: false,
  });
  const b = itemsRepo.upsert(db, subId, {
    remoteKey: "12", path: "/S/b.mkv", name: "b.mkv", size: 20, isDir: false,
  });
  const calls = [];
  const registry = {
    can: () => true,
    get: (provider) => ({
      provider,
      async call(method, path, body) {
        calls.push({ provider, method, path, body });
        if (path === "/v1/own/mkdir") return { ok: true };
        if (path === "/v1/share/transfer") {
          return {
            saved: (body.remote_keys ?? []).map((key) => ({
              remote_key: key,
              path: key === "11" ? "/relay/S/a.mkv" : "/other/b.mkv",
            })),
            skipped: [],
          };
        }
        return { ok: true };
      },
    }),
  };
  return { db, source, target, subId, a: a.id, b: b.id, calls, registry };
}

function assertRelayManualState(env, calls) {
  const jobs = relaysRepo.list(env.db);
  assert.equal(jobs.length, 1, "exactly the in-bounds item becomes a relay job");
  const job = jobs[0];
  assert.equal(job.item_id, env.a);
  assert.equal(job.subscription_id, env.subId);
  assert.equal(job.source_provider, "baidu");
  assert.equal(job.source_account_id, env.source);
  assert.equal(job.target_provider, "quark");
  assert.equal(job.target_account_id, env.target);
  assert.equal(job.source_path, "/relay/S/a.mkv");
  assert.equal(job.target_path, "/dst/S/a.mkv");
  assert.equal(job.staging_path, `/downloads/.relay/${env.a}/a.mkv`);
  assert.equal(job.state, "queued");

  const good = itemsRepo.get(env.db, env.a);
  assert.equal(good.relay_status, "queued");
  assert.notEqual(good.save_status, "saved", "relay transfer does not mark saved before upload");
  assert.equal(good.source_saved_path, "/relay/S/a.mkv");
  const bad = itemsRepo.get(env.db, env.b);
  assert.equal(bad.save_status, "failed");
  assert.match(bad.save_error, /越界/);

  const mkdir = calls.find((call) => call.path === "/v1/own/mkdir");
  assert.ok(mkdir, "source_save_dir is created before transfer");
  assert.equal(mkdir.body.path, "/relay/S");
  const transfer = calls.find((call) => call.path === "/v1/share/transfer");
  assert.equal(transfer.body.target_dir, "/relay/S", "relay transfers into source_save_dir");
  assert.deepEqual([...transfer.body.remote_keys].sort(), ["11", "12"]);
  assert.equal(calls.some((call) => call.path === "/v1/own/mkdir" && call.body.path === "/dst/S"), false);
}

test("web manual transfer follows relay mode and leaves relay_jobs queued", async (t) => {
  const env = seedManualRelay(t);
  const routes = createSubscriptionRoutes();
  const res = await callRoute(routes, "POST", `/subscriptions/${env.subId}/items/transfer`, {
    db: env.db,
    form: { remote_keys: JSON.stringify(["11", "12"]) },
    services: { registry: env.registry, decryptCredential: () => "cred" },
  });
  assert.equal(res.code, 302);
  assertRelayManualState(env, env.calls);
});

test("MCP subscription_item_action follows relay mode and leaves relay_jobs queued", async (t) => {
  const env = seedManualRelay(t);
  const tools = createTools({
    db: env.db, actor: "tester", registry: env.registry,
    runner: { run: async () => ({ runId: 0 }) },
    config: { appSecret: SECRET }, decryptCredential: () => "cred",
  });
  const result = await tools.subscriptionItemAction({
    subscriptionId: env.subId, action: "transfer", keys: ["11", "12"], confirm: 2,
  });
  assert.equal(result.subscriptionId, env.subId);
  assertRelayManualState(env, env.calls);
});

// 5. listDirs refuses > 10 pages with 422 instead of caching a truncated tree.
test("subscription dirs returns 422 LIST_TOO_LARGE after ten pages and does not cache", async (t) => {
  const { db } = tempDb(t, "backend-dirs-");
  const account = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "e" });
  const calls = [];
  const registry = {
    can: () => true,
    get: () => ({
      async call(method, path, body) {
        calls.push({ method, path, body });
        if (path === "/v1/own/list") {
          const page = Number(body.page) || 1;
          if (body.path === "/Y") {
            return {
              entries: [{ name: `Y${page}`, path: `/Y/Y${page}`, is_dir: true }],
              has_more: page < 2,
              page,
            };
          }
          return {
            entries: [{ name: `d${page}`, path: `/X/d${page}`, is_dir: true }],
            has_more: page < 11,
            page,
          };
        }
        return { ok: true };
      },
    }),
  };
  const routes = createSubscriptionRoutes();
  const services = { registry, decryptCredential: () => "cred" };

  const capped = await callRoute(routes, "GET", `/subscriptions/dirs?provider=baidu&account=${account}&path=/X`, {
    db, services,
  });
  assert.equal(capped.code, 422);
  const body = JSON.parse(capped.body);
  assert.equal(body.error, "LIST_TOO_LARGE");
  assert.match(body.message, /目录|项/);
  assert.equal(calls.filter((call) => call.path === "/v1/own/list").length, 10);
  assert.equal(dirCacheRepo.get(db, { provider: "baidu", accountId: account, path: "/X" }), null,
    "a truncated listing is not cached");

  const normal = await callRoute(routes, "GET", `/subscriptions/dirs?provider=baidu&account=${account}&path=/Y`, {
    db, services,
  });
  assert.equal(normal.code, 200);
  assert.deepEqual(JSON.parse(normal.body).dirs, ["/Y/Y1", "/Y/Y2"]);
  assert.ok(dirCacheRepo.get(db, { provider: "baidu", accountId: account, path: "/Y" }),
    "a complete listing is cached");
});

// 6. waker taskId must reference an existing task (422, no SQLite 500).
test("waker add/update rejects a missing taskId with VALIDATION_ERROR 422", async (t) => {
  const { db } = tempDb(t, "backend-wakers-");
  const tools = createTools({
    db, actor: "tester",
    registry: { can: () => true, get: () => null },
    config: { appSecret: SECRET }, decryptCredential: (blob) => blob,
  });
  const taskId = wakeTasksRepo.create(db, { name: "task-one" });
  assert.throws(
    () => tools.addWaker({
      name: "bad", kind: "generic", url: "https://hook.test", taskId: 9999,
    }),
    (error) => error.code === "VALIDATION_ERROR" && error.status === 422,
  );
  const waker = tools.addWaker({
    name: "ok", kind: "generic", url: "https://hook.test", taskId,
  });
  assert.equal(waker.taskId, taskId);
  assert.throws(
    () => tools.updateWaker({ id: waker.id, taskId: 9999 }),
    (error) => error.code === "VALIDATION_ERROR" && error.status === 422,
  );
  assert.equal(wakersRepo.get(db, waker.id).taskId, taskId, "a rejected update leaves the link intact");

  const routes = createWakeRoutes();
  const res = await callRoute(routes, "POST", "/wake", {
    db,
    form: { name: "bad-web", kind: "generic", url: "https://hook.test", taskId: "9999" },
    services: {},
  });
  assert.equal(res.code, 422);
  assert.match(res.body, /不存在/);
});
