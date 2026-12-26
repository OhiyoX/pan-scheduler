import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as items from "../../src/db/repositories/items.mjs";
import { createRunner } from "../../src/pipeline/runner.mjs";

// A share with three files, and a drive that already holds an alphabet shelf and
// a magazine shelf — the shape the owner described.
const PROBE = [
  { remote_key: "k-d", path: "/字母表/d.pdf", name: "d.pdf", size: 10, is_dir: false },
  { remote_key: "k-e", path: "/杂志/Sample issue 2022年 12月号.pdf", name: "Sample issue 2022年 12月号.pdf", size: 20, is_dir: false },
  { remote_key: "k-x", path: "/杂项/zzz-unknown.bin", name: "zzz-unknown.bin", size: 30, is_dir: false },
];

function setup({ placementMode = "suggest", transfer } = {}) {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "placement-")), "hub.db") });
  const accountId = accounts.create(db, { provider: "baidu", name: "main", credentialEnc: "enc" });
  const subId = subs.create(db, {
    sourceProvider: "baidu", sourceAccountId: accountId,
    targetProvider: "baidu", targetAccountId: accountId,
    name: "show", shareUrl: "u", pwdEnc: null,
    targetDir: "/dst/show", sourceSaveDir: null, transferMode: "native",
    cron: null, downloadEnabled: false,
  });
  db.prepare("UPDATE subscriptions SET placement_mode=? WHERE id=?").run(placementMode, subId);
  return { db, subId, accountId };
}

// Seed what the drive "already has": these rows are what the index is built from.
function seedShelf(db, subId, rows) {
  for (const [index, row] of rows.entries()) {
    const created = items.upsert(db, subId, {
      remoteKey: `seed-${index}`, path: `/share/${row.name}`, name: row.name, size: 1, isDir: false,
    });
    items.updateSave(db, created.id, { status: "saved", savedPath: row.saved_path });
  }
}

function makeRegistry(probeItems = PROBE, transferImpl = null) {
  const calls = [];
  const client = {
    async call(method, path, body) {
      calls.push({ method, path, body });
      if (path === "/v1/share/probe") return { items: probeItems };
      if (path === "/v1/own/mkdir") return { ok: true };
      if (path === "/v1/share/transfer") {
        if (transferImpl) return transferImpl(body);
        return {
          saved: body.remote_keys.map((key) => ({
            remote_key: key,
            path: posix.join(body.target_dir, (probeItems.find((item) => String(item.remote_key) === String(key))?.path ?? `/${key}`)),
          })),
          skipped: [],
        };
      }
      throw new Error(`unexpected ${path}`);
    },
  };
  return { calls, registry: { get: () => client, can: () => true } };
}

function makeRunner(db, registry) {
  return createRunner({
    db, registry, notifier: { send: async () => {} }, decryptCredential: () => "cookie",
  });
}

function row(db, subId, key) {
  return db.prepare("SELECT * FROM items WHERE subscription_id=? AND remote_key=?").get(subId, key);
}

test("suggest mode writes the suggestion and still transfers into the subscription folder", async () => {
  const { db, subId } = setup({ placementMode: "suggest" });
  seedShelf(db, subId, [
    { name: "a.pdf", saved_path: "/字母表/a.pdf" },
    { name: "b.pdf", saved_path: "/字母表/b.pdf" },
    { name: "c.pdf", saved_path: "/字母表/c.pdf" },
    { name: "Sample issue 2022年 10月号.pdf", saved_path: "/杂志/Sample issue 2022年 10月号.pdf" },
    { name: "Sample issue 2022年 11月号.pdf", saved_path: "/杂志/Sample issue 2022年 11月号.pdf" },
  ]);
  const { registry, calls } = makeRegistry();
  await makeRunner(db, registry).run(subId, "manual");

  const transfers = calls.filter((call) => call.path === "/v1/share/transfer");
  assert.equal(transfers.length, 1, "suggest mode does not split the batch");
  assert.equal(transfers[0].body.target_dir, "/dst/show", "the destination did not change");

  const suggestsD = row(db, subId, "k-d");
  assert.equal(suggestsD.placement_dir, "/字母表");
  assert.equal(suggestsD.placement_algorithm, "relevance-v1");
  assert.equal(suggestsD.save_target, null, "a suggestion is not a choice");
  const reason = JSON.parse(suggestsD.placement_reason);
  assert.equal(reason.signals.lex, "tail");
  assert.ok(reason.alternatives.length >= 0);
  assert.ok(Number(reason.coverage.dirs) >= 2);

  assert.equal(row(db, subId, "k-e").placement_dir, "/杂志");
  assert.equal(row(db, subId, "k-x").placement_dir, null, "no candidate means no suggestion, not a guess");
});

