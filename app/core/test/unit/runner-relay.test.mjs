import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as items from "../../src/db/repositories/items.mjs";
import * as relays from "../../src/db/repositories/relays.mjs";
import * as downloads from "../../src/db/repositories/downloads.mjs";
import * as runs from "../../src/db/repositories/runs.mjs";
import { createRunner } from "../../src/pipeline/runner.mjs";
import { applyRelayAction } from "../../src/web/routes/relays.mjs";

const TWO_ITEMS = [
  { remote_key: "1", path: "/Show/e01.mkv", name: "e01.mkv", size: 10, is_dir: false },
  { remote_key: "2", path: "/Show/e02.mkv", name: "e02.mkv", size: 20, is_dir: false },
];

function setup({
  mode = "relay",
  sourceProvider = "baidu",
  targetProvider = "quark",
  sourceSaveDir = "/relay/show",
  downloadEnabled = true,
  sameAccount = false,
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

function makeRegistry({ probeItems = [TWO_ITEMS[0]], transfer = null, can = () => true } = {}) {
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
  return { calls, registry: { get: () => client, can } };
}

function makeRunner(db, registry, { notifier = { send: async () => {} }, log = null } = {}) {
  return createRunner({ db, registry, notifier, decryptCredential: () => "cookie", log });
}

function itemRow(db, subId, key) {
  return db.prepare("SELECT * FROM items WHERE subscription_id=? AND remote_key=?").get(subId, key);
}

const SOURCE_PATH = "/relay/show/Show/e01.mkv";
const TARGET_PATH = "/dst/show/Show/e01.mkv";

// Seeds the state the relay worker leaves behind: item still
// save_status='pending'/relay_status='queued' (the runner never clears it on
// failure) plus a job that reached `state`.
function seedJob(db, subId, accountsPair, state) {
  const item = items.upsert(db, subId, {
    remoteKey: "1", path: "/Show/e01.mkv", name: "e01.mkv", size: 10, isDir: false,
  });
  items.updateRelay(db, item.id, "queued", SOURCE_PATH);
  const jobId = relays.create(db, {
    itemId: item.id,
    subscriptionId: subId,
    sourceProvider: "baidu",
    sourceAccountId: accountsPair.sourceAccount,
    targetProvider: "quark",
    targetAccountId: accountsPair.targetAccount,
    sourcePath: SOURCE_PATH,
    targetPath: TARGET_PATH,
    stagingPath: `/downloads/.relay/${item.id}/e01.mkv`,
  });
  relays.update(db, jobId, {
    state, handle: "h-9", bytes_done: 4, bytes_total: 10, attempts: 3, error: "boom", next_retry_at: 99,
  });
  return { itemId: item.id, jobId };
}

test("relay creates a relay job into the target dir", async () => {
  const { db, subId, sourceAccount, targetAccount } = setup();
  const { registry, calls } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.discovered, 1);
  assert.equal(summary.newItems, 1);
  assert.equal(summary.relayed, 1);
  assert.equal(summary.saved, 0);
  assert.equal(summary.failed, 0);

  const transfer = calls.find((call) => call.path === "/v1/share/transfer");
  assert.equal(transfer.body.target_dir, "/relay/show");

  const item = itemRow(db, subId, "1");
  const jobs = relays.list(db);
  assert.equal(jobs.length, 1);
  const job = jobs[0];
  assert.equal(job.item_id, item.id);
  assert.equal(job.subscription_id, subId);
  assert.equal(job.source_provider, "baidu");
  assert.equal(job.source_account_id, sourceAccount);
  assert.equal(job.target_provider, "quark");
  assert.equal(job.target_account_id, targetAccount);
  assert.equal(job.source_path, "/relay/show/Show/e01.mkv");
  assert.equal(job.target_path, "/dst/show/Show/e01.mkv");
  assert.equal(job.staging_path, `/downloads/.relay/${item.id}/e01.mkv`);
  assert.equal(job.state, "queued");

  assert.equal(item.save_status, "pending", "saved_path is only written after the upload");
  assert.equal(item.saved_path, null);
  assert.equal(item.relay_status, "queued");
  assert.equal(item.source_saved_path, "/relay/show/Show/e01.mkv");
  assert.equal(runs.get(db, summary.runId).status, "ok");
});

test("relay does not queue a download even when download_enabled", async () => {
  const { db, subId } = setup({ downloadEnabled: true });
  const { registry } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.relayed, 1);
  assert.equal(downloads.list(db).length, 0);
  assert.equal(itemRow(db, subId, "1").download_status, "disabled");
});

test("explicit relay on one account still relays instead of saving natively", async () => {
  const { db, subId } = setup({
    mode: "relay",
    sourceProvider: "baidu",
    targetProvider: "baidu",
    sameAccount: true,
  });
  const { registry } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.saved, 0);
  assert.equal(summary.relayed, 1);
  assert.equal(relays.list(db).length, 1);
  assert.equal(itemRow(db, subId, "1").save_status, "pending");
});

test("auto across accounts resolves to relay", async () => {
  const { db, subId } = setup({ mode: "auto" });
  const { registry } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.relayed, 1);
  assert.equal(summary.saved, 0);
  assert.equal(relays.list(db).length, 1);
});

