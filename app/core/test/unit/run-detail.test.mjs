import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as items from "../../src/db/repositories/items.mjs";
import * as downloads from "../../src/db/repositories/downloads.mjs";
import * as runs from "../../src/db/repositories/runs.mjs";
import { loadRunDetail } from "../../src/web/run-detail.mjs";
import { createRunner } from "../../src/pipeline/runner.mjs";

function setup() {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "run-detail-")), "hub.db") });
  const account = accounts.create(db, { provider: "baidu", name: "main", credentialEnc: "enc" });
  const subId = subs.create(db, {
    sourceProvider: "baidu", sourceAccountId: account,
    targetProvider: "baidu", targetAccountId: account,
    name: "show", shareUrl: "u", pwdEnc: null,
    targetDir: "/dst/show", sourceSaveDir: null,
    transferMode: "native", cron: "0 3 * * *", downloadEnabled: true,
  });
  return { db, subId, account };
}

const PROBE = [
  { remote_key: "1", path: "/Show/e01.mkv", name: "e01.mkv", size: 10, is_dir: false },
];

function registry({ failTransfer = false, probeItems = PROBE } = {}) {
  const client = {
    async call(method, path, body) {
      if (path === "/v1/share/probe") return { items: probeItems };
      if (path === "/v1/own/mkdir") return { ok: true };
      if (path === "/v1/share/transfer") {
        if (failTransfer) throw new Error("adapter down");
        const byKey = new Map(probeItems.map((item) => [String(item.remote_key), item]));
        return {
          saved: body.remote_keys.map((key) => ({
            remote_key: key, path: posix.join(body.target_dir, byKey.get(key).path),
          })),
          skipped: [],
        };
      }
      throw new Error(`unexpected ${path}`);
    },
  };
  return { get: () => client, can: () => true };
}

function runner(db, reg) {
  return createRunner({ db, registry: reg, notifier: { send: async () => {} }, decryptCredential: () => "cookie" });
}

function sub(db, subId) {
  return subs.get(db, subId);
}

test("a run records each saved file and where it went", async () => {
  const { db, subId } = setup();
  const summary = await runner(db, registry()).run(subId, "manual");
  const detail = loadRunDetail(db, runs.get(db, summary.runId), sub(db, subId));

  assert.equal(detail.exact, true, "new runs have their own record");
  assert.equal(detail.counts.total, 1);
  assert.equal(detail.counts.saved, 1);
  assert.equal(detail.counts.downloads, 1, "the queued download is linked to this run");
  assert.equal(detail.items[0].name, "e01.mkv");
  assert.equal(detail.items[0].savedPath, "/dst/show/Show/e01.mkv");
  assert.equal(detail.items[0].download.state, "queued");
  assert.equal(detail.targetDir, "/dst/show");
});

test("a rerun of an older failed row is still that run's detail", async () => {
  const { db, subId } = setup();
  const item = items.upsert(db, subId, {
    remoteKey: "1", path: "/Show/e01.mkv", name: "e01.mkv", size: 10, isDir: false,
  });
  const oldFirstSeen = 1_700_000_000_000;
  db.prepare("UPDATE items SET first_seen_at=?, save_status='failed', save_error='old failure' WHERE id=?")
    .run(oldFirstSeen, item.id);

  const summary = await runner(db, registry()).run(subId, "manual");
  const detail = loadRunDetail(db, runs.get(db, summary.runId), sub(db, subId));

  assert.equal(detail.exact, true);
  assert.equal(detail.counts.saved, 1, "the run's own record does not depend on first_seen_at");
  assert.equal(detail.items[0].itemId, item.id);
  assert.equal(detail.items[0].savedPath, "/dst/show/Show/e01.mkv");
  assert.equal(itemRow(db, item.id).first_seen_at, oldFirstSeen, "the item keeps its original discovery time");
});

