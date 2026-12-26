import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as relays from "../../src/db/repositories/relays.mjs";
import * as downloads from "../../src/db/repositories/downloads.mjs";
import * as runs from "../../src/db/repositories/runs.mjs";
import { RateLimited } from "../../src/util/errors.mjs";
import { createRunner } from "../../src/pipeline/runner.mjs";

const ONE_ITEM = [
  { remote_key: "1", path: "/Show/e01.mkv", name: "e01.mkv", size: 10, is_dir: false },
];
const TWO_ITEMS = [
  ...ONE_ITEM,
  { remote_key: "2", path: "/Show/e02.mkv", name: "e02.mkv", size: 20, is_dir: false },
];

function setup({
  mode = "native",
  sourceProvider = "baidu",
  targetProvider = sourceProvider,
  sourceSaveDir = null,
  downloadEnabled = true,
  // Native is only eligible on the same provider *and* account, so the default
  // fixture reuses one account whenever both sides share a provider.
  sameAccount = sourceProvider === targetProvider,
} = {}) {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "runner-")), "hub.db") });
  const sourceAccount = accounts.create(db, { provider: sourceProvider, name: "src", credentialEnc: "enc" });
  const targetAccount = sameAccount
    ? sourceAccount
    : accounts.create(db, { provider: targetProvider, name: "dst", credentialEnc: "enc" });
  const subId = subs.create(db, {
    sourceProvider, sourceAccountId: sourceAccount,
    targetProvider, targetAccountId: targetAccount,
    name: "show", shareUrl: "u", pwdEnc: null,
    targetDir: "/dst/show", sourceSaveDir, transferMode: mode,
    cron: "0 3 * * *", downloadEnabled,
  });
  return { db, subId, sourceAccount, targetAccount };
}

// Fake adapter: the transfer default mirrors the real adapters (paths are
// `target_dir` + the share-relative path) and every call is recorded.
function makeRegistry({ probeItems = ONE_ITEM, transfer = null } = {}) {
  const calls = [];
  const client = {
    async call(method, path, body) {
      calls.push({ method, path, body });
      if (path === "/v1/share/probe") return { items: probeItems };
      if (path === "/v1/own/mkdir") return { ok: true };
      if (path === "/v1/share/transfer") {
        if (transfer) return transfer(body, calls);
        const byKey = new Map(probeItems.map((item) => [String(item.remote_key), item]));
        return {
          saved: body.remote_keys.map((key) => ({
            remote_key: key,
            path: posix.join(body.target_dir, byKey.get(key).path),
          })),
          skipped: [],
        };
      }
      throw new Error(`unexpected ${path}`);
    },
  };
  return { calls, registry: { get: () => client, can: () => true } };
}

function makeRunner(db, registry, { notifier = { send: async () => {} }, log = null, batchWake = null } = {}) {
  return createRunner({
    db, registry, notifier, decryptCredential: () => "cookie", log, batchWake,
  });
}

function itemRow(db, subId, key) {
  return db.prepare("SELECT * FROM items WHERE subscription_id=? AND remote_key=?").get(subId, key);
}

test("native saves directly into the target dir", async () => {
  const { db, subId } = setup({ mode: "native" });
  const { registry, calls } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.runId > 0, true);
  assert.equal(summary.discovered, 1);
  assert.equal(summary.newItems, 1);
  assert.equal(summary.saved, 1);
  assert.equal(summary.relayed, 0);
  assert.equal(summary.skipped, 0);
  assert.equal(summary.failed, 0);
  assert.equal(relays.list(db).length, 0);

  const transfer = calls.find((call) => call.path === "/v1/share/transfer");
  assert.equal(transfer.body.target_dir, "/dst/show");
  assert.deepEqual(transfer.body.remote_keys, ["1"]);

  const item = itemRow(db, subId, "1");
  assert.equal(item.save_status, "saved");
  assert.equal(item.saved_path, "/dst/show/Show/e01.mkv");
  assert.equal(item.relay_status, "disabled");
  assert.equal(runs.get(db, summary.runId).status, "ok");
});

