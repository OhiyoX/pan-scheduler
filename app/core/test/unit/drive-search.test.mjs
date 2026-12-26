import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as driveIndex from "../../src/db/repositories/drive-index.mjs";
import {
  SEARCH_WINDOW, annotate, keywordPlan, normalizeHit, searchAndIndex,
} from "../../src/domain/drive-search.mjs";

function setup(prefix = "ps-drive-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const opened = openDb({ path: join(dir, "hub.db") });
  return { db: opened.db, close: () => { opened.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function fakeAccess(result) {
  const calls = [];
  return {
    calls,
    async ownCall(provider, accountId, capability, path, body) {
      calls.push({ provider, accountId, capability, path, body });
      if (typeof result === "function") return result(body);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

test("a hit is normalised from the provider's naming, not ours", () => {
  const hit = normalizeHit({
    path: "/a/b.pdf/", name: "", remote_key: 42, size: "12", md5: "ABC", is_dir: 1, mtime: 1_700_000_000_000,
  });
  assert.equal(hit.path, "/a/b.pdf", "a trailing slash is not part of the path");
  assert.equal(hit.name, "b.pdf", "the name falls back to the last segment");
  assert.equal(hit.remoteKey, "42");
  assert.equal(hit.size, 12);
  assert.equal(hit.md5, "abc", "md5 comparison is case-insensitive");
  assert.equal(hit.isDir, true);
  assert.equal(normalizeHit({ name: "no path" }), null, "a hit without a path is not a hit");
});

test("already-recorded is answered md5 first, then path, then name+size", () => {
  const hits = [
    { path: "/x/one.pdf", name: "one.pdf", size: 10, md5: "aaa" },
    { path: "/ours/two.pdf", name: "two.pdf", size: 20, md5: null },
    { path: "/elsewhere/three.pdf", name: "three.pdf", size: 30, md5: null },
    { path: "/nowhere/four.pdf", name: "four.pdf", size: 40, md5: null },
  ];
  const annotated = annotate(hits, {
    savedPaths: new Set(["/ours/two.pdf"]),
    byMd5: new Map([["aaa", "/kept/one.pdf"]]),
    byNameSize: new Map([["three.pdf\u000030", "/kept/three.pdf"]]),
  });
  assert.deepEqual(annotated.map((hit) => hit.recorded), [
    "/kept/one.pdf", "/ours/two.pdf", "/kept/three.pdf", null,
  ]);
  assert.deepEqual(annotated.map((hit) => hit.recordedWhy), ["md5", "path", "name+size", ""]);
});

test("a recorded folder is not called 'never seen'", () => {
  const annotated = annotate(
    [{ path: "/我的转存/示例资料库", name: "示例资料库", size: 0, md5: null, isDir: true }],
    { savedPaths: new Set([
      "/我的转存/示例资料库/sampleShow/2026/sampleShow2026.11.pdf",
      "/我的转存/示例资料库/sample issue/sample issue2026.11.pdf",
      "/我的转存/示例目录/other.pdf",
    ]) },
  );
  assert.equal(annotated[0].recordedWhy, "dir:2", "a folder counts the recorded files inside it");
  assert.equal(annotated[0].recorded, "/我的转存/示例资料库");
});

test("a search writes its window and its coverage, and a full window is not 'absent'", async () => {
  const { db, close } = setup();
  try {
    const access = fakeAccess({ entries: [{ path: "/a/one.pdf", name: "one.pdf", size: 1, md5: "aa" }], total: SEARCH_WINDOW });
    const result = await searchAndIndex(access, db, { provider: "baidu", accountId: 2, keyword: "one" });
    assert.equal(result.hits.length, 1);
    assert.equal(result.truncated, true, "total at the window size means the answer may be cut short");
    assert.equal(access.calls[0].body.num, SEARCH_WINDOW, "ask for the whole window");

    const stats = driveIndex.stats(db, { provider: "baidu", accountId: 2 });
    assert.equal(stats.rows, 1);
    assert.equal(stats.queries, 1);
    assert.equal(stats.truncated, 1);
    const [recent] = driveIndex.recentQueries(db, { provider: "baidu", accountId: 2 });
    assert.equal(recent.keyword, "one");
    assert.equal(recent.returned, 1);
    assert.equal(recent.total, SEARCH_WINDOW);
    assert.equal(recent.source, "manual");

    // Searching the same term again updates the row instead of duplicating it.
    await searchAndIndex(fakeAccess({ entries: [{ path: "/a/one.pdf", name: "one.pdf", size: 2 }], total: 1 }), db,
      { provider: "baidu", accountId: 2, keyword: "one" });
    assert.equal(driveIndex.stats(db, { provider: "baidu", accountId: 2 }).rows, 1);
    assert.equal(driveIndex.stats(db, { provider: "baidu", accountId: 2 }).queries, 2);
  } finally {
    close();
  }
});

test("a failed search is recorded as failed, never as zero results", async () => {
  const { db, close } = setup();
  try {
    const failure = Object.assign(new Error("接口超时"), { code: "NETWORK_ERROR" });
    await assert.rejects(
      () => searchAndIndex(fakeAccess(failure), db, { provider: "baidu", accountId: 2, keyword: "x" }),
      /接口超时/,
    );
    const [recent] = driveIndex.recentQueries(db, { provider: "baidu", accountId: 2 });
    assert.equal(recent.returned, 0);
    assert.match(recent.error, /接口超时/);
    assert.equal(driveIndex.stats(db, { provider: "baidu", accountId: 2 }).rows, 0);
  } finally {
    close();
  }
});

test("sweep keywords come from what we already know, deduped and bounded", () => {
  const { db, close } = setup();
  try {
    const baidu = accounts.create(db, { provider: "baidu", name: "main", credentialEnc: "enc" });
    const quark = accounts.create(db, { provider: "quark", name: "main", credentialEnc: "enc" });
    const base = {
      sourceProvider: "baidu", sourceAccountId: baidu, targetProvider: "quark", targetAccountId: quark,
      shareUrl: "u", pwdEnc: null, sourceSaveDir: "", transferMode: "native", cron: null,
    };
    subs.create(db, { ...base, name: "sampleShow", targetDir: "/我的转存/示例资料库" });
    subs.create(db, { ...base, name: "sampleShow", targetDir: "/我的转存/示例资料" });
    subs.create(db, { ...base, name: "NEBULA", targetDir: "/我的转存/示例资料库" });
    // A one-character name and the drive's own top-level folder are not topics:
    // searching them returns everything and makes the index useless.
    subs.create(db, { ...base, name: "1", targetDir: "/我的转存/下载" });
    const plan = keywordPlan(db);
    assert.deepEqual(plan, ["sampleShow", "示例资料库", "示例资料", "NEBULA"]);
    assert.equal(keywordPlan(db, { limit: 2 }).length, 2);

    // A visible-account set must keep another account's topics out of the plan.
    const hidden = accounts.create(db, { provider: "baidu", name: "hidden", credentialEnc: "enc" });
    subs.create(db, {
      ...base, sourceAccountId: hidden, targetAccountId: hidden,
      name: "private", targetDir: "/hidden/private",
    });
    const scoped = keywordPlan(db, { accountIds: [baidu] });
    assert.ok(!scoped.includes("private"), "hidden account keywords are filtered");
    assert.ok(!scoped.includes("hidden"), "hidden account directory names are filtered");
    assert.deepEqual(keywordPlan(db, { accountIds: [] }), []);
  } finally {
    close();
  }
});
