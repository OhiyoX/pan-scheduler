import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as items from "../../src/db/repositories/items.mjs";
import * as relays from "../../src/db/repositories/relays.mjs";
import { createRelayWorker, moveFile, sweepRelayStaging } from "../../src/pipeline/relay-worker.mjs";
import { applyRelayAction } from "../../src/web/routes/relays.mjs";
import { safeLocalPath, sanitizeSegment } from "../../src/util/paths.mjs";

const GIB = 1024 ** 3;
const SOURCE_PATH = "/relay/e01.mkv";
const TARGET_PATH = "/dst/Show/e01.mkv";
const START = 1_700_000_000_000;

function setup({
  keepSourceCopy = false,
  downloadEnabled = false,
  downloadSubdir = null,
  name = "show",
  targetDir = "/dst",
  sourceSaveDir = "/relay",
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "relayw-"));
  const downloadRoot = join(root, "downloads");
  mkdirSync(downloadRoot, { recursive: true });
  const { db } = openDb({ path: join(root, "hub.db") });
  const sourceAccountId = accounts.create(db, { provider: "baidu", name: "src", credentialEnc: "src-enc" });
  const targetAccountId = accounts.create(db, { provider: "quark", name: "dst", credentialEnc: "dst-enc" });
  const subId = subs.create(db, {
    sourceProvider: "baidu",
    sourceAccountId,
    targetProvider: "quark",
    targetAccountId,
    name,
    shareUrl: "https://example.com/s/1",
    targetDir,
    sourceSaveDir,
    transferMode: "relay",
    keepSourceCopy,
    downloadEnabled,
    downloadSubdir,
    cron: "0 3 * * *",
  });
  const env = { db, root, downloadRoot, subId, sourceAccountId, targetAccountId, sourceSaveDir };
  return { ...env, ...addJob(env, { key: "1", name: "e01.mkv" }) };
}

function addJob(env, { key, name, sourcePath = null, targetPath = null }) {
  const srcPath = sourcePath ?? `/relay/${name}`;
  const dstPath = targetPath ?? `/dst/Show/${name}`;
  const item = items.upsert(env.db, env.subId, {
    remoteKey: key, path: `/Show/${name}`, name, size: 10, isDir: false,
  });
  items.updateRelay(env.db, item.id, "queued", srcPath);
  const jobId = relays.create(env.db, {
    itemId: item.id,
    subscriptionId: env.subId,
    sourceProvider: "baidu",
    sourceAccountId: env.sourceAccountId,
    targetProvider: "quark",
    targetAccountId: env.targetAccountId,
    sourcePath: srcPath,
    targetPath: dstPath,
    stagingPath: join(env.downloadRoot, ".relay", String(item.id), name),
  });
  return {
    itemId: item.id,
    jobId,
    stagingPath: resolve(join(env.downloadRoot, ".relay", String(item.id), name)),
    sourcePath: srcPath,
    targetPath: dstPath,
  };
}

function touchStaging(stagingPath) {
  mkdirSync(dirname(stagingPath), { recursive: true });
  writeFileSync(stagingPath, "partial");
}

// A per-job staging directory (`<downloadRoot>/.relay/<itemId>`).
function stagingDirOf(env, itemId = env.itemId) {
  return join(env.downloadRoot, ".relay", String(itemId));
}

function failRename() {
  const error = new Error("EXDEV: cross-device link not permitted");
  error.code = "EXDEV";
  throw error;
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (predicate()) return;
    await new Promise((done) => setImmediate(done));
  }
  throw new Error("waitFor timed out");
}

function makeFake({
  can = () => true,
  downloadStart = () => ({ handle: "d-1" }),
  downloadPoll = () => ({ state: "done", bytes_done: 10, bytes_total: 10 }),
  uploadStart = () => ({ handle: "u-1" }),
  uploadPoll = () => ({ state: "done", bytes_done: 10, bytes_total: 10 }),
  removeCall = () => ({ ok: true }),
  cancelCall = () => ({ ok: true }),
} = {}) {
  const calls = [];
  const clients = new Map();
  const clientFor = (provider) => {
    if (!clients.has(provider)) {
      clients.set(provider, {
        async call(method, path, body) {
          calls.push({ provider, method, path, body });
          if (/^\/v1\/own\/(?:upload|download)\/[^/]+\/cancel$/.test(path)) return cancelCall(path);
          if (path === "/v1/own/download") return downloadStart();
          if (path.startsWith("/v1/own/download/")) return downloadPoll();
          if (path === "/v1/own/upload") return uploadStart();
          if (path.startsWith("/v1/own/upload/")) return uploadPoll();
          if (path === "/v1/own/remove") return removeCall();
          throw new Error(`unexpected ${provider} ${path}`);
        },
      });
    }
    return clients.get(provider);
  };
  return { calls, registry: { get: clientFor, can } };
}

