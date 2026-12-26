import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as items from "../../src/db/repositories/items.mjs";
import * as downloads from "../../src/db/repositories/downloads.mjs";
import { createDownloadWorker } from "../../src/pipeline/download-worker.mjs";
import { applyDownloadAction } from "../../src/web/routes/downloads.mjs";

const GIB = 1024 ** 3;
const START = 1_700_000_000_000;

function setup({ accountStatus = "ok", remotePath = "/Show/e01.mkv" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "dlw-"));
  const downloadRoot = join(root, "downloads");
  const { db } = openDb({ path: join(root, "hub.db") });
  const accountId = accounts.create(db, {
    provider: "baidu", name: "main", credentialEnc: "enc", status: accountStatus,
  });
  const subId = subs.create(db, {
    sourceProvider: "baidu",
    sourceAccountId: accountId,
    targetProvider: "baidu",
    targetAccountId: accountId,
    name: "show",
    shareUrl: "https://example.com/s/1",
    targetDir: "/dst",
    transferMode: "native",
    cron: "0 3 * * *",
  });
  const env = { db, root, downloadRoot, accountId, subId };
  return { ...env, ...addDownload(env, { key: "1", name: "e01.mkv", remotePath }) };
}

function addDownload(env, { key, name, remotePath = `/Show/${name}` }) {
  const item = items.upsert(env.db, env.subId, {
    remoteKey: key, path: remotePath, name, size: 10, isDir: false,
  });
  const downloadId = downloads.create(env.db, {
    itemId: item.id, provider: "baidu", accountId: env.accountId, remotePath,
  });
  return { itemId: item.id, downloadId, remotePath };
}

function makeFake({
  can = () => true,
  downloadStart = () => ({ handle: "d-1" }),
  downloadPoll = () => ({ state: "done", bytes_done: 10, bytes_total: 10 }),
  cancelCall = () => ({ ok: true }),
} = {}) {
  const calls = [];
  const client = {
    async call(method, path, body) {
      calls.push({ method, path, body });
      if (/^\/v1\/own\/download\/[^/]+\/cancel$/.test(path)) return cancelCall(path);
      if (path === "/v1/own/download") return downloadStart();
      if (path.startsWith("/v1/own/download/")) return downloadPoll();
      throw new Error(`unexpected ${path}`);
    },
  };
  return { calls, registry: { get: () => client, can } };
}

function makeWorker(env, registry, overrides = {}) {
  const sent = [];
  const clock = { t: START };
  const free = { value: Number.POSITIVE_INFINITY };
  const worker = createDownloadWorker({
    db: env.db,
    registry,
    notifier: { send: async (event) => { sent.push(event); } },
    downloadRoot: env.downloadRoot,
    decryptCredential: (enc) => `cookie:${enc}`,
    now: () => clock.t,
    freeBytes: () => free.value,
    ...overrides,
  });
  return { worker, sent, clock, free };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (predicate()) return;
    await new Promise((done) => setImmediate(done));
  }
  throw new Error("waitFor timed out");
}

test("download succeeds over two ticks and records the local path", async () => {
  const env = setup();
  const { registry, calls } = makeFake();
  const { worker, sent } = makeWorker(env, registry);
  const localPath = join(env.downloadRoot, "Show", "e01.mkv");

  await worker.tick();
  let row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "running");
  assert.equal(row.handle, "d-1");
  assert.equal(row.local_path, localPath);
  assert.equal(items.get(env.db, env.itemId).download_status, "downloading");

  const start = calls.find((call) => call.path === "/v1/own/download");
  assert.equal(start.method, "POST");
  assert.equal(start.body.credential, "cookie:enc");
  assert.equal(start.body.remote_path, "/Show/e01.mkv");
  assert.equal(start.body.dest_path, localPath);

  await worker.tick();
  row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "done");
  assert.equal(row.handle, "d-1");
  const item = items.get(env.db, env.itemId);
  assert.equal(item.download_status, "done");
  assert.equal(item.local_path, localPath);
  assert.equal(sent.length, 0);

  assert.deepEqual(calls.map((call) => call.path), [
    "/v1/own/download",
    "/v1/own/download/d-1",
  ]);
});

