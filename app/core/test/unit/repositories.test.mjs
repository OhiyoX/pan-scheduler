import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as providers from "../../src/db/repositories/providers.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as items from "../../src/db/repositories/items.mjs";
import * as relays from "../../src/db/repositories/relays.mjs";
import * as downloads from "../../src/db/repositories/downloads.mjs";
import * as runs from "../../src/db/repositories/runs.mjs";
import * as tokens from "../../src/db/repositories/tokens.mjs";
import * as audit from "../../src/db/repositories/audit.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";

function setup(prefix = "ps-repo-") {
  return openDb({ path: join(mkdtempSync(join(tmpdir(), prefix)), "hub.db") });
}

function seedAccounts(db) {
  const sourceAccountId = accounts.create(db, { provider: "baidu", name: "src", credentialEnc: "enc" });
  const targetAccountId = accounts.create(db, { provider: "quark", name: "dst", credentialEnc: "enc" });
  return { sourceAccountId, targetAccountId };
}

function createSubscription(db, sourceAccountId, targetAccountId, overrides = {}) {
  return subs.create(db, {
    sourceProvider: "baidu",
    sourceAccountId,
    targetProvider: "quark",
    targetAccountId,
    name: "show",
    shareUrl: "u",
    pwdEnc: null,
    targetDir: "/TV/show",
    sourceSaveDir: "/relay/show",
    transferMode: "relay",
    cron: "0 3 * * *",
    ...overrides,
  });
}

test("provider-aware account/subscription/item/relay are idempotent", () => {
  const { db } = setup();
  const accountId = accounts.create(db, { provider: "baidu", name: "main", credentialEnc: "enc" });
  const targetId = accounts.create(db, { provider: "quark", name: "target", credentialEnc: "enc" });
  const subId = subs.create(db, {
    sourceProvider: "baidu", sourceAccountId: accountId,
    targetProvider: "quark", targetAccountId: targetId,
    name: "show", shareUrl: "u", pwdEnc: null,
    targetDir: "/TV/show", sourceSaveDir: "/relay/show",
    transferMode: "relay", cron: "0 3 * * *",
  });
  const first = items.upsert(db, subId, { remoteKey: "1", path: "/Show/e01.mkv", name: "e01.mkv", size: 10, isDir: false });
  const second = items.upsert(db, subId, { remoteKey: "1", path: "/Show/e01.mkv", name: "e01.mkv", size: 10, isDir: false });
  assert.equal(first.id, second.id);
  const relayId = relays.create(db, { itemId: first.id, subscriptionId: subId, sourceProvider: "baidu", sourceAccountId: accountId, targetProvider: "quark", targetAccountId: targetId, sourcePath: "/relay/show/e01.mkv", targetPath: "/TV/show/e01.mkv", stagingPath: "/downloads/.relay/1/e01.mkv" });
  assert.equal(typeof relayId, "number");
  assert.equal(relays.create(db, { itemId: first.id, subscriptionId: subId, sourceProvider: "baidu", sourceAccountId: accountId, targetProvider: "quark", targetAccountId: targetId, sourcePath: "/relay/show/e01.mkv", targetPath: "/TV/show/e01.mkv", stagingPath: "/downloads/.relay/1/e01.mkv" }), relayId);
});