test("the loader reports the download's local path once the worker finishes", async () => {
  const { db, subId } = setup();
  const summary = await runner(db, registry()).run(subId, "manual");
  const queued = downloads.list(db)[0];
  downloads.update(db, queued.id, {
    state: "done", local_path: "/downloads/dst/show/Show/e01.mkv",
    bytes_total: 10, bytes_done: 10,
  });

  const detail = loadRunDetail(db, runs.get(db, summary.runId), sub(db, subId));
  assert.equal(detail.items[0].download.state, "done");
  assert.equal(detail.items[0].download.localPath, "/downloads/dst/show/Show/e01.mkv");
  assert.equal(detail.items[0].download.bytesDone, 10);
});

test("skips are recorded with the reason they did not save", async () => {
  const { db, subId } = setup();
  const reg = registry({
    probeItems: [
      ...PROBE,
      { remote_key: "2", path: "/Show/e02.mkv", name: "e02.mkv", size: 20, is_dir: false },
    ],
  });
  // The adapter returns one saved and one skipped entry.
  const client = reg.get();
  const original = client.call;
  client.call = async (method, path, body) => {
    if (path !== "/v1/share/transfer") return original(method, path, body);
    return {
      saved: [{ remote_key: "1", path: "/dst/show/Show/e01.mkv" }],
      skipped: [{ remote_key: "2", reason: "已存在" }],
    };
  };
  const summary = await runner(db, reg).run(subId, "manual");
  const detail = loadRunDetail(db, runs.get(db, summary.runId), sub(db, subId));

  const skipped = detail.items.find((row) => row.outcome === "skipped");
  assert.ok(skipped, "the skipped file is part of the run record");
  assert.equal(skipped.name, "e02.mkv");
  assert.equal(skipped.error, "已存在");
});

test("an old run with saved items falls back to the subscription's current content", async () => {
  const { db, subId } = setup();
  const legacyId = runs.create(db, subId, "cron");
  db.prepare("UPDATE runs SET detail_version=0, finished_at=started_at+1000, status='ok', stats_json=? WHERE id=?")
    .run(JSON.stringify({ discovered: 118, newItems: 118, saved: 118, relayed: 0, skipped: 0, failed: 0 }), legacyId);
  const item = items.upsert(db, subId, {
    remoteKey: "old", path: "/Show/old.mkv", name: "old.mkv", size: 10, isDir: false,
  });
  db.prepare("UPDATE items SET first_seen_at=?, save_status='saved', saved_path=? WHERE id=?")
    .run(1_700_000_000_000, "/dst/show/Show/old.mkv", item.id);

  const detail = loadRunDetail(db, runs.get(db, legacyId), sub(db, subId));
  assert.equal(detail.exact, false);
  assert.equal(detail.inferred, true);
  assert.equal(detail.fallback, true, "old runs point at the subscription's current content");
  assert.equal(detail.items.length, 1);
  assert.equal(detail.items[0].name, "old.mkv");
  assert.equal(detail.items[0].savedPath, "/dst/show/Show/old.mkv");
  assert.equal(detail.fallbackTotal, 1);
});

test("a new run with zero results is exact, an old run is marked inferred", async () => {
  const { db, subId } = setup();
  const empty = await runner(db, registry({ probeItems: [] })).run(subId, "manual");
  const exact = loadRunDetail(db, runs.get(db, empty.runId), sub(db, subId));
  assert.equal(exact.exact, true);
  assert.equal(exact.inferred, undefined);
  assert.equal(exact.items.length, 0);

  const legacyId = runs.create(db, subId, "cron");
  db.prepare("UPDATE runs SET detail_version=0, finished_at=started_at+1000 WHERE id=?").run(legacyId);
  const legacyRun = runs.get(db, legacyId);
  items.upsert(db, subId, {
    remoteKey: "9", path: "/Show/old.mkv", name: "old.mkv", size: 1, isDir: false,
  });
  db.prepare("UPDATE items SET first_seen_at=? WHERE remote_key='9'").run(legacyRun.started_at);
  const inferred = loadRunDetail(db, legacyRun, sub(db, subId));
  assert.equal(inferred.exact, false);
  assert.equal(inferred.inferred, true);
  assert.equal(inferred.items.length, 1);
  assert.equal(inferred.items[0].name, "old.mkv");
});

function itemRow(db, id) {
  return db.prepare("SELECT * FROM items WHERE id=?").get(id);
}