function makeWorker(env, registry, overrides = {}) {
  const sent = [];
  const clock = { t: START };
  const free = { value: Number.POSITIVE_INFINITY };
  const worker = createRelayWorker({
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

test("relay downloads, uploads, saves the item and cleans the source copy", async () => {
  const env = setup();
  touchStaging(env.stagingPath);
  const { registry, calls } = makeFake();
  const { worker, sent } = makeWorker(env, registry);

  await worker.tick();
  assert.equal(relays.get(env.db, env.jobId).state, "downloading");
  await worker.tick();
  assert.equal(relays.get(env.db, env.jobId).state, "uploading");
  await worker.tick();

  const job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "uploaded");
  assert.equal(job.handle, "u-1");
  assert.equal(job.error, null);

  const item = items.get(env.db, env.itemId);
  assert.equal(item.save_status, "saved");
  assert.equal(item.saved_path, TARGET_PATH);
  assert.equal(item.relay_status, "done");
  assert.equal(item.source_saved_path, SOURCE_PATH);

  assert.deepEqual(calls.map((call) => call.path), [
    "/v1/own/download",
    "/v1/own/download/d-1",
    "/v1/own/upload",
    "/v1/own/upload/u-1",
    "/v1/own/remove",
  ]);
  const download = calls[0];
  assert.equal(download.provider, "baidu");
  assert.equal(download.body.credential, "cookie:src-enc");
  assert.equal(download.body.remote_path, SOURCE_PATH);
  assert.equal(download.body.dest_path, env.stagingPath);
  const upload = calls.find((call) => call.path === "/v1/own/upload");
  assert.equal(upload.provider, "quark");
  assert.equal(upload.body.credential, "cookie:dst-enc");
  assert.equal(upload.body.local_path, env.stagingPath);
  assert.equal(upload.body.target_path, TARGET_PATH);
  const remove = calls.find((call) => call.path === "/v1/own/remove");
  assert.equal(remove.provider, "baidu");
  assert.deepEqual(remove.body.paths, [SOURCE_PATH]);

  assert.equal(existsSync(env.stagingPath), false, "staging is removed when download is disabled");
  assert.equal(existsSync(stagingDirOf(env)), false, "the empty per-job staging directory is removed");
  assert.equal(existsSync(join(env.downloadRoot, ".relay")), true, "the .relay root is kept");
  assert.equal(sent.length, 0, "a clean relay sends no notification");
});

test("keep_source_copy keeps the source copy and never calls own.remove", async () => {
  const env = setup({ keepSourceCopy: true });
  const { registry, calls } = makeFake();
  const { worker } = makeWorker(env, registry);

  await worker.tick();
  await worker.tick();
  await worker.tick();

  assert.equal(relays.get(env.db, env.jobId).state, "uploaded");
  assert.equal(calls.filter((call) => call.path === "/v1/own/remove").length, 0);
  assert.equal(items.get(env.db, env.itemId).save_status, "saved");
});

test("a failing own.remove leaves the relay uploaded, the item saved and notifies", async () => {
  const env = setup();
  const { registry, calls } = makeFake({
    removeCall: () => { throw new Error("remove boom"); },
  });
  const { worker, sent } = makeWorker(env, registry);

  await worker.tick();
  await worker.tick();
  await worker.tick();

  const job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "uploaded");
  assert.equal(job.error, null);
  const item = items.get(env.db, env.itemId);
  assert.equal(item.save_status, "saved");
  assert.equal(item.saved_path, TARGET_PATH);
  assert.equal(calls.filter((call) => call.path === "/v1/own/remove").length, 1);

  const cleanup = sent.filter((event) => event.kind === "relay_cleanup_failed");
  assert.equal(cleanup.length, 1);
  assert.equal(cleanup[0].relayId, env.jobId);
  assert.match(cleanup[0].error, /remove boom/);
});

test("own.remove is optional: an unsupported provider notifies and keeps the source", async () => {
  const env = setup();
  const { registry, calls } = makeFake({
    can: (provider, capability) => capability !== "own.remove",
  });
  const { worker, sent } = makeWorker(env, registry);

  await worker.tick();
  await worker.tick();
  await worker.tick();

  assert.equal(relays.get(env.db, env.jobId).state, "uploaded");
  assert.equal(calls.filter((call) => call.path === "/v1/own/remove").length, 0);
  const skipped = sent.filter((event) => event.kind === "relay_cleanup_skipped");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, "own.remove");
});