test("download failures retry with backoff and fail terminally on the third attempt", async () => {
  const env = setup();
  const { registry, calls } = makeFake({
    downloadStart: () => { throw new Error("start boom"); },
  });
  const { worker, sent, clock } = makeWorker(env, registry);

  await worker.tick();
  let row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "queued");
  assert.equal(row.attempts, 1);
  assert.equal(row.handle, null);
  assert.equal(row.next_retry_at, START + 30_000);
  assert.match(row.error, /start boom/);
  assert.equal(items.get(env.db, env.itemId).download_status, "queued");

  clock.t = row.next_retry_at;
  await worker.tick();
  row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "queued");
  assert.equal(row.attempts, 2);
  assert.equal(row.next_retry_at, clock.t + 60_000);
  assert.equal(sent.length, 0);

  clock.t = row.next_retry_at;
  await worker.tick();
  row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "failed");
  assert.equal(row.attempts, 3);
  assert.equal(row.next_retry_at, null);
  assert.equal(items.get(env.db, env.itemId).download_status, "failed");

  const failures = sent.filter((event) => event.kind === "download_failed");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].itemId, env.itemId);
  assert.match(failures[0].error, /start boom/);

  clock.t += 3_600_000;
  await worker.tick();
  assert.equal(calls.length, 3, "a failed download is never claimed again");
});

test("a download poll failure counts as an attempt", async () => {
  const env = setup();
  const { registry, calls } = makeFake({
    downloadPoll: () => ({ state: "failed", error: "poll boom" }),
  });
  const { worker } = makeWorker(env, registry);

  await worker.tick();
  await worker.tick();

  const row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "queued");
  assert.equal(row.attempts, 1);
  assert.match(row.error, /poll boom/);
  assert.equal(calls.filter((call) => call.path === "/v1/own/download").length, 1);
});

test("a cancel during the adapter poll is not overwritten by the download result", async () => {
  const env = setup();
  let release;
  const gate = new Promise((done) => { release = done; });
  const { registry, calls } = makeFake({
    downloadPoll: () => gate.then(() => ({ state: "done", bytes_done: 10, bytes_total: 10 })),
  });
  const logs = [];
  const { worker } = makeWorker(env, registry, {
    log: (level, event) => logs.push(event),
  });

  await worker.tick(); // running
  assert.equal(downloads.get(env.db, env.downloadId).state, "running");

  const inFlight = worker.tick();
  await waitFor(() => calls.some((call) => call.path === "/v1/own/download/d-1"));

  // The operator cancels while the adapter poll is still awaiting.
  downloads.update(env.db, env.downloadId, { state: "canceled", handle: null });
  items.setDownload(env.db, env.itemId, "canceled");
  release();
  await inFlight;

  const row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "canceled", "the cancel is not overwritten by the poll result");
  assert.equal(row.handle, null);
  assert.equal(items.get(env.db, env.itemId).download_status, "canceled");
  assert.ok(logs.includes("download.cancel_race"));
  assert.deepEqual(
    calls.filter((call) => call.path === "/v1/own/download/d-1/cancel").map((call) => call.method),
    ["POST"],
    "the lost-race branch stops the adapter handle it can no longer track",
  );
});