test("native queues a download when download_enabled", async () => {
  const { db, subId, targetAccount } = setup({ mode: "native", downloadEnabled: true });
  const { registry } = makeRegistry();
  await makeRunner(db, registry).run(subId, "manual");

  const queued = downloads.list(db);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].provider, "baidu");
  assert.equal(queued[0].account_id, targetAccount);
  assert.equal(queued[0].remote_path, "/dst/show/Show/e01.mkv");
  assert.equal(queued[0].state, "queued");
});

test("native does not queue a download when download_enabled is off", async () => {
  const { db, subId } = setup({ mode: "native", downloadEnabled: false });
  const { registry } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.saved, 1);
  assert.equal(downloads.list(db).length, 0);
  assert.equal(itemRow(db, subId, "1").download_status, "disabled");
});

test("explicit native across providers runs as relay", async () => {
  const { db, subId } = setup({
    mode: "native",
    sourceProvider: "baidu",
    targetProvider: "quark",
    sourceSaveDir: "/relay/show",
  });
  const { registry, calls } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.saved, 0);
  assert.equal(summary.relayed, 1);
  const transfer = calls.find((call) => call.path === "/v1/share/transfer");
  assert.equal(transfer.body.target_dir, "/relay/show", "relay transfers into source_save_dir");

  const jobs = relays.list(db);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].source_provider, "baidu");
  assert.equal(jobs[0].target_provider, "quark");
  assert.equal(jobs[0].target_path, "/dst/show/Show/e01.mkv");
});

test("explicit native on another account of the same provider runs as relay", async () => {
  const { db, subId, targetAccount } = setup({
    mode: "native",
    sourceProvider: "baidu",
    targetProvider: "baidu",
    sourceSaveDir: "/relay/show",
    sameAccount: false,
  });
  const { registry } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.saved, 0);
  assert.equal(summary.relayed, 1);
  const jobs = relays.list(db);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].target_provider, "baidu");
  assert.equal(jobs[0].target_account_id, targetAccount);
});

test("skipped entries are recorded and counted, never failed", async () => {
  const { db, subId } = setup({ mode: "native" });
  const { registry } = makeRegistry({
    probeItems: TWO_ITEMS,
    transfer: () => ({
      saved: [{ remote_key: "1", path: "/dst/show/Show/e01.mkv" }],
      skipped: [{ remote_key: "2", reason: "filtered" }],
    }),
  });
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.saved, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.failed, 0);
  assert.equal(runs.get(db, summary.runId).status, "ok");

  const skipped = itemRow(db, subId, "2");
  assert.equal(skipped.save_status, "skipped");
  assert.equal(skipped.save_error, "filtered");
  assert.equal(downloads.list(db).length, 1, "a skipped item is not downloaded");
});

test("a key missing from both saved and skipped fails the item", async () => {
  const { db, subId } = setup({ mode: "native" });
  const { registry } = makeRegistry({ transfer: () => ({ saved: [], skipped: [] }) });
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.saved, 0);
  assert.equal(summary.skipped, 0);
  assert.equal(summary.failed, 1);
  assert.equal(runs.get(db, summary.runId).status, "partial");

  const item = itemRow(db, subId, "1");
  assert.equal(item.save_status, "failed");
  assert.match(item.save_error, /transfer/);
});

test("an already saved item is not transferred twice", async () => {
  const { db, subId } = setup({ mode: "native" });
  const { registry, calls } = makeRegistry();
  const runner = makeRunner(db, registry);

  const first = await runner.run(subId, "manual");
  assert.equal(first.newItems, 1);
  assert.equal(first.saved, 1);

  const second = await runner.run(subId, "cron");
  assert.equal(second.newItems, 0);
  assert.equal(second.discovered, 1);
  assert.equal(second.saved, 0);
  assert.equal(second.relayed, 0);
  assert.equal(runs.get(db, second.runId).status, "ok");

  const transfers = calls.filter((call) => call.path === "/v1/share/transfer");
  assert.equal(transfers.length, 1, "no second transfer call");
});