test("upload failure retries with exponential backoff and fails the job after three attempts", async () => {
  const env = setup();
  touchStaging(env.stagingPath);
  const { registry, calls } = makeFake({
    uploadPoll: () => ({ state: "failed", error: "upload boom" }),
  });
  const { worker, sent, clock } = makeWorker(env, registry);

  await worker.tick(); // claim + start download
  await worker.tick(); // download done -> start upload
  assert.equal(relays.get(env.db, env.jobId).state, "uploading");
  const firstFailureAt = clock.t;
  await worker.tick(); // upload poll fails

  let job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "downloaded", "an upload retry resumes from the staging file");
  assert.equal(job.attempts, 1);
  assert.equal(job.handle, null);
  assert.equal(job.next_retry_at, firstFailureAt + 30_000);
  assert.match(job.error, /upload boom/);
  assert.equal(existsSync(env.stagingPath), true, "the staging file survives a retry");

  clock.t = job.next_retry_at;
  await worker.tick(); // resume the upload from the staging file
  assert.equal(relays.get(env.db, env.jobId).state, "uploading");
  const secondFailureAt = clock.t;
  await worker.tick();
  job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "downloaded");
  assert.equal(job.attempts, 2);
  assert.equal(job.next_retry_at, secondFailureAt + 60_000);

  clock.t = job.next_retry_at;
  await worker.tick(); // resume the upload
  await worker.tick(); // third poll failure is terminal

  job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "failed");
  assert.equal(job.attempts, 3);
  assert.equal(job.next_retry_at, null);
  assert.equal(calls.filter((call) => call.path === "/v1/own/download").length, 1,
    "a failed upload never downloads the file again");
  const item = items.get(env.db, env.itemId);
  assert.equal(item.save_status, "failed");
  assert.equal(item.relay_status, "failed");
  assert.equal(sent.filter((event) => event.kind === "relay_failed").length, 1);
});

test("an upload that fails once resumes from the staging file and never downloads again", async () => {
  const env = setup();
  touchStaging(env.stagingPath);
  let uploadPolls = 0;
  const { registry, calls } = makeFake({
    uploadPoll: () => {
      uploadPolls += 1;
      return uploadPolls === 1
        ? { state: "failed", error: "upload boom" }
        : { state: "done", bytes_done: 10, bytes_total: 10 };
    },
  });
  const { worker, clock, sent } = makeWorker(env, registry);

  await worker.tick(); // claim + start download
  await worker.tick(); // download done -> start upload
  await worker.tick(); // upload poll fails once

  let job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "downloaded");
  assert.equal(job.attempts, 1);
  assert.match(job.error, /upload boom/);
  assert.equal(items.get(env.db, env.itemId).relay_status, "queued",
    "the item stays in flight during the backoff");

  clock.t = job.next_retry_at;
  await worker.tick(); // resume the upload from staging, no new download
  assert.equal(relays.get(env.db, env.jobId).state, "uploading");
  await worker.tick(); // upload poll succeeds

  job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "uploaded");
  assert.equal(job.error, null);
  const item = items.get(env.db, env.itemId);
  assert.equal(item.save_status, "saved");
  assert.equal(item.saved_path, TARGET_PATH);
  assert.equal(item.relay_status, "done");

  const countOf = (path) => calls.filter((call) => call.path === path).length;
  assert.equal(countOf("/v1/own/download"), 1, "the retry must not re-download");
  assert.equal(countOf("/v1/own/download/d-1"), 1);
  assert.equal(countOf("/v1/own/upload"), 2);
  assert.equal(countOf("/v1/own/upload/u-1"), 2);
  assert.equal(sent.filter((event) => event.kind === "relay_failed").length, 0);
});

test("an upload that fails to start retries from staging and never downloads again", async () => {
  const env = setup();
  touchStaging(env.stagingPath);
  let starts = 0;
  const { registry, calls } = makeFake({
    uploadStart: () => {
      starts += 1;
      if (starts === 1) throw new Error("upload start boom");
      return { handle: "u-1" };
    },
  });
  const { worker, clock } = makeWorker(env, registry);

  await worker.tick(); // claim + start download
  await worker.tick(); // download done -> upload start fails

  let job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "downloaded");
  assert.equal(job.attempts, 1);
  assert.match(job.error, /upload start boom/);

  clock.t = job.next_retry_at;
  await worker.tick(); // resume the upload from staging
  assert.equal(relays.get(env.db, env.jobId).state, "uploading");
  await worker.tick(); // upload poll succeeds

  job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "uploaded");
  const countOf = (path) => calls.filter((call) => call.path === path).length;
  assert.equal(countOf("/v1/own/download"), 1, "the retry must not re-download");
  assert.equal(countOf("/v1/own/upload"), 2);
  assert.equal(items.get(env.db, env.itemId).save_status, "saved");
});

test("recovery requeues a job left downloading", async () => {
  const env = setup();
  relays.update(env.db, env.jobId, { state: "downloading", handle: "h-9", bytes_done: 4 });
  const { registry, calls } = makeFake();

  const { worker } = makeWorker(env, registry);

  const job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "queued");
  assert.equal(job.handle, null);

  await worker.tick();
  assert.equal(relays.get(env.db, env.jobId).state, "downloading");
  assert.equal(calls.filter((call) => call.path === "/v1/own/download").length, 1);
  assert.equal(calls.find((call) => call.path === "/v1/own/download").body.remote_path, SOURCE_PATH);
});