test("a cancel of an in-flight download cancels the adapter handle and drops the row", async () => {
  const env = setup();
  let starts = 0;
  let failCancel = false;
  const { registry, calls } = makeFake({
    downloadStart: () => ({ handle: `d-${++starts}` }),
    cancelCall: () => {
      if (failCancel) throw new Error("cancel boom");
      return { ok: true };
    },
  });
  const logs = [];
  const { worker } = makeWorker(env, registry, {
    log: (level, event) => logs.push(event),
  });

  await worker.tick(); // running: handle d-1 is in flight
  assert.equal(downloads.get(env.db, env.downloadId).state, "running");

  // The cancel route flips the row; the adapter transfer keeps running.
  downloads.update(env.db, env.downloadId, { state: "canceled" });
  items.setDownload(env.db, env.itemId, "canceled");

  let mark = calls.length;
  await worker.tick();
  let issued = calls.slice(mark);
  assert.deepEqual(issued.map((call) => call.path), ["/v1/own/download/d-1/cancel"]);
  assert.equal(issued[0].method, "POST");
  assert.equal(downloads.get(env.db, env.downloadId).state, "canceled");
  assert.equal(items.get(env.db, env.itemId).download_status, "canceled");

  mark = calls.length;
  await worker.tick();
  assert.equal(calls.length, mark, "a dropped download is never polled again");

  // A failing cancel is swallowed: the row is still dropped from `active`.
  const second = addDownload(env, { key: "2", name: "e02.mkv" });
  await worker.tick();
  assert.equal(downloads.get(env.db, second.downloadId).state, "running");
  downloads.update(env.db, second.downloadId, { state: "canceled" });
  items.setDownload(env.db, second.itemId, "canceled");
  failCancel = true;

  mark = calls.length;
  await worker.tick();
  issued = calls.slice(mark);
  assert.deepEqual(issued.map((call) => call.path), ["/v1/own/download/d-2/cancel"]);
  assert.ok(logs.includes("download.cancel_failed"));
  assert.equal(downloads.get(env.db, second.downloadId).state, "canceled");

  mark = calls.length;
  await worker.tick();
  assert.equal(calls.length, mark, "a failed cancel is not retried");
});

test("retrying a downloading row cancels the old handle before one new start", async () => {
  const env = setup();
  let starts = 0;
  const { registry, calls } = makeFake({
    downloadStart: () => ({ handle: `d-${++starts}` }),
    downloadPoll: () => ({ state: "running", bytes_done: 5, bytes_total: 10 }),
  });
  const { worker } = makeWorker(env, registry);

  await worker.tick();
  assert.equal(downloads.get(env.db, env.downloadId).state, "running");
  assert.equal(starts, 1);

  await applyDownloadAction(env.db, env.downloadId, "retry", {
    registry,
    decryptCredential: (enc) => `cookie:${enc}`,
  });

  const cancels = calls.filter((call) => /\/v1\/own\/download\/d-1\/cancel$/.test(call.path));
  assert.equal(cancels.length, 1, "the in-flight adapter handle is canceled once");
  assert.equal(cancels[0].method, "POST");
  assert.equal(cancels[0].body.credential, "cookie:enc");
  let row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "queued");
  assert.equal(row.handle, null);
  assert.equal(items.get(env.db, env.itemId).download_status, "queued");

  await worker.tick();
  row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "running");
  assert.equal(row.handle, "d-2");
  assert.equal(starts, 2, "only one replacement transfer is started");
  assert.equal(calls.filter((call) => call.path === "/v1/own/download").length, 2);
});

test("an external retry of an active download cancels the worker's handle first", async () => {
  const env = setup();
  let starts = 0;
  const { registry, calls } = makeFake({
    downloadStart: () => ({ handle: `d-${++starts}` }),
    downloadPoll: () => ({ state: "running", bytes_done: 5, bytes_total: 10 }),
  });
  const { worker } = makeWorker(env, registry);

  await worker.tick();
  assert.equal(downloads.get(env.db, env.downloadId).state, "running");

  // What the MCP retry tool writes: the row is queued, the worker's in-memory
  // handle is untouched.
  downloads.update(env.db, env.downloadId, { state: "queued", handle: null });
  items.setDownload(env.db, env.itemId, "queued");

  await worker.tick();
  assert.equal(
    calls.filter((call) => call.path === "/v1/own/download/d-1/cancel").length,
    1,
    "the still-live adapter handle is canceled",
  );
  const row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "running");
  assert.equal(row.handle, "d-2");
  assert.equal(starts, 2, "exactly one replacement transfer starts");
});

test("an account that is not ok is never claimed", async () => {
  const env = setup({ accountStatus: "auth_error" });
  const { registry, calls } = makeFake();
  const { worker } = makeWorker(env, registry);

  await worker.tick();

  assert.equal(downloads.get(env.db, env.downloadId).state, "queued");
  assert.equal(calls.length, 0);
});

test("a missing own.download capability fails the row without an adapter call", async () => {
  const env = setup();
  const { registry, calls } = makeFake({ can: () => false });
  const { worker } = makeWorker(env, registry);

  await worker.tick();

  const row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "failed");
  assert.match(row.error, /own\.download: baidu/);
  assert.equal(row.handle, null);
  assert.equal(calls.length, 0);
  assert.equal(items.get(env.db, env.itemId).download_status, "failed");
});