test("a rejecting notifier never rewrites a finished run", async () => {
  const { db, subId } = setup({ mode: "native" });
  const { registry } = makeRegistry();
  const logged = [];
  const runner = makeRunner(db, registry, {
    notifier: { send: async () => { throw new Error("webhook down"); } },
    log: (level, event, fields) => logged.push({ level, event, fields }),
  });

  const summary = await runner.run(subId, "manual");

  assert.equal(summary.error, undefined);
  assert.equal(summary.saved, 1);
  const run = runs.get(db, summary.runId);
  assert.equal(run.status, "ok");
  assert.equal(JSON.parse(run.stats_json).saved, 1);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].level, "warn");
  assert.equal(logged[0].event, "runner.notify_failed");
  assert.equal(logged[0].fields.error, "webhook down");
});

test("a missing source account fails the run with a clear error", async () => {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "runner-")), "hub.db") });
  db.exec("PRAGMA foreign_keys=OFF");
  const subId = subs.create(db, {
    sourceProvider: "baidu", sourceAccountId: 4242,
    targetProvider: "quark", targetAccountId: 4343,
    name: "ghost", shareUrl: "u", targetDir: "/dst/show",
    sourceSaveDir: "/relay/show", transferMode: "relay",
  });
  db.exec("PRAGMA foreign_keys=ON");
  const { registry, calls } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.match(summary.error, /账号/);
  assert.equal(calls.length, 0, "no adapter call without an account");
  const run = runs.get(db, summary.runId);
  assert.equal(run.status, "failed");
  assert.match(run.error, /账号/);
});

test("a missing target account fails the run with a clear error", async () => {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "runner-")), "hub.db") });
  db.exec("PRAGMA foreign_keys=OFF");
  const sourceAccount = accounts.create(db, { provider: "baidu", name: "src", credentialEnc: "enc" });
  const subId = subs.create(db, {
    sourceProvider: "baidu", sourceAccountId: sourceAccount,
    targetProvider: "quark", targetAccountId: 4343,
    name: "ghost", shareUrl: "u", targetDir: "/dst/show",
    sourceSaveDir: "/relay/show", transferMode: "relay",
  });
  db.exec("PRAGMA foreign_keys=ON");
  const { registry, calls } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.match(summary.error, /账号/);
  assert.equal(calls.length, 0);
  assert.equal(runs.get(db, summary.runId).status, "failed");
});

test("a dead share link parks the subscription and clears its next run", async () => {
  // Parking disables the row; leaving next_run_at armed would advertise a
  // schedule for a subscription nothing will ever run.
  const { db, subId } = setup({ mode: "native" });
  const { ShareInvalid } = await import("../../src/util/errors.mjs");
  const client = {
    async call(method, path) {
      if (path === "/v1/share/probe") throw new ShareInvalid("分享链接无效或已失效");
      throw new Error(`unexpected ${path}`);
    },
  };
  const registry = { get: () => client, can: () => true };
  const summary = await makeRunner(db, registry).run(subId, "manual");

  const row = subs.get(db, subId);
  assert.equal(summary.status, undefined);
  assert.equal(row.status, "invalid");
  assert.equal(row.enabled, 0);
  assert.equal(row.next_run_at, null);
  assert.match(row.status_reason, /失效/);
});

test("a rate-limited run finishes as partial, not failed", async () => {
  const { db, subId } = setup({ mode: "native" });
  const { registry } = makeRegistry({
    transfer: () => { throw new RateLimited("限流"); },
  });
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.error, "限流");
  const run = runs.get(db, summary.runId);
  assert.equal(run.status, "partial");
  assert.equal(run.error, "限流");
  assert.equal(subs.get(db, subId).status, "active", "rate limits do not pause the subscription");
});