test("recovery requeues a job left uploading and never touches failed or canceled jobs", async () => {
  const env = setup();
  const second = addJob(env, { key: "2", name: "e02.mkv" });
  const third = addJob(env, { key: "3", name: "e03.mkv" });
  relays.update(env.db, env.jobId, { state: "uploading", handle: "h-up" });
  relays.update(env.db, second.jobId, { state: "failed", error: "boom" });
  relays.update(env.db, third.jobId, { state: "canceled" });
  const { registry } = makeFake();

  makeWorker(env, registry);

  assert.equal(relays.get(env.db, env.jobId).state, "queued");
  assert.equal(relays.get(env.db, env.jobId).handle, null);
  assert.equal(relays.get(env.db, second.jobId).state, "failed");
  assert.equal(relays.get(env.db, third.jobId).state, "canceled");
});

test("recovery re-uploads an uploaded job whose item was never saved", async () => {
  const env = setup();
  touchStaging(env.stagingPath);
  relays.update(env.db, env.jobId, { state: "uploaded", handle: "u-old" });
  items.updateRelay(env.db, env.itemId, "uploading", SOURCE_PATH);
  const { registry, calls } = makeFake();

  const { worker } = makeWorker(env, registry);
  assert.equal(relays.get(env.db, env.jobId).state, "downloaded");

  await worker.tick();
  assert.equal(calls.filter((call) => call.path === "/v1/own/download").length, 0,
    "an already downloaded file is not downloaded again");
  assert.equal(calls.filter((call) => call.path === "/v1/own/upload").length, 1);
  assert.equal(relays.get(env.db, env.jobId).state, "uploading");

  await worker.tick();
  assert.equal(relays.get(env.db, env.jobId).state, "uploaded");
  const item = items.get(env.db, env.itemId);
  assert.equal(item.save_status, "saved");
  assert.equal(item.saved_path, TARGET_PATH);
});

test("recovery leaves an uploaded job alone once its item is saved", async () => {
  const env = setup();
  items.updateSave(env.db, env.itemId, { status: "saved", savedPath: TARGET_PATH });
  relays.update(env.db, env.jobId, { state: "uploaded", handle: "u-old" });
  const { registry } = makeFake();

  makeWorker(env, registry);

  assert.equal(relays.get(env.db, env.jobId).state, "uploaded");
});

test("a downloaded job without a staging file goes back to queued", async () => {
  const env = setup();
  relays.update(env.db, env.jobId, { state: "downloaded", handle: null });
  items.updateRelay(env.db, env.itemId, "uploading", SOURCE_PATH);
  const { registry, calls } = makeFake();

  const { worker } = makeWorker(env, registry);
  await worker.tick();

  const job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "queued");
  assert.equal(job.handle, null);
  assert.equal(items.get(env.db, env.itemId).relay_status, "queued",
    "the item does not stay stuck in flight after the requeue");
  assert.equal(calls.filter((call) => call.path === "/v1/own/upload").length, 0);
});

test("a second worker cannot start the same upload twice", async () => {
  const env = setup();
  touchStaging(env.stagingPath);
  relays.update(env.db, env.jobId, { state: "downloaded", handle: null });
  let release;
  const gate = new Promise((done) => { release = done; });
  const { registry, calls } = makeFake({
    uploadStart: () => gate.then(() => ({ handle: "u-1" })),
  });
  const first = makeWorker(env, registry);
  const second = makeWorker(env, registry);

  const inFlight = first.worker.tick();
  await waitFor(() => calls.some((call) => call.path === "/v1/own/upload"));
  assert.equal(relays.get(env.db, env.jobId).state, "uploading",
    "the downloaded row is claimed before the adapter call");

  const other = await second.worker.tick();
  assert.equal(other.claimed, 0);
  assert.equal(calls.filter((call) => call.path === "/v1/own/upload").length, 1,
    "an overlapping worker never starts a second upload");

  release();
  await inFlight;
  const job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "uploading");
  assert.equal(job.handle, "u-1");
  assert.equal(calls.filter((call) => call.path === "/v1/own/upload").length, 1);
});

test("a cancel during the download poll is kept and never starts an upload", async () => {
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

  await worker.tick(); // claim + start download; the job is now in flight
  assert.equal(relays.get(env.db, env.jobId).state, "downloading");

  const inFlight = worker.tick();
  await waitFor(() => calls.some((call) => call.path === "/v1/own/download/d-1"));

  // The operator cancels while the adapter poll is still awaiting.
  relays.update(env.db, env.jobId, { state: "canceled", handle: null });
  items.updateRelay(env.db, env.itemId, "canceled");
  release();
  await inFlight;

  const job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "canceled", "the cancel is not overwritten by the poll result");
  assert.equal(job.handle, null);
  assert.equal(items.get(env.db, env.itemId).relay_status, "canceled");
  assert.equal(calls.filter((call) => call.path === "/v1/own/upload").length, 0,
    "a canceled download never starts an upload");
  assert.ok(logs.includes("relay.cancel_race"));
  assert.deepEqual(
    calls.filter((call) => call.path === "/v1/own/download/d-1/cancel").map((call) => call.provider),
    ["baidu"],
    "the lost-race branch cancels the source handle",
  );
});