test("auto on one provider/account resolves to native", async () => {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "runner-")), "hub.db") });
  const sourceAccount = accounts.create(db, { provider: "baidu", name: "src", credentialEnc: "enc" });
  const subId = subs.create(db, {
    sourceProvider: "baidu", sourceAccountId: sourceAccount,
    targetProvider: "baidu", targetAccountId: sourceAccount,
    name: "same", shareUrl: "u", targetDir: "/dst/show", transferMode: "auto",
  });
  const { registry } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.saved, 1);
  assert.equal(summary.relayed, 0);
  assert.equal(relays.list(db).length, 0);
});

test("relay skips are recorded without creating a relay job", async () => {
  const { db, subId } = setup();
  const { registry } = makeRegistry({
    probeItems: TWO_ITEMS,
    transfer: () => ({
      saved: [{ remote_key: "1", path: "/relay/show/Show/e01.mkv" }],
      skipped: [{ remote_key: "2", reason: "unavailable" }],
    }),
  });
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.relayed, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.failed, 0);
  assert.equal(relays.list(db).length, 1, "only the saved key is relayed");

  const skipped = itemRow(db, subId, "2");
  assert.equal(skipped.save_status, "skipped");
  assert.equal(skipped.save_error, "unavailable");
  assert.equal(skipped.relay_status, "disabled");
});

test("a saved path outside source_save_dir fails the item and creates no relay job", async () => {
  const { db, subId } = setup();
  const { registry } = makeRegistry({
    transfer: () => ({ saved: [{ remote_key: "1", path: "/elsewhere/e01.mkv" }], skipped: [] }),
  });
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.relayed, 0);
  assert.equal(summary.saved, 0);
  assert.equal(summary.failed, 1);
  assert.equal(relays.list(db).length, 0);
  assert.equal(runs.get(db, summary.runId).status, "partial");

  const item = itemRow(db, subId, "1");
  assert.equal(item.save_status, "failed");
  assert.match(item.save_error, /\/elsewhere\/e01\.mkv/);
  assert.equal(item.relay_status, "disabled");
});

test("a saved path equal to source_save_dir fails as an escape", async () => {
  const { db, subId } = setup();
  const { registry } = makeRegistry({
    transfer: () => ({ saved: [{ remote_key: "1", path: "/relay/show" }], skipped: [] }),
  });
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.failed, 1);
  assert.equal(summary.relayed, 0);
  assert.equal(relays.list(db).length, 0);
  assert.equal(itemRow(db, subId, "1").save_status, "failed");
});

test("relay without source_save_dir fails the run instead of transferring", async () => {
  const { db, subId } = setup({ sourceSaveDir: null, mode: "auto" });
  const { registry, calls } = makeRegistry();
  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.match(summary.error, /source_save_dir/);
  assert.equal(calls.length, 0);
  assert.equal(runs.get(db, summary.runId).status, "failed");
});

test("the second relay run does not re-transfer or re-create jobs", async () => {
  const { db, subId } = setup();
  const { registry, calls } = makeRegistry();
  const runner = makeRunner(db, registry);

  const first = await runner.run(subId, "manual");
  assert.equal(first.relayed, 1);

  const second = await runner.run(subId, "cron");
  assert.equal(second.newItems, 0);
  assert.equal(second.relayed, 0);
  assert.equal(relays.list(db).length, 1, "relay_create is idempotent per item");
  assert.equal(calls.filter((call) => call.path === "/v1/share/transfer").length, 1);
});

test("relay requeues a failed job without transferring again", async () => {
  const { db, subId, sourceAccount, targetAccount } = setup();
  const { jobId } = seedJob(db, subId, { sourceAccount, targetAccount }, "failed");
  const { registry, calls } = makeRegistry();

  const summary = await makeRunner(db, registry).run(subId, "cron");

  assert.equal(calls.filter((call) => call.path === "/v1/share/transfer").length, 0,
    "the source copy already exists, so the key is not transferred again");
  assert.deepEqual(calls.map((call) => call.path), ["/v1/share/probe"], "no mkdir either: nothing to transfer");

  const job = relays.get(db, jobId);
  assert.equal(job.state, "queued");
  assert.equal(job.attempts, 0);
  assert.equal(job.handle, null);
  assert.equal(job.bytes_done, 0);
  assert.equal(job.bytes_total, null);
  assert.equal(job.next_retry_at, null);
  assert.equal(job.error, null);
  assert.equal(job.source_path, SOURCE_PATH);
  assert.equal(job.target_path, TARGET_PATH);
  assert.equal(job.staging_path, `/downloads/.relay/${job.item_id}/e01.mkv`);

  const item = itemRow(db, subId, "1");
  assert.equal(item.relay_status, "queued");
  assert.equal(item.source_saved_path, SOURCE_PATH);
  assert.equal(item.save_status, "pending");

  assert.equal(summary.relayed, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.saved, 0);
  assert.equal(runs.get(db, summary.runId).status, "ok");
});