test("probe item without a remote key is ignored", async () => {
  const { db, subId } = setup({ mode: "native" });
  const { registry, calls } = makeRegistry({
    probeItems: [{ remote_key: null, path: "/Show/broken.mkv", name: "broken.mkv", size: 1, is_dir: false }],
  });
  const logged = [];
  const summary = await makeRunner(db, registry, {
    log: (level, event, fields) => logged.push({ level, event, fields }),
  }).run(subId, "manual");

  assert.equal(summary.discovered, 1);
  assert.equal(summary.newItems, 0);
  assert.equal(summary.failed, 0);
  assert.equal(calls.filter((call) => call.path === "/v1/share/transfer").length, 0);

  const count = db.prepare("SELECT COUNT(*) AS n FROM items WHERE subscription_id=?").get(subId).n;
  assert.equal(count, 0, "a missing remote key must not be upserted as a 'null' row");

  const warned = logged.filter((entry) => entry.event === "runner.item_without_key");
  assert.equal(warned.length, 1);
  assert.equal(warned[0].level, "warn");
  assert.equal(warned[0].fields.subscription, subId);
  assert.equal(warned[0].fields.path, "/Show/broken.mkv");
});

test("a disabled or unknown subscription yields runId 0 without a run row", async () => {
  const { db, subId } = setup({ mode: "native" });
  const { registry, calls } = makeRegistry();
  const runner = makeRunner(db, registry);

  subs.update(db, subId, { enabled: 0 });
  const disabled = await runner.run(subId, "manual");
  assert.equal(disabled.runId, 0);
  assert.equal(disabled.saved, 0);

  const unknown = await runner.run(9999, "manual");
  assert.equal(unknown.runId, 0);

  assert.equal(calls.length, 0);
  assert.equal(runs.list(db).length, 0);
});

test("dedupe by md5 keeps one copy of a file the share carries twice", async () => {
  // A share often holds a flat tree plus a "合集" bundle: same bytes, two paths.
  // With dedupe on, the second one must be skipped instead of transferred again.
  const twins = [
    { remote_key: "1", path: "/Show/2020/e01.mkv", name: "e01.mkv", size: 10, md5: "aaaabbbbccccdddd", is_dir: false },
    { remote_key: "2", path: "/Show/合集/2020/e01.mkv", name: "e01.mkv", size: 10, md5: "aaaabbbbccccdddd", is_dir: false },
  ];
  const { db, subId } = setup({ mode: "native" });
  subs.update(db, subId, { dedupe_by_md5: 1 });
  const { registry, calls } = makeRegistry({ probeItems: twins });

  const summary = await makeRunner(db, registry).run(subId, "manual");
  const transfer = calls.find((call) => call.path === "/v1/share/transfer");
  assert.deepEqual(transfer.body.remote_keys, ["1"], "only the first copy is transferred");
  assert.equal(summary.saved, 1);
  assert.equal(summary.deduped, 1);

  const skipped = db.prepare("SELECT * FROM items WHERE subscription_id=? AND remote_key='2'").get(subId);
  assert.equal(skipped.save_status, "skipped");
  assert.match(skipped.save_error, /md5/);
});

test("without the flag the same share transfers both copies", async () => {
  const twins = [
    { remote_key: "1", path: "/Show/2020/e01.mkv", name: "e01.mkv", size: 10, md5: "aaaabbbbccccdddd", is_dir: false },
    { remote_key: "2", path: "/Show/合集/2020/e01.mkv", name: "e01.mkv", size: 10, md5: "aaaabbbbccccdddd", is_dir: false },
  ];
  const { db, subId } = setup({ mode: "native" });
  const { registry } = makeRegistry({ probeItems: twins });
  const summary = await makeRunner(db, registry).run(subId, "manual");
  assert.equal(summary.saved, 2);
  assert.equal(summary.deduped, undefined);
});

test("a finished run feeds the batch-wake accumulator; a broken one never fails the run", async () => {
  const { db, subId } = setup({ mode: "native" });
  const { registry } = makeRegistry();
  const notes = [];
  await makeRunner(db, registry, { batchWake: { note: (event) => notes.push(event) } })
    .run(subId, "manual");

  assert.equal(notes.length, 1);
  assert.equal(notes[0].subscriptionId, subId);
  assert.ok(notes[0].runId > 0);
  assert.equal(notes[0].stats.saved, 1);

  const summary = await makeRunner(db, registry, {
    batchWake: { note: () => { throw new Error("wake down"); } },
  }).run(subId, "manual");
  assert.ok(summary.runId > 0, "the run is finalized before the wake accumulator sees it");
  assert.equal(summary.error, undefined, "a throwing accumulator never becomes a run failure");
});