test("a cancel of an in-flight transfer cancels the adapter handle and drops the job", async () => {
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

  await worker.tick(); // claim + start download: handle d-1 is in flight
  assert.equal(relays.get(env.db, env.jobId).state, "downloading");

  // The cancel route flips the row; the adapter transfer keeps running.
  relays.update(env.db, env.jobId, { state: "canceled" });
  items.updateRelay(env.db, env.itemId, "canceled");

  let mark = calls.length;
  await worker.tick();
  let issued = calls.slice(mark);
  assert.deepEqual(issued.map((call) => call.path), ["/v1/own/download/d-1/cancel"]);
  assert.equal(issued[0].method, "POST");
  assert.equal(issued[0].provider, "baidu");
  assert.equal(relays.get(env.db, env.jobId).state, "canceled");
  assert.equal(items.get(env.db, env.itemId).relay_status, "canceled");

  mark = calls.length;
  await worker.tick();
  assert.equal(calls.length, mark, "a dropped job is never polled again");

  // A failing cancel is swallowed: the job is still dropped from `active`.
  const second = addJob(env, { key: "2", name: "e02.mkv" });
  await worker.tick();
  assert.equal(relays.get(env.db, second.jobId).state, "downloading");
  relays.update(env.db, second.jobId, { state: "canceled" });
  items.updateRelay(env.db, second.itemId, "canceled");
  failCancel = true;

  mark = calls.length;
  await worker.tick();
  issued = calls.slice(mark);
  assert.deepEqual(issued.map((call) => call.path), ["/v1/own/download/d-2/cancel"]);
  assert.ok(logs.includes("relay.cancel_failed"));
  assert.equal(relays.get(env.db, second.jobId).state, "canceled");

  mark = calls.length;
  await worker.tick();
  assert.equal(calls.length, mark, "a failed cancel is not retried");
});

test("retrying an uploading relay cancels the target handle and the worker restarts", async () => {
  const env = setup();
  touchStaging(env.stagingPath);
  let starts = 0;
  const { registry, calls } = makeFake({
    downloadStart: () => ({ handle: `d-${++starts}` }),
    uploadStart: () => ({ handle: "u-1" }),
    uploadPoll: () => ({ state: "running", bytes_done: 5, bytes_total: 10 }),
  });
  const { worker } = makeWorker(env, registry);

  await worker.tick(); // claim + start download
  await worker.tick(); // download done -> start upload
  assert.equal(relays.get(env.db, env.jobId).state, "uploading");
  assert.equal(starts, 1);

  await applyRelayAction(env.db, env.jobId, "retry", {
    registry,
    decryptCredential: (enc) => `cookie:${enc}`,
  });

  const cancels = calls.filter((call) => call.path === "/v1/own/upload/u-1/cancel");
  assert.equal(cancels.length, 1, "the in-flight upload handle is canceled once");
  assert.equal(cancels[0].provider, "quark", "the upload phase cancels on the target");
  assert.equal(cancels[0].method, "POST");
  assert.equal(cancels[0].body.credential, "cookie:dst-enc");
  let job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "queued");
  assert.equal(job.handle, null);
  const item = items.get(env.db, env.itemId);
  assert.equal(item.save_status, "pending");
  assert.equal(item.relay_status, "queued");

  await worker.tick();
  job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "downloading");
  assert.equal(job.handle, "d-2");
  assert.equal(starts, 2, "the worker starts exactly one replacement download");
});

test("an external retry of an uploading relay cancels the worker's handle first", async () => {
  const env = setup();
  touchStaging(env.stagingPath);
  let starts = 0;
  const { registry, calls } = makeFake({
    downloadStart: () => ({ handle: `d-${++starts}` }),
    uploadStart: () => ({ handle: "u-1" }),
    uploadPoll: () => ({ state: "running", bytes_done: 5, bytes_total: 10 }),
  });
  const { worker } = makeWorker(env, registry);

  await worker.tick();
  await worker.tick();
  assert.equal(relays.get(env.db, env.jobId).state, "uploading");

  // What the MCP retry tool writes: queued, while the worker still owns u-1.
  relays.update(env.db, env.jobId, { state: "queued", handle: null });
  items.updateRelay(env.db, env.itemId, "queued");

  await worker.tick();
  const cancels = calls.filter((call) => call.path === "/v1/own/upload/u-1/cancel");
  assert.equal(cancels.length, 1, "the still-live upload handle is canceled");
  assert.equal(cancels[0].provider, "quark");
  const job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "downloading");
  assert.equal(job.handle, "d-2");
  assert.equal(starts, 2, "exactly one replacement transfer starts");
});