test("a remote_path containing .. never escapes downloadRoot", async () => {
  const env = setup({ remotePath: "/Show/../../etc/passwd" });
  const { registry, calls } = makeFake();
  const { worker } = makeWorker(env, registry);

  await worker.tick();

  const row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "failed", "an escaping path is terminal, not retried");
  assert.match(row.error, /Show\/\.\.\/\.\.\/etc\/passwd/, "the error names the rejected path");
  assert.equal(row.local_path, null, "no destination is recorded for a rejected path");
  assert.equal(calls.length, 0, "a rejected path never reaches the adapter");
  assert.equal(items.get(env.db, env.itemId).download_status, "failed");
});

test("recovery requeues a download left running", () => {
  const env = setup();
  downloads.update(env.db, env.downloadId, { state: "running", handle: "h-9", bytes_done: 4 });
  const { registry } = makeFake();

  makeWorker(env, registry);

  const row = downloads.get(env.db, env.downloadId);
  assert.equal(row.state, "queued");
  assert.equal(row.handle, null);
});

test("at most one download runs per provider and account", async () => {
  const env = setup();
  const second = addDownload(env, { key: "2", name: "e02.mkv" });
  let pollState = "running";
  const { registry, calls } = makeFake({
    downloadPoll: () => ({ state: pollState, bytes_done: 5 }),
  });
  const { worker } = makeWorker(env, registry);

  await worker.tick();
  assert.equal(downloads.get(env.db, env.downloadId).state, "running");

  await worker.tick();
  assert.equal(downloads.get(env.db, second.downloadId).state, "queued",
    "the second queued row waits for the active one");
  assert.equal(calls.filter((call) => call.path === "/v1/own/download").length, 1);

  pollState = "done";
  await worker.tick();
  assert.equal(downloads.get(env.db, env.downloadId).state, "done");
  assert.equal(downloads.get(env.db, second.downloadId).state, "running",
    "the next queued row is only claimed once the active one finished");
  assert.equal(calls.filter((call) => call.path === "/v1/own/download").length, 2);
});

test("downloads pause below the disk watermark and notify once", async () => {
  const env = setup();
  const { registry, calls } = makeFake();
  const { worker, sent, free } = makeWorker(env, registry);

  free.value = 1 * GIB; // below the 10 GiB download watermark
  await worker.tick();
  await worker.tick();

  assert.equal(downloads.get(env.db, env.downloadId).state, "queued");
  assert.equal(calls.length, 0);
  const low = sent.filter((event) => event.kind === "disk_low");
  assert.equal(low.length, 1);
  assert.equal(low[0].minFreeBytes, 10 * GIB);

  free.value = Number.POSITIVE_INFINITY;
  await worker.tick();
  assert.equal(downloads.get(env.db, env.downloadId).state, "running");
});

test("a rejecting notifier never changes the download state", async () => {
  const env = setup();
  const { registry } = makeFake({
    downloadStart: () => { throw new Error("start boom"); },
  });
  const { worker, clock } = makeWorker(env, registry, {
    notifier: { send: async () => { throw new Error("webhook down"); } },
  });

  await worker.tick();
  const row = downloads.get(env.db, env.downloadId);
  clock.t = row.next_retry_at + 60_000;
  await worker.tick();
  clock.t += 1_000_000;
  await worker.tick();

  assert.equal(downloads.get(env.db, env.downloadId).state, "failed");
  assert.equal(items.get(env.db, env.itemId).download_status, "failed");
});

test("a completed download feeds the batch-wake accumulator with its subscription", async () => {
  const env = setup();
  const { registry } = makeFake();
  const notes = [];
  const { worker } = makeWorker(env, registry, {
    batchWake: { noteDownload: (event) => notes.push(event) },
  });

  await worker.tick();
  await worker.tick();

  assert.equal(notes.length, 1);
  assert.equal(notes[0].subscriptionId, env.subId);
  assert.equal(notes[0].itemId, env.itemId);
});