test("items keep the file's own mtime and sort by it", () => {
  const { db } = setup("ps-items-mtime-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);

  // Two files whose discovery order is the opposite of their real dates: the
  // provider timestamp is what the 时间 column promises.
  const older = items.upsert(db, subId, { remoteKey: "a", path: "/Show/a.mkv", name: "a.mkv", size: 1, isDir: false, mtime: 1_600_000_000_000 });
  items.upsert(db, subId, { remoteKey: "b", path: "/Show/b.mkv", name: "b.mkv", size: 1, isDir: false, mtime: 1_700_000_000_000 });

  const rows = items.listBySubscription(db, subId).rows;
  assert.deepEqual(rows.map((row) => row.name), ["b.mkv", "a.mkv"], "newest file date first, not newest discovery");
  assert.equal(Number(rows[1].mtime), 1_600_000_000_000);

  // A later probe that omits mtime must not erase what we already know.
  items.upsert(db, subId, { remoteKey: "a", path: "/Show/a.mkv", name: "a.mkv", size: 2, isDir: false });
  assert.equal(Number(db.prepare("SELECT mtime FROM items WHERE id=?").get(older.id).mtime), 1_600_000_000_000);

  // A nonsense value is stored as NULL, never as 0 (which would date to 1970).
  const zero = items.upsert(db, subId, { remoteKey: "c", path: "/Show/c.mkv", name: "c.mkv", size: 1, isDir: false, mtime: 0 });
  assert.equal(db.prepare("SELECT mtime FROM items WHERE id=?").get(zero.id).mtime, null);
});

test("a placement suggestion and the decision that follows it are separate writes", () => {
  const { db } = setup("ps-items-placement-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);
  const row = items.upsert(db, subId, { remoteKey: "p1", path: "/Show/p1.mkv", name: "p1.mkv", size: 1, isDir: false });

  items.setPlacement(db, row.id, { dir: "/字母表", score: 82, reasonJson: '{"lex":"tail"}', algorithm: "relevance-v1" });
  const suggested = db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
  assert.equal(suggested.placement_dir, "/字母表");
  assert.equal(suggested.placement_score, 82);
  assert.equal(suggested.placement_algorithm, "relevance-v1");
  assert.equal(suggested.save_target, null, "a suggestion is not a decision");

  items.setSaveTarget(db, row.id, { dir: "/字母表", by: "agent:test" });
  const decided = db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
  assert.equal(decided.save_target, "/字母表");
  assert.equal(decided.save_target_by, "agent:test");
  assert.ok(Number(decided.save_target_at) > 0);

  // Recomputing the suggestion must not overwrite what a person or agent chose.
  items.setPlacement(db, row.id, { dir: "/别处", score: 10, reasonJson: "{}", algorithm: "relevance-v1" });
  assert.equal(db.prepare("SELECT save_target FROM items WHERE id=?").get(row.id).save_target, "/字母表");

  items.setSaveTarget(db, row.id, { dir: null, by: "human" });
  const withdrawn = db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
  assert.equal(withdrawn.save_target, null);
  assert.equal(withdrawn.save_target_by, null);
  assert.equal(withdrawn.save_target_at, null);
});

test("the placement index skips rows with no final path", () => {
  const { db } = setup("ps-items-index-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);
  const saved = items.upsert(db, subId, { remoteKey: "a", path: "/s/a.pdf", name: "a.pdf", size: 1, isDir: false });
  items.updateSave(db, saved.id, { status: "saved", savedPath: "/字母表/a.pdf" });
  const skipped = items.upsert(db, subId, { remoteKey: "b", path: "/s/b.pdf", name: "b.pdf", size: 1, isDir: false });
  items.updateSave(db, skipped.id, { status: "skipped", error: "内容已存在" });

  const rows = items.placementIndexRows(db, { targetAccountId });
  assert.deepEqual(rows.map((r) => r.name), ["a.pdf"]);

  const [state] = items.placementOf(db, subId, ["a"]);
  assert.equal(state.name, "a.pdf");
  assert.equal(state.placement_dir, null);
});

test("providers upsert, get and list keep the latest manifest", () => {
  const { db } = setup("ps-providers-");
  const first = providers.upsert(db, {
    provider: "baidu",
    displayName: "百度网盘",
    manifest: { provider: "baidu", capabilities: ["own.list"] },
    status: "ok",
    lastSeenAt: 1,
    error: null,
  });
  assert.equal(first.provider, "baidu");
  assert.equal(first.display_name, "百度网盘");
  assert.deepEqual(JSON.parse(first.manifest_json).capabilities, ["own.list"]);
  assert.equal(providers.get(db, "baidu").status, "ok");
  assert.equal(providers.get(db, "missing"), null);

  // Registry success path spreads the raw manifest, so there is no `manifest` key.
  providers.upsert(db, {
    provider: "quark",
    display_name: "夸克网盘",
    version: "1",
    capabilities: ["own.upload"],
    status: "ok",
    lastSeenAt: 2,
    error: null,
  });
  const quark = providers.get(db, "quark");
  assert.equal(quark.display_name, "夸克网盘");
  assert.deepEqual(JSON.parse(quark.manifest_json).capabilities, ["own.upload"]);

  providers.upsert(db, { provider: "baidu", displayName: "百度网盘", manifest: {}, status: "down", lastSeenAt: 3, error: "boom" });
  const rows = providers.list(db);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.provider === "baidu").status, "down");
  assert.equal(rows.find((row) => row.provider === "baidu").error, "boom");
});

test("accounts are unique per provider and support cookie/quota updates", () => {
  const { db } = setup("ps-accounts-");
  const baiduId = accounts.create(db, { provider: "baidu", name: "main", credentialEnc: "e1" });
  const quarkId = accounts.create(db, { provider: "quark", name: "main", credentialEnc: "e2" });
  assert.notEqual(baiduId, quarkId);
  assert.throws(() => accounts.create(db, { provider: "baidu", name: "main", credentialEnc: "e3" }));
  assert.equal(accounts.list(db).length, 2);
  assert.deepEqual(accounts.list(db, { provider: "quark" }).map((row) => row.id), [quarkId]);
  assert.equal(accounts.get(db, baiduId).provider, "baidu");

  db.prepare("UPDATE accounts SET status='auth_error' WHERE id=?").run(baiduId);
  accounts.updateCookie(db, baiduId, "cookie-enc");
  assert.equal(accounts.get(db, baiduId).credential_enc, "cookie-enc");
  assert.equal(accounts.get(db, baiduId).status, "ok");

  accounts.setQuota(db, baiduId, 100, 40);
  const row = accounts.get(db, baiduId);
  assert.equal(row.quota_total, 100);
  assert.equal(row.quota_used, 40);
  assert.ok(row.last_checked_at > 0);
});

test("subscriptions can be listed, updated, claimed and removed", () => {
  const { db } = setup("ps-subs-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);
  const otherId = createSubscription(db, sourceAccountId, targetAccountId, {
    name: "paused",
    enabled: false,
    status: "paused",
  });

  let row = subs.get(db, subId);
  assert.equal(row.source_provider, "baidu");
  assert.equal(row.target_provider, "quark");
  assert.equal(row.transfer_mode, "relay");
  assert.equal(row.keep_source_copy, 0);
  assert.equal(row.download_enabled, 1);
  assert.equal(row.next_run_at, null);
  assert.equal(subs.list(db).length, 2);
  assert.deepEqual(subs.list(db, { enabledOnly: true }).map((s) => s.id), [subId]);

  subs.update(db, subId, {
    transferMode: "native",
    sourceSaveDir: null,
    keepSourceCopy: 1,
    filters: { include: "*.mkv" },
    next_run_at: 1000,
  });
  row = subs.get(db, subId);
  assert.equal(row.transfer_mode, "native");
  assert.equal(row.source_save_dir, null);
  assert.equal(row.keep_source_copy, 1);
  assert.deepEqual(JSON.parse(row.filters_json), { include: "*.mkv" });

  const claimed = subs.claimDue(db, 1000, 60_000);
  assert.equal(claimed.id, subId);
  assert.equal(claimed.share_url, "u");
  assert.equal(claimed.lease_until, 61_000);
  assert.equal(subs.claimDue(db, 2000, 60_000), null);
  assert.equal(subs.claimDue(db, 61_001, 60_000).id, subId);

  assert.equal(subs.get(db, otherId).status, "paused");
  subs.update(db, otherId, { enabled: true, status: "active", next_run_at: 0 });
  assert.equal(subs.list(db, { enabledOnly: true }).length, 2);

  const item = items.upsert(db, subId, { remoteKey: "x", path: "/x", name: "x", size: 1, isDir: false });
  subs.remove(db, subId);
  assert.equal(subs.get(db, subId), null);
  assert.equal(items.get(db, item.id), null);
});

test("items upsert is idempotent and knownKeys honours retry semantics", () => {
  const { db } = setup("ps-items-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);
  const mk = (key) => items.upsert(db, subId, { remoteKey: key, path: `/${key}`, name: key, size: 1, isDir: false });

  const first = mk("1");
  const again = mk("1");
  assert.equal(first.id, again.id);
  assert.equal(first.isNew, true);
  assert.equal(again.isNew, false);
  assert.equal(items.get(db, first.id).source_path, "/1");

  const now = Date.now();
  const saved = mk("saved");
  const skipped = mk("skipped");
  const future = mk("future");
  const past = mk("past");
  const thrice = mk("thrice");
  items.updateSave(db, saved.id, { status: "saved", savedPath: "/dst/saved" });
  items.updateSave(db, skipped.id, { status: "skipped" });
  items.updateSave(db, future.id, { status: "failed", error: "e", nextRetryAt: now + 60_000 });
  items.updateSave(db, past.id, { status: "failed", error: "e", nextRetryAt: now - 60_000 });
  for (let i = 0; i < 3; i += 1) {
    items.updateSave(db, thrice.id, { status: "failed", error: "e", nextRetryAt: now - 60_000 });
  }

  assert.deepEqual([...items.knownKeys(db, subId, now)].sort(), ["future", "saved", "skipped", "thrice"]);
  assert.equal(items.get(db, saved.id).saved_path, "/dst/saved");
  assert.equal(items.get(db, thrice.id).save_attempts, 3);
});

test("item save failures back off exponentially and reset on success", () => {
  const { db } = setup("ps-items-backoff-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);
  const item = items.upsert(db, subId, { remoteKey: "1", path: "/1", name: "1", size: 1, isDir: false });

  items.updateSave(db, item.id, { status: "failed", error: "first" });
  let row = items.get(db, item.id);
  assert.equal(row.save_attempts, 1);
  assert.equal(row.save_status, "failed");
  assert.equal(row.save_error, "first");
  let delta = row.save_next_retry_at - Date.now();
  assert.ok(delta > 25_000 && delta <= 31_500, `first retry delta ${delta}`);

  items.updateSave(db, item.id, { status: "failed", error: "second" });
  row = items.get(db, item.id);
  assert.equal(row.save_attempts, 2);
  delta = row.save_next_retry_at - Date.now();
  assert.ok(delta > 55_000 && delta <= 61_500, `second retry delta ${delta}`);

  items.updateSave(db, item.id, { status: "saved", savedPath: "/dst/1" });
  row = items.get(db, item.id);
  assert.equal(row.save_status, "saved");
  assert.equal(row.save_attempts, 0);
  assert.equal(row.save_next_retry_at, null);
  assert.equal(row.saved_path, "/dst/1");
});

test("items updateRelay records relay state and source path", () => {
  const { db } = setup("ps-items-relay-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);
  const item = items.upsert(db, subId, { remoteKey: "1", path: "/1", name: "1", size: 1, isDir: false });

  items.updateRelay(db, item.id, "queued", "/relay/1");
  let row = items.get(db, item.id);
  assert.equal(row.relay_status, "queued");
  assert.equal(row.source_saved_path, "/relay/1");

  items.updateRelay(db, item.id, "done");
  row = items.get(db, item.id);
  assert.equal(row.relay_status, "done");
  assert.equal(row.source_saved_path, "/relay/1");

  items.setDownload(db, item.id, "queued");
  assert.equal(items.get(db, item.id).download_status, "queued");
  items.setDownload(db, item.id, "done", "/downloads/1");
  assert.equal(items.get(db, item.id).local_path, "/downloads/1");
});

test("downloads are idempotent per item and claimed by provider/account", () => {
  const { db } = setup("ps-downloads-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);
  const mk = (key) => items.upsert(db, subId, { remoteKey: key, path: `/${key}`, name: key, size: 1, isDir: false });
  const a = mk("a");
  const b = mk("b");
  const c = mk("c");

  const firstId = downloads.create(db, { itemId: a.id, provider: "baidu", accountId: sourceAccountId, remotePath: "/a", localPath: "/local/a" });
  assert.equal(downloads.create(db, { itemId: a.id, provider: "baidu", accountId: sourceAccountId, remotePath: "/a", localPath: "/local/a" }), firstId);
  assert.equal(downloads.list(db).length, 1);
  assert.equal(items.get(db, a.id).download_status, "queued");
  assert.equal(items.get(db, a.id).local_path, "/local/a");

  const bId = downloads.create(db, { itemId: b.id, provider: "quark", accountId: targetAccountId, remotePath: "/b", localPath: "/local/b" });
  const cId = downloads.create(db, { itemId: c.id, provider: "baidu", accountId: sourceAccountId, remotePath: "/c" });
  assert.equal(downloads.get(db, cId).local_path, null);
  downloads.update(db, cId, { next_retry_at: Date.now() + 60_000 });

  const claimedA = downloads.claim(db, "baidu", sourceAccountId, Date.now());
  assert.equal(claimedA.id, firstId);
  assert.equal(claimedA.state, "running");
  assert.equal(claimedA.remote_path, "/a");
  assert.equal(downloads.claim(db, "baidu", sourceAccountId, Date.now()), null);

  const claimedB = downloads.claim(db, "quark", targetAccountId, Date.now());
  assert.equal(claimedB.id, bId);
  assert.equal(downloads.claim(db, "quark", targetAccountId, Date.now()), null);

  downloads.update(db, firstId, { state: "done", bytes_done: 10, bytes_total: 10, speed_bps: 5 });
  const updated = downloads.get(db, firstId);
  assert.equal(updated.state, "done");
  assert.equal(updated.bytes_done, 10);
  assert.equal(downloads.list(db, { state: "queued" }).length, 1);
});

test("relays are idempotent per item, claim once and update whitelisted fields", () => {
  const { db } = setup("ps-relays-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);
  const item = items.upsert(db, subId, { remoteKey: "1", path: "/1", name: "1", size: 1, isDir: false });
  const payload = {
    itemId: item.id,
    subscriptionId: subId,
    sourceProvider: "baidu",
    sourceAccountId,
    targetProvider: "quark",
    targetAccountId,
    sourcePath: "/relay/1",
    targetPath: "/dst/1",
    stagingPath: "/downloads/.relay/1/1",
  };

  const createdId = relays.create(db, payload);
  assert.equal(typeof createdId, "number");
  const created = relays.get(db, createdId);
  assert.equal(created.item_id, item.id);
  assert.equal(created.state, "queued");
  assert.equal(created.updated_at > 0, true);
  assert.equal(relays.create(db, payload), createdId);
  assert.equal(relays.list(db).length, 1);
  assert.equal(relays.get(db, createdId).target_path, "/dst/1");

  const claimed = relays.claim(db, Date.now());
  assert.equal(claimed.id, createdId);
  assert.equal(claimed.state, "downloading");
  assert.equal(relays.claim(db, Date.now()), null);

  relays.update(db, createdId, { state: "uploaded", bytes_done: 10, bytes_total: 10, bogus: 1 });
  const row = relays.get(db, createdId);
  assert.equal(row.state, "uploaded");
  assert.equal(row.bytes_done, 10);
  assert.equal(row.bogus, undefined);

  relays.update(db, createdId, { state: "queued", next_retry_at: Date.now() + 60_000 });
  assert.equal(relays.get(db, createdId).state, "queued");
  assert.equal(relays.claim(db, Date.now()), null);
  assert.equal(relays.claim(db, Date.now() + 60_001).id, createdId);
});

test("relays persist a handle and updates are visible to fresh reads", () => {
  const { db } = setup("ps-relays-handle-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);
  const item = items.upsert(db, subId, { remoteKey: "1", path: "/1", name: "1", size: 1, isDir: false });
  const relayId = relays.create(db, {
    itemId: item.id,
    subscriptionId: subId,
    sourceProvider: "baidu",
    sourceAccountId,
    targetProvider: "quark",
    targetAccountId,
    sourcePath: "/relay/1",
    targetPath: "/dst/1",
    stagingPath: "/downloads/.relay/1/1",
  });
  assert.equal(relays.get(db, relayId).handle, null);

  relays.update(db, relayId, { handle: "task-123", state: "downloading" });
  const fresh = relays.get(db, relayId);
  assert.equal(fresh.handle, "task-123");
  assert.equal(fresh.state, "downloading");

  runs.recover(db);
  const recovered = relays.get(db, relayId);
  assert.equal(recovered.state, "queued");
  assert.equal(recovered.handle, null);
});

test("manual downloads need no item and dedupe only while in flight", () => {
  const { db } = setup("ps-downloads-manual-");
  const { sourceAccountId } = seedAccounts(db);

  const first = downloads.createManual(db, {
    provider: "baidu", accountId: sourceAccountId, remotePath: "/Show/e01.mkv",
  });
  assert.equal(first.created, true);
  const row = downloads.get(db, first.id);
  assert.equal(row.item_id, null);
  assert.equal(row.state, "queued");

  // Same path while queued -> the existing row, not a second copy.
  const again = downloads.createManual(db, {
    provider: "baidu", accountId: sourceAccountId, remotePath: "/Show/e01.mkv",
  });
  assert.deepEqual(again, { id: first.id, created: false });
  assert.equal(downloads.list(db).length, 1);

  // A different path is its own row.
  const other = downloads.createManual(db, {
    provider: "baidu", accountId: sourceAccountId, remotePath: "/Show/e02.mkv",
  });
  assert.equal(other.created, true);
  assert.equal(downloads.list(db).length, 2);

  // Once the first one is finished, asking again queues a fresh download
  // (a re-download must not be swallowed).
  downloads.update(db, first.id, { state: "done" });
  const redo = downloads.createManual(db, {
    provider: "baidu", accountId: sourceAccountId, remotePath: "/Show/e01.mkv",
  });
  assert.equal(redo.created, true);
  assert.notEqual(redo.id, first.id);
  assert.equal(downloads.list(db).length, 3);
});

test("downloads claim a queued row even when the item status diverged", () => {
  const { db } = setup("ps-downloads-diverged-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);
  const item = items.upsert(db, subId, { remoteKey: "1", path: "/1", name: "1", size: 1, isDir: false });
  const downloadId = downloads.create(db, {
    itemId: item.id,
    provider: "baidu",
    accountId: sourceAccountId,
    remotePath: "/1",
  });

  // The download row is queued, but the item was previously marked failed.
  items.setDownload(db, item.id, "failed");
  assert.equal(items.get(db, item.id).download_status, "failed");

  const claimed = downloads.claim(db, "baidu", sourceAccountId, Date.now());
  assert.equal(claimed.id, downloadId);
  assert.equal(claimed.state, "running");
});

test("runs are recorded and recoverable after a restart", () => {
  const { db } = setup("ps-runs-");
  const { sourceAccountId, targetAccountId } = seedAccounts(db);
  const subId = createSubscription(db, sourceAccountId, targetAccountId);
  const item = items.upsert(db, subId, { remoteKey: "1", path: "/1", name: "1", size: 1, isDir: false });

  const finishedId = runs.create(db, subId, "manual");
  runs.finish(db, finishedId, "ok", { saved: 1 });
  const finished = runs.get(db, finishedId);
  assert.equal(finished.status, "ok");
  assert.deepEqual(JSON.parse(finished.stats_json), { saved: 1 });
  assert.ok(finished.finished_at > 0);

  const liveId = runs.create(db, subId, "cron");
  const downloadId = downloads.create(db, { itemId: item.id, provider: "baidu", accountId: sourceAccountId, remotePath: "/1" });
  downloads.update(db, downloadId, { state: "running" });
  items.setDownload(db, item.id, "downloading", "/local/1");
  items.updateRelay(db, item.id, "downloading", "/relay/1");
  relays.create(db, {
    itemId: item.id,
    subscriptionId: subId,
    sourceProvider: "baidu",
    sourceAccountId,
    targetProvider: "quark",
    targetAccountId,
    sourcePath: "/relay/1",
    targetPath: "/dst/1",
    stagingPath: "/downloads/.relay/1/1",
  });
  assert.equal(relays.claim(db, Date.now()).state, "downloading");

  const recovered = runs.recover(db);
  assert.equal(recovered.runs, 1);
  assert.equal(recovered.downloads, 1);
  assert.equal(recovered.relays, 1);
  assert.equal(recovered.items, 1);
  assert.equal(recovered.relayItems, 1);
  assert.equal(runs.get(db, liveId).status, "partial");
  assert.equal(runs.get(db, liveId).error, "interrupted");
  assert.equal(runs.get(db, finishedId).status, "ok");
  assert.equal(downloads.get(db, downloadId).state, "queued");
  assert.equal(items.get(db, item.id).download_status, "queued");
  assert.equal(items.get(db, item.id).relay_status, "queued");
  assert.equal(relays.list(db)[0].state, "queued");
  assert.equal(runs.list(db).length, 2);
});

test("tokens, audit and settings persist their state", () => {
  const { db } = setup("ps-misc-");
  const tokenId = tokens.create(db, { label: "pi", prefix: "ps_", hash: "hash-1" });
  assert.equal(tokens.findByHash(db, "hash-1").id, tokenId);
  assert.equal(tokens.list(db).length, 1);
  assert.equal(tokens.list(db)[0].hash, undefined);
  tokens.touch(db, tokenId);
  assert.ok(tokens.findByHash(db, "hash-1").last_used_at > 0);
  tokens.revoke(db, tokenId);
  assert.equal(tokens.findByHash(db, "hash-1"), null);
  assert.ok(tokens.list(db)[0].revoked_at > 0);

  audit.write(db, { actor: "pi", action: "create_subscription", payload: { id: 1 }, result: "ok" });
  const entry = db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT 1").get();
  assert.equal(entry.actor, "pi");
  assert.equal(entry.action, "create_subscription");
  assert.deepEqual(JSON.parse(entry.payload_json), { id: 1 });
  assert.equal(entry.result, "ok");

  assert.equal(settings.get(db, "missing"), null);
  settings.set(db, "admin_password", "hash");
  settings.set(db, "admin_password", "hash-2");
  assert.equal(settings.get(db, "admin_password"), "hash-2");
});

test("savedContentIndex covers the whole target account, not one subscription", () => {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "repo-")), "hub.db") });
  const src = accounts.create(db, { provider: "baidu", name: "src", credentialEnc: "e" });
  const dst = accounts.create(db, { provider: "baidu", name: "dst", credentialEnc: "e" });
  const a = subs.create(db, {
    sourceProvider: "baidu", sourceAccountId: src, targetProvider: "baidu", targetAccountId: dst,
    name: "A", shareUrl: "u", targetDir: "/a", nextRunAt: 0,
  });
  const b = subs.create(db, {
    sourceProvider: "baidu", sourceAccountId: src, targetProvider: "baidu", targetAccountId: dst,
    name: "B", shareUrl: "u", targetDir: "/b", nextRunAt: 0,
  });
  const { id } = items.upsert(db, a, { remoteKey: "1", path: "/x/IMG_1.JPG", name: "IMG_1.JPG", size: 100, md5: "ABC", isDir: false });
  items.updateSave(db, id, { status: "saved", savedPath: "/a/示例目录/IMG_1.JPG" });

  const index = items.savedContentIndex(db, { targetAccountId: dst, excludeSubscriptionId: b });
  // md5 大小写不敏感
  assert.equal(index.byMd5.get("abc"), "/a/示例目录/IMG_1.JPG");
  // 没有 md5 时用 名称+大小 兜底
  assert.equal(index.byNameSize.get("IMG_1.JPG\u00000".replace("0", "100")), "/a/示例目录/IMG_1.JPG");

  // 排除自己那条订阅后就不该看到它（避免拿自己的记录判自己已存）
  const selfExcluded = items.savedContentIndex(db, { targetAccountId: dst, excludeSubscriptionId: a });
  assert.equal(selfExcluded.byMd5.size, 0);
});