test("an older due downloaded job is not hidden behind newer backed-off ones", async () => {
  const env = setup();
  const others = [];
  for (let index = 2; index <= 12; index += 1) {
    others.push(addJob(env, { key: String(index), name: `e${String(index).padStart(2, "0")}.mkv` }));
  }
  touchStaging(env.stagingPath);
  relays.update(env.db, env.jobId, { state: "downloaded", handle: null, next_retry_at: null });
  for (const job of others) {
    relays.update(env.db, job.jobId, {
      state: "downloaded", handle: null, next_retry_at: START + 3_600_000,
    });
  }
  const { registry, calls } = makeFake();
  const { worker } = makeWorker(env, registry);

  await worker.tick();

  const upload = calls.find((call) => call.path === "/v1/own/upload");
  assert.ok(upload, "the due job is found despite 11 newer rows inside the old LIMIT 10");
  assert.equal(upload.body.local_path, env.stagingPath);
  assert.equal(relays.get(env.db, env.jobId).state, "uploading");
  assert.equal(relays.get(env.db, others.at(-1).jobId).state, "downloaded",
    "a backed-off row is not started early");
});

test("a missing target own.upload capability fails the job before any download", async () => {
  const env = setup();
  const { registry, calls } = makeFake({
    can: (provider, capability) => !(provider === "quark" && capability === "own.upload"),
  });
  const { worker, sent } = makeWorker(env, registry);

  await worker.tick();

  const job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "failed");
  assert.match(job.error, /own\.upload: quark/);
  assert.equal(calls.filter((call) => call.path === "/v1/own/download").length, 0);
  assert.equal(calls.length, 0);
  const item = items.get(env.db, env.itemId);
  assert.equal(item.save_status, "failed");
  assert.equal(item.relay_status, "failed");
  assert.equal(sent.filter((event) => event.kind === "relay_failed").length, 1);
});

test("a missing source own.download capability fails the job before any adapter call", async () => {
  const env = setup();
  const { registry, calls } = makeFake({
    can: (provider, capability) => !(provider === "baidu" && capability === "own.download"),
  });
  const { worker } = makeWorker(env, registry);

  await worker.tick();

  assert.equal(relays.get(env.db, env.jobId).state, "failed");
  assert.match(relays.get(env.db, env.jobId).error, /own\.download: baidu/);
  assert.equal(calls.length, 0);
});

test("relay pauses below the disk watermark and notifies once per low period", async () => {
  const env = setup();
  const { registry } = makeFake();
  const { worker, sent, free } = makeWorker(env, registry);

  free.value = 1 * GIB; // below the 20 GiB relay watermark
  await worker.tick();
  await worker.tick();

  assert.equal(relays.get(env.db, env.jobId).state, "queued");
  const low = sent.filter((event) => event.kind === "disk_low");
  assert.equal(low.length, 1);
  assert.equal(low[0].minFreeBytes, 20 * GIB);

  free.value = Number.POSITIVE_INFINITY;
  await worker.tick();
  assert.equal(relays.get(env.db, env.jobId).state, "downloading");

  free.value = 1 * GIB;
  await worker.tick(); // active work continues: download done -> upload starts
  assert.equal(relays.get(env.db, env.jobId).state, "uploading");
  assert.equal(sent.filter((event) => event.kind === "disk_low").length, 1,
    "a running job does not re-notify the watermark");

  await worker.tick(); // upload done; the job slot frees and the gate is reached again
  assert.equal(relays.get(env.db, env.jobId).state, "uploaded");
  assert.equal(sent.filter((event) => event.kind === "disk_low").length, 2,
    "a new low period after recovery notifies again");

  await worker.tick();
  assert.equal(sent.filter((event) => event.kind === "disk_low").length, 2,
    "one notification per low period");
});

test("download handoff moves the staging file under downloadRoot/<subdir>/<relative target>", async () => {
  const env = setup({ downloadEnabled: true, downloadSubdir: "relay-dl" });
  touchStaging(env.stagingPath);
  const { registry } = makeFake();
  const { worker } = makeWorker(env, registry);

  await worker.tick();
  await worker.tick();
  await worker.tick();

  const expected = join(env.downloadRoot, "relay-dl", "Show", "e01.mkv");
  const job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "uploaded");
  const item = items.get(env.db, env.itemId);
  assert.equal(item.save_status, "saved");
  assert.equal(item.download_status, "done");
  assert.equal(item.local_path, expected);
  assert.equal(existsSync(expected), true);
  assert.equal(existsSync(env.stagingPath), false);
  assert.equal(existsSync(stagingDirOf(env)), false, "the empty per-job staging directory is removed");
  assert.equal(existsSync(join(env.downloadRoot, ".relay")), true, "the .relay root is kept");
});