test("off mode touches nothing", async () => {
  const { db, subId } = setup({ placementMode: "off" });
  seedShelf(db, subId, [{ name: "a.pdf", saved_path: "/字母表/a.pdf" }]);
  const { registry } = makeRegistry();
  await makeRunner(db, registry).run(subId, "manual");
  const state = row(db, subId, "k-d");
  assert.equal(state.placement_dir, null);
  assert.equal(state.placement_algorithm, null);
});

test("apply mode transfers into the accepted directories, one call per folder", async () => {
  const { db, subId } = setup({ placementMode: "apply" });
  const probe = [
    { remote_key: "k-a", path: "/x/a.pdf", name: "a.pdf", size: 5, is_dir: false },
    { remote_key: "k-b", path: "/x/b.pdf", name: "b.pdf", size: 6, is_dir: false },
  ];
  // Two decisions already taken, on rows the runner will retry (a failed save is
  // not "known", so the run picks them up again).
  for (const [index, item] of probe.entries()) {
    const created = items.upsert(db, subId, { remoteKey: item.remote_key, path: item.path, name: item.name, size: 1, isDir: false });
    items.setSaveTarget(db, created.id, { dir: index === 0 ? "/字母表" : "/杂志", by: "human" });
    db.prepare("UPDATE items SET save_status='failed', save_error='retry' WHERE id=?").run(created.id);
  }
  const { registry, calls } = makeRegistry(probe);
  await makeRunner(db, registry).run(subId, "manual");

  const transfers = calls.filter((call) => call.path === "/v1/share/transfer");
  assert.equal(transfers.length, 2, "one call per accepted folder");
  assert.deepEqual(transfers.map((call) => call.body.target_dir).sort(), ["/字母表", "/杂志"]);
  assert.deepEqual(transfers.map((call) => call.body.remote_keys).sort(), [["k-a"], ["k-b"]]);
  const mkdirs = calls.filter((call) => call.path === "/v1/own/mkdir").map((call) => call.body.path).sort();
  assert.deepEqual(mkdirs, ["/字母表", "/杂志"], "each accepted folder is created first (idempotently)");
});

test("apply mode uses the accepted target when it is still on the row", async () => {
  const { db, subId } = setup({ placementMode: "apply" });
  seedShelf(db, subId, [
    { name: "a.pdf", saved_path: "/字母表/a.pdf" },
    { name: "b.pdf", saved_path: "/字母表/b.pdf" },
    { name: "c.pdf", saved_path: "/字母表/c.pdf" },
  ]);
  // Pre-record the two items as known-but-not-saved so the run picks them up as
  // new while their decision row already exists.
  const probe = { remote_key: "k-new", path: "/杂项/new.pdf", name: "new.pdf", size: 5, is_dir: false };
  const created = items.upsert(db, subId, { remoteKey: "k-new", path: probe.path, name: probe.name, size: 5, isDir: false });
  items.setSaveTarget(db, created.id, { dir: "/字母表", by: "agent:test" });
  db.prepare("UPDATE items SET save_status='failed', save_error='retry me' WHERE id=?").run(created.id);
  // A failed row is not "known", so the runner will retry it — and it must land
  // in the accepted directory, not the subscription's.
  const { registry, calls } = makeRegistry([probe]);
  await makeRunner(db, registry).run(subId, "manual");
  const transfer = calls.find((call) => call.path === "/v1/share/transfer");
  assert.equal(transfer.body.target_dir, "/字母表");
  assert.match(calls.find((call) => call.path === "/v1/own/mkdir").body.path, /字母表/);
});

test("more accepted folders than the cap falls back and says why", async () => {
  const { db, subId } = setup({ placementMode: "apply" });
  const probe = [];
  for (let i = 0; i < 25; i += 1) {
    probe.push({ remote_key: `m-${i}`, path: `/x/f${i}.bin`, name: `f${i}.bin`, size: 1, is_dir: false });
  }
  for (const item of probe) {
    const created = items.upsert(db, subId, { remoteKey: item.remote_key, path: item.path, name: item.name, size: 1, isDir: false });
    items.setSaveTarget(db, created.id, { dir: `/dir-${item.remote_key}`, by: "agent:test" });
    db.prepare("UPDATE items SET save_status='failed' WHERE id=?").run(created.id);
  }
  const { registry, calls } = makeRegistry(probe);
  await makeRunner(db, registry).run(subId, "manual");
  const transfers = calls.filter((call) => call.path === "/v1/share/transfer");
  assert.ok(transfers.length <= 21, `at most the cap plus one fallback group, got ${transfers.length}`);
  const fellBack = db.prepare(`SELECT COUNT(*) AS n FROM items
    WHERE subscription_id=? AND placement_reason LIKE '%too_many_targets%'`).get(subId).n;
  assert.ok(fellBack > 0, "the fallback is recorded on the row");
});