test("a canceled relay job is never resurrected by the next scheduled run", async () => {
  const { db, subId } = setup();
  const { registry, calls } = makeRegistry();
  const runner = makeRunner(db, registry);

  const first = await runner.run(subId, "manual");
  assert.equal(first.relayed, 1);
  const [job] = relays.list(db);

  await applyRelayAction(db, job.id, "cancel");
  let item = itemRow(db, subId, "1");
  assert.equal(item.save_status, "skipped");
  assert.equal(item.save_error, "relay canceled");
  assert.equal(item.relay_status, "canceled");

  const second = await runner.run(subId, "cron");
  assert.equal(second.newItems, 0, "a skipped item is known to the runner");
  assert.equal(second.relayed, 0);
  assert.equal(calls.filter((call) => call.path === "/v1/share/transfer").length, 1,
    "the canceled key is not transferred again");
  assert.equal(relays.get(db, job.id).state, "canceled", "the canceled job stays terminal");
  item = itemRow(db, subId, "1");
  assert.equal(item.save_status, "skipped");
  assert.equal(item.relay_status, "canceled");

  // An explicit retry reopens the canceled job and re-arms the item, but the
  // scheduler must not do this on its own (asserted above).
  await applyRelayAction(db, job.id, "retry");
  assert.equal(relays.get(db, job.id).state, "queued");
  item = itemRow(db, subId, "1");
  assert.equal(item.save_status, "pending");
  assert.equal(item.relay_status, "queued");

  const third = await runner.run(subId, "cron");
  assert.equal(third.relayed, 0, "the queued job is in flight, not re-transferred");
  assert.equal(third.newItems, 0);
  assert.equal(calls.filter((call) => call.path === "/v1/share/transfer").length, 1);
});

test("a canceled job whose item was left pending is marked skipped, not re-transferred", async () => {
  const { db, subId, sourceAccount, targetAccount } = setup();
  const { jobId } = seedJob(db, subId, { sourceAccount, targetAccount }, "canceled");
  const { registry, calls } = makeRegistry();

  const summary = await makeRunner(db, registry).run(subId, "cron");

  assert.equal(calls.filter((call) => call.path === "/v1/share/transfer").length, 0);
  assert.equal(summary.relayed, 0);
  assert.equal(summary.skipped, 1);
  const item = itemRow(db, subId, "1");
  assert.equal(item.save_status, "skipped");
  assert.equal(item.save_error, "relay canceled");
  assert.equal(item.relay_status, "canceled");
  assert.equal(relays.get(db, jobId).state, "canceled");
});

test("relay skips an active job", async () => {  const { db, subId, sourceAccount, targetAccount } = setup();
  const { jobId } = seedJob(db, subId, { sourceAccount, targetAccount }, "downloading");
  const { registry, calls } = makeRegistry();

  const summary = await makeRunner(db, registry).run(subId, "cron");

  assert.equal(calls.filter((call) => call.path !== "/v1/share/probe").length, 0);
  assert.equal(summary.newItems, 0);
  assert.equal(summary.relayed, 0);
  assert.equal(summary.saved, 0);
  assert.equal(summary.skipped, 0);
  assert.equal(summary.failed, 0);
  assert.equal(summary.discovered, 1);

  const job = relays.get(db, jobId);
  assert.equal(job.state, "downloading", "an active job is left to the worker");
  assert.equal(job.attempts, 3);
  assert.equal(job.handle, "h-9");
});

test("relay creates the source directory before transferring", async () => {
  const { db, subId } = setup();
  const { registry, calls } = makeRegistry();

  const summary = await makeRunner(db, registry).run(subId, "manual");

  assert.equal(summary.relayed, 1);
  assert.deepEqual(calls.map((call) => call.path),
    ["/v1/share/probe", "/v1/own/mkdir", "/v1/share/transfer"]);
  const mkdir = calls.find((call) => call.path === "/v1/own/mkdir");
  assert.equal(mkdir.method, "POST");
  assert.equal(mkdir.body.path, "/relay/show");
  assert.equal(mkdir.body.credential, "cookie");
});

test("relay fails clearly when own.mkdir is unsupported", async () => {
  const { db, subId } = setup();
  const { registry, calls } = makeRegistry({
    can: (provider, capability) => !(provider === "baidu" && capability === "own.mkdir"),
  });

  const summary = await makeRunner(db, registry).run(subId, "manual");

  // CapabilityUnsupported carries CAPABILITY_UNSUPPORTED; the run row keeps its
  // message, so the message prefix is what is observable here.
  assert.match(summary.error, /^own\.mkdir: baidu$/);
  assert.equal(calls.filter((call) => call.path === "/v1/share/transfer").length, 0);
  assert.equal(calls.filter((call) => call.path === "/v1/own/mkdir").length, 0);

  const run = runs.get(db, summary.runId);
  assert.equal(run.status, "failed");
  assert.equal(run.error, "own.mkdir: baidu");

  const item = itemRow(db, subId, "1");
  assert.equal(item.relay_status, "disabled", "the item is not left queued");
  assert.equal(item.save_status, "pending");
  assert.equal(relays.list(db).length, 0);
});