test("download handoff falls back to a copy when rename reports EXDEV", async () => {
  const env = setup({ downloadEnabled: true, downloadSubdir: "relay-dl" });
  touchStaging(env.stagingPath); // writes "partial"
  const { registry } = makeFake();
  const moves = [];
  // The real mover with only the rename seam forced to fail cross-device, so the
  // copy-then-unlink fallback inside `moveFile` runs for real.
  const mover = (src, dst) => {
    moves.push({ src, dst });
    return moveFile(src, dst, { rename: failRename });
  };
  const { worker, sent } = makeWorker(env, registry, { moveFile: mover });

  await worker.tick();
  await worker.tick();
  await worker.tick();

  const expected = join(env.downloadRoot, "relay-dl", "Show", "e01.mkv");
  assert.equal(moves.length, 1, "the handoff goes through the injected mover");
  assert.deepEqual(moves[0], { src: env.stagingPath, dst: expected });
  assert.equal(readFileSync(expected, "utf8"), "partial", "the staging bytes are copied, not renamed");
  assert.equal(existsSync(env.stagingPath), false, "the staging file is removed after the copy");
  assert.equal(existsSync(stagingDirOf(env)), false, "the empty per-job staging directory is removed");

  const job = relays.get(env.db, env.jobId);
  assert.equal(job.state, "uploaded");
  const item = items.get(env.db, env.itemId);
  assert.equal(item.save_status, "saved");
  assert.equal(item.download_status, "done");
  assert.equal(item.local_path, expected);
  assert.equal(sent.filter((event) => event.kind === "download_failed").length, 0);
});

test("moveFile copies across devices and removes a partial destination when the copy fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "move-"));
  const src = join(root, "src.mkv");
  const dst = join(root, "dst.mkv");

  writeFileSync(src, "bytes");
  await moveFile(src, dst, { rename: failRename });
  assert.equal(readFileSync(dst, "utf8"), "bytes", "EXDEV copies the bytes");
  assert.equal(existsSync(src), false, "EXDEV removes the source after the copy");

  writeFileSync(src, "bytes");
  await assert.rejects(
    moveFile(src, dst, {
      rename: failRename,
      copyFile: async (from, to) => {
        writeFileSync(to, "truncated");
        throw new Error("copy boom");
      },
    }),
    /copy boom/,
  );
  assert.equal(existsSync(dst), false, "a failed copy removes the partial destination");
  assert.equal(readFileSync(src, "utf8"), "bytes", "a failed copy keeps the source");

  await assert.rejects(
    moveFile(src, dst, { rename: () => { throw new Error("EACCES: permission denied"); } }),
    /EACCES/,
    "a non-EXDEV rename error is rethrown unchanged",
  );
  assert.equal(existsSync(dst), false);
});

test("download handoff falls back to the sanitized subscription name", async () => {
  const env = setup({ downloadEnabled: true, name: "show:1" });
  touchStaging(env.stagingPath);
  const { registry } = makeFake();
  const { worker } = makeWorker(env, registry);

  await worker.tick();
  await worker.tick();
  await worker.tick();

  const item = items.get(env.db, env.itemId);
  assert.equal(item.download_status, "done");
  assert.equal(item.local_path, join(env.downloadRoot, "show_1", "Show", "e01.mkv"));
});

test("a failed download handoff marks the item download failed but keeps the relay uploaded", async () => {
  const env = setup({ downloadEnabled: true });
  // No staging file: the move cannot succeed.
  const { registry } = makeFake();
  const { worker, sent } = makeWorker(env, registry);

  await worker.tick();
  await worker.tick();
  await worker.tick();

  assert.equal(relays.get(env.db, env.jobId).state, "uploaded");
  const item = items.get(env.db, env.itemId);
  assert.equal(item.save_status, "saved");
  assert.equal(item.download_status, "failed");
  assert.equal(sent.filter((event) => event.kind === "download_failed").length, 1);
});

test("only one relay job runs at a time", async () => {
  const env = setup();
  const second = addJob(env, { key: "2", name: "e02.mkv" });
  const { registry, calls } = makeFake();
  const { worker } = makeWorker(env, registry);

  await worker.tick();
  assert.equal(relays.get(env.db, env.jobId).state, "downloading");
  assert.equal(relays.get(env.db, second.jobId).state, "queued");

  await worker.tick();
  assert.equal(relays.get(env.db, env.jobId).state, "uploading");
  assert.equal(relays.get(env.db, second.jobId).state, "queued",
    "the next job waits for the in-flight one");

  await worker.tick();
  assert.equal(relays.get(env.db, env.jobId).state, "uploaded");
  assert.equal(relays.get(env.db, second.jobId).state, "downloading",
    "the next job starts only after the in-flight one finished");
  assert.equal(calls.filter((call) => call.path === "/v1/own/download").length, 2);
});

test("a source path outside source_save_dir is never removed", async () => {
  const env = setup();
  const outside = addJob(env, {
    key: "2", name: "e02.mkv", sourcePath: "/elsewhere/e02.mkv",
  });
  relays.update(env.db, env.jobId, { state: "canceled" });
  const { registry, calls } = makeFake();
  const { worker, sent } = makeWorker(env, registry);

  await worker.tick();
  await worker.tick();
  await worker.tick();

  assert.equal(relays.get(env.db, outside.jobId).state, "uploaded");
  assert.equal(calls.filter((call) => call.path === "/v1/own/remove").length, 0);
  const skipped = sent.filter((event) => event.kind === "relay_cleanup_skipped");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, "outside_source_dir");
});

test("safeLocalPath rejects escapes and sanitizeSegment cleans folder names", () => {
  const root = mkdtempSync(join(tmpdir(), "paths-"));
  assert.equal(safeLocalPath(root, "Show/e01.mkv"), join(root, "Show", "e01.mkv"));

  const rejected = ["/abs/x", "../x", "a/../../b", "..", "a\\b", "a\u0000b", ""];
  for (const bad of rejected) {
    assert.throws(
      () => safeLocalPath(root, bad),
      (error) => error.code === "INVALID_PATH" || error.code === "PATH_ESCAPE",
      `expected ${JSON.stringify(bad)} to be rejected`,
    );
  }

  assert.equal(sanitizeSegment("My Show"), "My Show");
  assert.equal(sanitizeSegment("a/b:c"), "a_b_c");
  assert.equal(sanitizeSegment(".."), "drive");
  assert.equal(sanitizeSegment(""), "drive");
  assert.equal(sanitizeSegment("  .hidden.  "), "hidden");
});

test("a rejecting notifier never changes the job or item state", async () => {
  const env = setup();
  const { registry } = makeFake({
    removeCall: () => { throw new Error("remove boom"); },
  });
  const { worker } = makeWorker(env, registry, {
    notifier: { send: async () => { throw new Error("webhook down"); } },
  });

  await worker.tick();
  await worker.tick();
  await worker.tick();

  assert.equal(relays.get(env.db, env.jobId).state, "uploaded");
  assert.equal(items.get(env.db, env.itemId).save_status, "saved");
});

test("the startup sweep removes only old terminal or orphaned staging dirs", async () => {
  const env = setup();
  const relayRoot = join(env.downloadRoot, ".relay");
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const fresh = new Date();

  const second = addJob(env, { key: "2", name: "e02.mkv" });
  const third = addJob(env, { key: "3", name: "e03.mkv" });
  const fifth = addJob(env, { key: "5", name: "e05.mkv" });
  relays.update(env.db, env.jobId, { state: "uploaded" });
  relays.update(env.db, second.jobId, { state: "failed" });
  relays.update(env.db, third.jobId, { state: "uploading" });
  relays.update(env.db, fifth.jobId, { state: "failed" });

  const ids = [env.itemId, second.itemId, third.itemId, 9999, fifth.itemId];
  for (const id of ids) {
    const dir = join(relayRoot, String(id));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "e01.mkv.part"), "partial");
    utimesSync(dir, old, old);
  }
  // The fifth job is terminal but its directory is recent: still being cleaned
  // up by the worker, not stale.
  utimesSync(join(relayRoot, String(fifth.itemId)), fresh, fresh);

  // A symlink is never followed, whatever its target contains.
  const outside = join(env.root, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "keep"), "keep");
  utimesSync(outside, old, old);
  let linked = false;
  try {
    symlinkSync(outside, join(relayRoot, String(fifth.itemId + 100)), "junction");
    linked = true;
  } catch {
    // Symlink creation is privileged on some Windows setups; the guard still holds.
  }

  const summary = await sweepRelayStaging({ db: env.db, downloadRoot: env.downloadRoot });

  assert.equal(summary.removed, 3, "uploaded, failed and job-less dirs are removed");
  for (const id of [env.itemId, second.itemId, 9999]) {
    assert.equal(existsSync(join(relayRoot, String(id))), false, `item ${id} is gone`);
  }
  assert.equal(existsSync(join(relayRoot, String(third.itemId))), true, "an active job keeps its staging");
  assert.equal(existsSync(join(relayRoot, String(fifth.itemId))), true, "a recent terminal dir is kept");
  if (linked) {
    assert.equal(existsSync(join(outside, "keep")), true, "a symlinked target is never removed");
    assert.equal(existsSync(join(relayRoot, String(fifth.itemId + 100))), true);
  }

  // The download root itself is never a deletion target.
  assert.equal(existsSync(env.downloadRoot), true);
});
