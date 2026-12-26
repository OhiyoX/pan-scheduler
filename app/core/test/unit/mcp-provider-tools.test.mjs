import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as providers from "../../src/db/repositories/providers.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as items from "../../src/db/repositories/items.mjs";
import * as downloads from "../../src/db/repositories/downloads.mjs";
import * as relays from "../../src/db/repositories/relays.mjs";
import { createTools, resolveUploadPath } from "../../src/mcp/tools.mjs";
import { asError } from "../../src/mcp/server.mjs";
import { validateSubscription } from "../../src/domain/subscription-validation.mjs";
import { HubError } from "../../src/util/errors.mjs";

const SECRET = "s".repeat(40);
const CAPABILITIES = [
  "own.list", "own.meta", "own.mkdir", "own.rename", "own.copy", "own.remove",
  "own.recycle", "own.share", "own.upload",
];

const ONE_FILE = (path) => [{ name: "e01.mkv", path: `${path}/e01.mkv`, is_dir: false }];

// The core path has to exist on disk before an upload is accepted; tests use a
// real temp root instead of the production `/data/tmp`.
function coreUploadDir() {
  return mkdtempSync(join(tmpdir(), "mcp-upload-")).split("\\").join("/");
}

function addFile(root, relative) {
  const full = posix.join(root, relative);
  mkdirSync(posix.dirname(full), { recursive: true });
  writeFileSync(full, "bytes");
  return full;
}

function env({
  can = () => true, sourceStatus = "ok", uploadRoots = ["/uploads"],
  adapterUploadRoot = "/uploads",
  listEntries = ONE_FILE, runner = { run: async () => ({ runId: 77, discovered: 1, newItems: 1 }) },
  uploadStatus = () => ({ ok: true, state: "running", bytes_done: 5, bytes_total: 10 }),
} = {}) {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "mcp-")), "hub.db") });
  providers.upsert(db, {
    provider: "baidu", displayName: "百度", manifest: { capabilities: CAPABILITIES }, status: "ok",
  });
  providers.upsert(db, {
    provider: "quark", displayName: "夸克", manifest: { capabilities: CAPABILITIES }, status: "ok",
  });
  const source = accounts.create(db, {
    provider: "baidu", name: "src", credentialEnc: "enc-baidu", status: sourceStatus,
  });
  const target = accounts.create(db, { provider: "quark", name: "dst", credentialEnc: "enc-quark" });

  const calls = [];
  const client = {
    async call(method, path, body) {
      calls.push({ method, path, body });
      if (path === "/v1/own/list") {
        // A fixture may answer a single page (array) or several pages
        // ({entries,total}); both stay supported.
        const result = listEntries(body.path, body.page);
        const entries = Array.isArray(result) ? result : result.entries;
        const total = Array.isArray(result) ? entries.length : result.total;
        return { ok: true, entries, total };
      }
      if (path === "/v1/own/meta") return { ok: true, entries: [] };
      if (path === "/v1/own/share/list") return { ok: true, shares: [] };
      if (path === "/v1/own/share/create") {
        return { ok: true, share_id: "sh-1", share_url: "https://pan.example/s/1" };
      }
      if (path === "/v1/own/recycle/list") return { ok: true, entries: [] };
      if (path === "/v1/own/search") {
        // Baidu answers one window and ignores page/num: a real search of a broad
        // term comes back with hundreds of rows, which is exactly what must not
        // reach an agent wholesale.
        const entries = Array.from({ length: 120 }, (_, index) => ({
          remote_key: `k${index}`, path: `/p/f${index}.pdf`, name: `f${index}.pdf`, size: 1, is_dir: false,
        }));
        return { ok: true, entries, total: 508 };
      }
      if (path === "/v1/own/upload") return { ok: true, handle: "up-1" };
      if (method === "GET" && path.startsWith("/v1/own/upload/")) return uploadStatus(path);
      return { ok: true };
    },
  };
  const registry = {
    can,
    get: () => client,
    list: () => [{ provider: "baidu", status: "ok" }, { provider: "quark", status: "ok" }],
  };
  const tools = createTools({
    db,
    actor: "pi",
    registry,
    runner,
    config: { appSecret: SECRET, uploadRoots, adapterUploadRoot },
    decryptCredential: (blob) => (blob === "enc-baidu" ? "cred-baidu" : "cred-quark"),
  });
  return { db, tools, calls, source, target, registry, runner };
}

function addSubscription(db, source, target, overrides = {}) {  const id = subs.create(db, {
    sourceProvider: "baidu",
    sourceAccountId: source,
    targetProvider: "quark",
    targetAccountId: target,
    name: "show",
    shareUrl: "https://pan.baidu.com/s/1",
    targetDir: "/dst/show",
    sourceSaveDir: "/relay/show",
    transferMode: "relay",
    cron: "0 3 * * *",
    ...overrides,
  });
  subs.update(db, id, { next_run_at: Date.now() + 60_000 });
  return id;
}

function lastAudit(db) {
  return db.prepare("SELECT actor,action,payload_json,result FROM audit_log ORDER BY id DESC LIMIT 1").get();
}

function auditCount(db) {
  return Number(db.prepare("SELECT COUNT(*) AS c FROM audit_log").get().c);
}

test("search_drive hands an agent one page plus how to get the next", async () => {
  const { tools, source } = env();
  const first = await tools.searchDrive({ provider: "baidu", accountId: source, keyword: "f" });
  assert.equal(first.returned, 20, "the default page is small enough to read");
  assert.equal(first.total, 508, "the provider's total is reported, not the page size");
  assert.equal(first.window, 120, "the window we actually received");
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 20);

  const second = await tools.searchDrive({ provider: "baidu", accountId: source, keyword: "f", offset: first.nextOffset, limit: 100 });
  assert.equal(second.offset, 20);
  assert.equal(second.returned, 100);
  assert.equal(second.hasMore, false, "nothing left after the window");
  assert.equal(second.nextOffset, null);
});

test("create_subscription records the providers, schedules it and audits the token label", () => {
  const { db, tools, source, target } = env();
  const out = tools.createSubscription({
    sourceProvider: "baidu",
    sourceAccountId: source,
    targetProvider: "quark",
    targetAccountId: target,
    name: "show",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/dst/show",
    sourceSaveDir: "/relay/show",
    transferMode: "relay",
    pwd: "s3cret",
    cron: "0 3 * * *",
  });

  assert.ok(out.id);
  const row = subs.get(db, out.id);
  assert.equal(row.source_provider, "baidu");
  assert.equal(row.source_account_id, source);
  assert.equal(row.target_provider, "quark");
  assert.equal(row.target_account_id, target);
  assert.ok(row.next_run_at > Date.now(), "next_run_at is scheduled in the future");
  assert.ok(row.pwd_enc, "pwd is stored encrypted");
  assert.notEqual(row.pwd_enc, "s3cret");

  const audit = lastAudit(db);
  assert.equal(audit.actor, "pi");
  assert.equal(audit.action, "create_subscription");
  assert.ok(!String(audit.payload_json).includes("s3cret"), "pwd never reaches the audit payload");
  assert.ok(!String(audit.payload_json).includes("cred-"));
  assert.ok(!String(audit.payload_json).includes("BDUSS"));
});

test("create_subscription rejects native cross-provider, auto cross-identity without relay dir, bad cron", () => {
  const { db, tools, source, target } = env();
  const base = {
    sourceProvider: "baidu",
    sourceAccountId: source,
    targetProvider: "quark",
    targetAccountId: target,
    name: "show",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/dst/show",
  };

  assert.throws(
    () => tools.createSubscription({ ...base, transferMode: "native" }),
    (error) => error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () => tools.createSubscription({ ...base, transferMode: "auto" }),
    (error) => error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () => tools.createSubscription({ ...base, transferMode: "relay", sourceSaveDir: "/relay", cron: "not a cron" }),
    (error) => error.code === "VALIDATION_ERROR",
  );
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS c FROM subscriptions").get().c), 0);
});

test("create_subscription rejects an account that does not belong to the provider", () => {
  const { tools, source, target } = env();
  assert.throws(
    () => tools.createSubscription({
      sourceProvider: "quark",
      sourceAccountId: source,
      targetProvider: "quark",
      targetAccountId: target,
      name: "show",
      shareUrl: "u",
      targetDir: "/dst",
      transferMode: "relay",
      sourceSaveDir: "/relay",
    }),
    (error) => error.code === "VALIDATION_ERROR",
  );
});

test("create_subscription rejects a provider that is down or lacks a required capability", () => {
  const base = {
    sourceProvider: "baidu",
    targetProvider: "quark",
    name: "show",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/dst/show",
    sourceSaveDir: "/relay/show",
    transferMode: "relay",
  };

  const down = env();
  providers.upsert(down.db, {
    provider: "quark",
    displayName: "夸克",
    manifest: { capabilities: CAPABILITIES },
    status: "down",
    error: "adapter unreachable",
  });
  assert.throws(
    () => down.tools.createSubscription({
      ...base, sourceAccountId: down.source, targetAccountId: down.target,
    }),
    (error) => error.code === "VALIDATION_ERROR"
      && /不可用/.test(error.details?.target_provider ?? "")
      && error.details.target_provider.includes("夸克"),
    "an unhealthy target is a 422 naming the provider",
  );
  assert.equal(subs.list(down.db).length, 0);

  const capped = env({ can: (provider, capability) => !(provider === "quark" && capability === "own.upload") });
  assert.throws(
    () => capped.tools.createSubscription({
      ...base, sourceAccountId: capped.source, targetAccountId: capped.target,
    }),
    (error) => error.code === "VALIDATION_ERROR"
      && /own\.upload/.test(error.details?.target_provider ?? ""),
    "the missing capability is named in the field error",
  );
  assert.equal(subs.list(capped.db).length, 0);
});

test("update_subscription un-parks an errored, disabled row and recomputes the schedule", () => {
  const { db, tools, source, target } = env();
  const id = addSubscription(db, source, target);
  subs.update(db, id, { status: "error", status_reason: "adapter down", enabled: 0, next_run_at: 1 });

  const out = tools.updateSubscription({ id, cron: "0 4 * * *" });
  const row = subs.get(db, id);
  assert.equal(out.id, id);
  assert.equal(row.status, "active");
  assert.equal(row.status_reason, null);
  assert.equal(row.enabled, 1);
  assert.equal(row.cron, "0 4 * * *");
  assert.ok(row.next_run_at > Date.now(), "next_run_at is recomputed from the new cron");

  // The audit records the new value, not just the column name.
  const audit = JSON.parse(lastAudit(db).payload_json);
  assert.deepEqual(audit.fields, { cron: "0 4 * * *" });

  const paused = tools.updateSubscription({ id, enabled: false });
  assert.equal(paused.enabled, false);
  assert.equal(subs.get(db, id).enabled, 0);
  assert.equal(lastAudit(db).action, "update_subscription");
});

test("update_subscription keeps a parked row parked when it only pauses", () => {
  // Pausing a dead link must not relabel it 正常: the share is still broken, and
  // the operator needs 已暂停 + 异常 to tell it apart from a healthy pause.
  const { db, tools, source, target } = env();
  const id = addSubscription(db, source, target);
  subs.update(db, id, { status: "invalid", status_reason: "分享链接已失效", enabled: 1 });

  const out = tools.updateSubscription({ id, enabled: false });
  const row = subs.get(db, id);
  assert.equal(out.enabled, false);
  assert.equal(row.enabled, 0);
  assert.equal(row.status, "invalid");
  assert.equal(row.status_reason, "分享链接已失效");
  assert.equal(row.next_run_at, null, "a paused row has no next run");
});

test("update_subscription re-validates the merged row", () => {
  const { db, tools, source, target } = env();
  const id = addSubscription(db, source, target);
  assert.throws(
    () => tools.updateSubscription({ id, transferMode: "native" }),
    (error) => error.code === "VALIDATION_ERROR",
  );
  // A rejected update leaves the row untouched.
  const row = subs.get(db, id);
  assert.equal(row.transfer_mode, "relay");
  assert.equal(row.status, "active");
});

test("a null cron or target dir is a field error, not an INTERNAL write failure", () => {
  const { db, tools, source, target } = env();
  const id = addSubscription(db, source, target);

  for (const [field, column, message] of [
    ["cron", "cron", "请填写 Cron 表达式。"],
    ["targetDir", "target_dir", "请填写保存目录。"],
  ]) {
    assert.throws(
      () => tools.updateSubscription({ id, [field]: null }),
      (error) => error.code === "VALIDATION_ERROR" && error.status === 422
        && error.details?.[column] === message,
      `${field}: null must be rejected before the NOT NULL write`,
    );
  }

  // The stored row is unchanged, including the schedule.
  const row = subs.get(db, id);
  assert.equal(row.cron, "0 3 * * *");
  assert.equal(row.target_dir, "/dst/show");
  assert.equal(row.status, "active");

  // A null for an optional NOT NULL column means "unchanged", not a write.
  const out = tools.updateSubscription({ id, transferMode: null, downloadEnabled: null });
  assert.equal(out.enabled, true);
  const kept = subs.get(db, id);
  assert.equal(kept.transfer_mode, "relay");
  assert.equal(kept.download_enabled, 1);

  // The shared validator reports the same errors when the stored row itself
  // carries a null for a required column.
  const stored = { ...subs.get(db, id), cron: null, target_dir: null };
  const { errors } = validateSubscription(db, {}, { mode: "update", existing: stored });
  assert.equal(errors.cron, "请填写 Cron 表达式。");
  assert.equal(errors.target_dir, "请填写保存目录。");
});

test("file tools call the adapter with the decrypted credential and snake_case bodies", async () => {
  const { tools, calls, source } = env();

  const listed = await tools.listFiles({ provider: "baidu", accountId: source, path: "/x", page: 2, pageSize: 50 });
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    path: "/v1/own/list",
    body: { credential: "cred-baidu", path: "/x", page: 2, page_size: 50 },
  });
  assert.equal(listed.entries.length, 1);

  await tools.getFileMeta({ provider: "baidu", accountId: source, paths: ["/x/a.mkv"] });
  assert.deepEqual(calls.at(-1).body, { credential: "cred-baidu", paths: ["/x/a.mkv"] });

  await tools.mkdir({ provider: "baidu", accountId: source, path: "/new" });
  assert.deepEqual(calls.at(-1).body, { credential: "cred-baidu", path: "/new" });

  await tools.copy({ provider: "baidu", accountId: source, from: "/a", to: "/b", confirm: true });
  assert.deepEqual(calls.at(-1).body, { credential: "cred-baidu", from: "/a", to: "/b" });

  await tools.createShare({
    provider: "baidu", accountId: source, paths: ["/a"], periodDays: 3, password: "pw", confirm: true,
  });
  assert.deepEqual(calls.at(-1).body, {
    credential: "cred-baidu", paths: ["/a"], period_days: 3, password: "pw",
  });

  const shares = await tools.listShares({ provider: "baidu", accountId: source });
  assert.deepEqual(shares.shares, []);

  await tools.cancelShare({ provider: "baidu", accountId: source, shareIds: ["s1"], confirm: "s1" });
  assert.deepEqual(calls.at(-1).body, { credential: "cred-baidu", share_ids: ["s1"] });

  await tools.restoreRecycle({ provider: "baidu", accountId: source, ids: ["k1"], confirm: true });
  assert.deepEqual(calls.at(-1).body, { credential: "cred-baidu", fs_ids: ["k1"] });

  await tools.listRecycle({ provider: "baidu", accountId: source });
  assert.deepEqual(calls.at(-1).body, { credential: "cred-baidu", num: 50 });

  const root = coreUploadDir();
  const localPath = addFile(root, "movie.mkv");
  const uploadEnv = env({ uploadRoots: [root] });
  const out = await uploadEnv.tools.uploadLocal({
    provider: "baidu", accountId: uploadEnv.source, localPath, targetPath: "/dst/movie.mkv", confirm: true,
  });
  assert.deepEqual(out, { handle: "up-1" });
  assert.deepEqual(uploadEnv.calls.at(-1).body, {
    credential: "cred-baidu", local_path: "/uploads/movie.mkv", target_path: "/dst/movie.mkv",
  });
});

test("search_files walks at most `depth` levels", async () => {
  const tree = {
    "/": [
      { name: "a", path: "/a", is_dir: true },
      { name: "show.mkv", path: "/show.mkv", is_dir: false },
    ],
    "/a": [
      { name: "b", path: "/a/b", is_dir: true },
      { name: "a.mkv", path: "/a/a.mkv", is_dir: false },
    ],
    "/a/b": [{ name: "deep.mkv", path: "/a/b/deep.mkv", is_dir: false }],
  };
  const { tools, calls, source } = env({ listEntries: (path) => tree[path] ?? [] });

  const shallow = await tools.searchFiles({
    provider: "baidu", accountId: source, query: "mkv", path: "/", depth: 1,
  });
  assert.deepEqual(shallow.entries.map((entry) => entry.path), ["/show.mkv", "/a/a.mkv"]);
  assert.deepEqual(calls.map((call) => call.body.path), ["/", "/a"]);

  calls.length = 0;
  const deep = await tools.searchFiles({
    provider: "baidu", accountId: source, query: "mkv", path: "/", depth: 2,
  });
  assert.deepEqual(deep.entries.map((entry) => entry.path), ["/show.mkv", "/a/a.mkv", "/a/b/deep.mkv"]);
  assert.deepEqual(calls.map((call) => call.body.path), ["/", "/a", "/a/b"]);

  const none = await tools.searchFiles({
    provider: "baidu", accountId: source, query: "mkv", path: "/", depth: 0,
  });
  assert.deepEqual(none.entries.map((entry) => entry.path), ["/show.mkv"]);
});

test("search_files follows pagination to find a match on a later page", async () => {
  const firstPage = Array.from({ length: 200 }, (_, index) => ({
    name: `f${index}.bin`, path: `/f${index}.bin`, is_dir: false,
  }));
  const { tools, calls, source } = env({
    listEntries: (path, page) => {
      if (path !== "/") return { entries: [], total: 0 };
      if (page === 1) return { entries: firstPage, total: 201 };
      return { entries: [{ name: "needle.mkv", path: "/needle.mkv", is_dir: false }], total: 201 };
    },
  });

  const out = await tools.searchFiles({
    provider: "baidu", accountId: source, query: "needle", path: "/", depth: 0,
  });
  assert.deepEqual(out.entries.map((entry) => entry.path), ["/needle.mkv"]);
  assert.equal(out.truncated, false);
  assert.deepEqual(calls.map((call) => call.body.page), [1, 2]);
});

test("search_files pages past a Baidu total that only reports the page length", async () => {
  const firstPage = Array.from({ length: 200 }, (_, index) => ({
    name: `f${index}.bin`, path: `/f${index}.bin`, is_dir: false,
  }));
  const { tools, calls, source } = env({
    // Baidu's list_own returns `total: len(entries)`, so page 1 reports 200 of
    // 200 and only page fullness can prove there is a page 2.
    listEntries: (path, page) => {
      if (path !== "/") return { entries: [], total: 0 };
      if (page === 1) return { entries: firstPage, total: 200 };
      return { entries: [{ name: "needle.mkv", path: "/needle.mkv", is_dir: false }], total: 1 };
    },
  });

  const out = await tools.searchFiles({
    provider: "baidu", accountId: source, query: "needle", path: "/", depth: 0,
  });
  assert.deepEqual(out.entries.map((entry) => entry.path), ["/needle.mkv"]);
  assert.equal(out.truncated, false, "a walk that ended on a partial page is complete");
  assert.deepEqual(
    calls.map((call) => call.body.page), [1, 2],
    "page 2 is requested even though total === entries.length on page 1",
  );
});

test("search_files reports truncation when the page cap cuts a Baidu-shaped walk", async () => {
  const { tools, calls, source } = env({
    // Every page is full and `total` stays the page length, so only the page
    // cap can end the walk.
    listEntries: (path, page) => ({
      entries: Array.from({ length: 200 }, (_, index) => ({
        name: `p${page}-${index}.bin`, path: `/p${page}-${index}.bin`, is_dir: false,
      })),
      total: 200,
    }),
  });

  const out = await tools.searchFiles({
    provider: "baidu", accountId: source, query: "needle", path: "/", depth: 0,
  });
  assert.deepEqual(out.entries, []);
  assert.equal(out.truncated, true, "the page cap leaves later entries unsearched");
  assert.equal(calls.length, 20, "one directory is capped at 20 pages");
});

test("search_files keeps paging when the adapter caps a page below the requested size", async () => {
  const { tools, calls, source } = env({
    // Quark reports the real folder total; its API may also return fewer
    // entries than asked for, so the total is the only "more remains" signal.
    listEntries: (path, page) => {
      const total = 120;
      const start = (page - 1) * 50;
      const entries = Array.from({ length: Math.max(0, Math.min(50, total - start)) }, (_, index) => {
        const number = start + index;
        const name = number === 119 ? "needle.mkv" : `q${number}.bin`;
        return { name, path: `/${name}`, is_dir: false };
      });
      return { entries, total };
    },
  });

  const out = await tools.searchFiles({
    provider: "baidu", accountId: source, query: "needle", path: "/", depth: 0,
  });
  assert.deepEqual(out.entries.map((entry) => entry.path), ["/needle.mkv"]);
  assert.equal(out.truncated, false);
  assert.deepEqual(calls.map((call) => call.body.page), [1, 2, 3]);
});

test("search_files stops at depth 5 and reports truncation", async () => {
  const listEntries = (path) => {
    const level = path === "/" ? 0 : path.split("/").length - 1;
    const child = level === 0 ? "/d1" : `${path}/d${level + 1}`;
    return level >= 6
      ? [{ name: "deep.mkv", path: `${path}/deep.mkv`, is_dir: false }]
      : [{ name: `d${level + 1}`, path: child, is_dir: true }];
  };
  const { tools, calls, source } = env({ listEntries });

  const out = await tools.searchFiles({
    provider: "baidu", accountId: source, query: "deep", path: "/", depth: 10,
  });
  assert.deepEqual(out.entries, []);
  assert.equal(out.truncated, true, "the depth clamp hides deeper matches");
  assert.equal(calls.length, 6, "levels 0..5 are listed, exactly up to the clamp");
});

test("search_files stops at the match cap and reports truncation", async () => {
  const all = Array.from({ length: 2200 }, (_, index) => ({
    name: `e${index}.mkv`, path: `/e${index}.mkv`, is_dir: false,
  }));
  const { tools, calls, source } = env({
    listEntries: (path, page) => ({
      entries: all.slice((page - 1) * 200, page * 200),
      total: all.length,
    }),
  });

  const out = await tools.searchFiles({
    provider: "baidu", accountId: source, query: "mkv", path: "/", depth: 0,
  });
  assert.equal(out.entries.length, 2000);
  assert.equal(out.truncated, true);
  assert.equal(calls.length, 10);
});

test("file tools reject a missing capability before touching the adapter", async () => {
  const seen = [];
  const { tools, calls, source } = env({ can: (provider, capability) => {
    seen.push(capability);
    return capability !== "own.mkdir";
  } });
  await assert.rejects(
    () => tools.mkdir({ provider: "baidu", accountId: source, path: "/new" }),
    (error) => error.code === "CAPABILITY_UNSUPPORTED" && /own\.mkdir/.test(error.message),
  );
  assert.ok(seen.includes("own.mkdir"));
  assert.equal(calls.length, 0, "the adapter is never called without the capability");
});

test("file tools reject a provider/account mismatch", async () => {
  const { tools, source } = env();
  await assert.rejects(
    () => tools.listFiles({ provider: "quark", accountId: source }),
    (error) => error.code === "PROVIDER_MISMATCH",
  );
  await assert.rejects(
    () => tools.listFiles({ provider: "baidu", accountId: 9999 }),
    (error) => error.code === "NOT_FOUND",
  );
});

test("file tools reject an account that is not ok", async () => {
  const { tools, source } = env({ sourceStatus: "expired" });
  await assert.rejects(
    () => tools.listFiles({ provider: "baidu", accountId: source }),
    (error) => error.code === "ACCOUNT_DISABLED",
  );
});

test("destructive tools demand the documented confirm values and write no audit on failure", async () => {
  const { db, tools, calls, source } = env();

  await assert.rejects(
    () => tools.remove({ provider: "baidu", accountId: source, paths: ["/a", "/b"], confirm: "/a" }),
    (error) => error.code === "CONFIRM_REQUIRED",
  );
  await assert.rejects(
    () => tools.rename({ provider: "baidu", accountId: source, from: "/a", to: "/b", confirm: "yes" }),
    (error) => error.code === "CONFIRM_REQUIRED",
  );
  await assert.rejects(
    () => tools.cancelShare({ provider: "baidu", accountId: source, shareIds: ["s1", "s2"], confirm: "s1" }),
    (error) => error.code === "CONFIRM_REQUIRED",
  );
  await assert.rejects(
    () => tools.restoreRecycle({ provider: "baidu", accountId: source, ids: ["k1", "k2"], confirm: false }),
    (error) => error.code === "CONFIRM_REQUIRED",
  );
  await assert.rejects(
    () => tools.restoreRecycle({ provider: "baidu", accountId: source, ids: [], confirm: true }),
    (error) => error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () => tools.deleteSubscription({ id: 1, confirm: false }),
    (error) => error.code === "CONFIRM_REQUIRED",
  );
  assert.equal(auditCount(db), 0);
  assert.equal(calls.length, 0, "a refused confirm never reaches the adapter");
});

test("upload_local translates the core upload root to the adapter mount", async () => {
  // The shipped env pair, path for path.
  assert.deepEqual(resolveUploadPath("/data/tmp/x.mkv", ["/data/tmp"], "/uploads"), {
    localPath: "/data/tmp/x.mkv",
    adapterPath: "/uploads/x.mkv",
  });
  assert.deepEqual(resolveUploadPath("/data/tmp/sub/x.mkv", ["/data/tmp"], "/uploads"), {
    localPath: "/data/tmp/sub/x.mkv",
    adapterPath: "/uploads/sub/x.mkv",
  });
  assert.equal(resolveUploadPath("/data/tmp-evil/x.mkv", ["/data/tmp"], "/uploads"), null);
  assert.equal(resolveUploadPath("/data/tmp/x.mkv", [], "/uploads"), null);

  // Production: UPLOAD_ROOTS=/data/tmp and ADAPTER_UPLOAD_ROOT=/uploads (the
  // compose mount). A test cannot create /data/tmp on every host, so the core
  // root is a temp dir; the translation under test is the same.
  const root = coreUploadDir();
  const nested = addFile(root, "sub/x.mkv");
  const { db, tools, calls, source } = env({ uploadRoots: [root], adapterUploadRoot: "/uploads" });

  const out = await tools.uploadLocal({
    provider: "baidu", accountId: source, localPath: nested, targetPath: "/dst/x.mkv", confirm: true,
  });
  assert.deepEqual(out, { handle: "up-1" });
  assert.equal(calls.at(-1).body.local_path, "/uploads/sub/x.mkv");
  assert.equal(calls.at(-1).body.target_path, "/dst/x.mkv");
  assert.equal(calls.at(-1).body.credential, "cred-baidu");

  // Audit keeps the core path the operator knows, not the adapter's view.
  const audit = JSON.parse(lastAudit(db).payload_json);
  assert.equal(audit.localPath, nested);
});

test("upload_local rejects a missing file or a directory", async () => {
  const root = coreUploadDir();
  mkdirSync(posix.join(root, "folder"), { recursive: true });
  const { tools, calls, source } = env({ uploadRoots: [root] });

  for (const localPath of [posix.join(root, "missing.mkv"), posix.join(root, "folder")]) {
    await assert.rejects(
      () => tools.uploadLocal({
        provider: "baidu", accountId: source, localPath, targetPath: "/dst/x", confirm: true,
      }),
      (error) => error.code === "UPLOAD_PATH_DENIED",
      `${localPath} is refused`,
    );
  }
  assert.equal(calls.length, 0, "a file that does not exist never reaches the adapter");
});

test("get_upload_status maps the adapter answer and keeps the scope checks", async () => {
  const { tools, calls, source } = env({
    uploadStatus: () => ({ ok: true, state: "failed", bytes_done: 3, bytes_total: 10, error: "boom" }),
  });
  const status = await tools.getUploadStatus({
    provider: "baidu", accountId: source, handle: "up-7",
  });
  assert.deepEqual(status, {
    state: "failed", bytes_done: 3, bytes_total: 10, error: "boom",
  });
  assert.deepEqual(calls.at(-1), {
    method: "GET", path: "/v1/own/upload/up-7", body: undefined,
  });

  const running = env({ uploadStatus: () => ({ ok: true, state: "running", bytes_done: 2, bytes_total: 8 }) });
  assert.deepEqual(
    await running.tools.getUploadStatus({ provider: "baidu", accountId: running.source, handle: "up-8" }),
    { state: "running", bytes_done: 2, bytes_total: 8, error: null },
  );

  await assert.rejects(
    () => tools.getUploadStatus({ provider: "quark", accountId: source, handle: "up-7" }),
    (error) => error.code === "PROVIDER_MISMATCH",
  );
  const capped = env({ can: (provider, capability) => capability !== "own.upload" });
  await assert.rejects(
    () => capped.tools.getUploadStatus({ provider: "baidu", accountId: capped.source, handle: "up-7" }),
    (error) => error.code === "CAPABILITY_UNSUPPORTED",
  );
  await assert.rejects(
    () => tools.getUploadStatus({ provider: "baidu", accountId: source, handle: "" }),
    (error) => error.code === "VALIDATION_ERROR",
  );
});

test("upload_local enforces uploadRoots and denies when none are configured", async () => {
  const { db, tools, source } = env();
  await assert.rejects(
    () => tools.uploadLocal({
      provider: "baidu", accountId: source, localPath: "/etc/passwd", targetPath: "/dst/x", confirm: true,
    }),
    (error) => error.code === "UPLOAD_PATH_DENIED",
  );
  // A sibling that merely shares the prefix is not inside the root.
  await assert.rejects(
    () => tools.uploadLocal({
      provider: "baidu", accountId: source, localPath: "/uploads-evil/x", targetPath: "/dst/x", confirm: true,
    }),
    (error) => error.code === "UPLOAD_PATH_DENIED",
  );

  const empty = env({ uploadRoots: [] });
  await assert.rejects(
    () => empty.tools.uploadLocal({
      provider: "baidu", accountId: empty.source, localPath: "/uploads/x", targetPath: "/dst/x", confirm: true,
    }),
    (error) => error.code === "UPLOAD_PATH_DENIED",
  );

  assert.equal(auditCount(db), 0, "a denied upload never audits");
});

test("upload_local rejects traversal, separators and control characters", async () => {
  const { db, tools, calls, source } = env();
  for (const localPath of [
    "/uploads/../x",
    "/uploads/..",
    "/uploads/./a",
    "/uploads/../../proc/self/environ",
    "..\\x",
    "/uploads/\u0000/a",
    "/uploads\n/a",
    "/uploads-evil/x",
  ]) {
    await assert.rejects(
      () => tools.uploadLocal({
        provider: "baidu", accountId: source, localPath, targetPath: "/dst/x", confirm: true,
      }),
      (error) => error.code === "UPLOAD_PATH_DENIED",
      `${JSON.stringify(localPath)} is denied`,
    );
  }
  assert.equal(calls.length, 0, "a denied path never reaches the adapter");
  assert.equal(auditCount(db), 0);

  const root = coreUploadDir();
  const localPath = addFile(root, "a/b");
  const okEnv = env({ uploadRoots: [root] });
  const ok = await okEnv.tools.uploadLocal({
    provider: "baidu", accountId: okEnv.source, localPath, targetPath: "/dst/b", confirm: true,
  });
  assert.deepEqual(ok, { handle: "up-1" });
  assert.deepEqual(okEnv.calls.at(-1).body, {
    credential: "cred-baidu", local_path: "/uploads/a/b", target_path: "/dst/b",
  });
});

test("run_subscription_now refuses only a disabled subscription, like the web endpoint", async () => {
  const { db, tools, source, target } = env();
  const id = addSubscription(db, source, target);

  subs.update(db, id, { enabled: 0 });
  await assert.rejects(
    () => tools.runSubscriptionNow({ id }),
    (error) => error.code === "SUBSCRIPTION_DISABLED" && error.status === 422
      && error.message.includes("订阅已停用"),
  );
  assert.equal(auditCount(db), 0, "a refused run writes no audit");

  // An enabled row the scheduler parked in `status='error'` is still runnable:
  // the web /run endpoint and the runner only gate on `enabled`.
  subs.update(db, id, { enabled: 1, status: "error" });
  const summary = await tools.runSubscriptionNow({ id });
  assert.equal(summary.runId, 77);
  assert.equal(lastAudit(db).action, "run_subscription_now");

  await assert.rejects(
    () => tools.runSubscriptionNow({ id: 999 }),
    (error) => error.code === "NOT_FOUND",
  );
});

test("run_subscription_now does not audit when the runner starts nothing", async () => {
  const { db, tools, source, target } = env({ runner: { run: async () => ({ runId: 0 }) } });
  const id = addSubscription(db, source, target);

  const summary = await tools.runSubscriptionNow({ id });
  assert.equal(summary.runId, 0);
  assert.equal(auditCount(db), 0, "runId 0 is not audited as a run");
});

test("create_subscription passes downloadEnabled and downloadSubdir through", () => {
  const { db, tools, source, target } = env();
  const out = tools.createSubscription({
    sourceProvider: "baidu",
    sourceAccountId: source,
    targetProvider: "quark",
    targetAccountId: target,
    name: "show",
    shareUrl: "u",
    targetDir: "/dst/show",
    sourceSaveDir: "/relay/show",
    transferMode: "relay",
    downloadEnabled: false,
    downloadSubdir: "/nd/show",
  });
  const row = subs.get(db, out.id);
  assert.equal(row.download_enabled, 0);
  assert.equal(row.download_subdir, "/nd/show");
});

test("subscription views redact a pwd query parameter in the share url", () => {
  const { db, tools, source, target } = env();
  const id = addSubscription(db, source, target, {
    shareUrl: "https://pan.baidu.com/s/1abc?pwd=abcd&x=1",
  });

  const one = tools.getSubscription({ id });
  assert.equal(one.shareUrl, "https://pan.baidu.com/s/1abc?pwd=***&x=1");
  const [listed] = tools.listSubscriptions();
  assert.equal(listed.shareUrl, one.shareUrl);
  assert.ok(!JSON.stringify(tools.listSubscriptions()).includes("abcd"));
});

test("list tools clamp limit and pageSize instead of passing them to SQL", () => {
  const { db, tools, source, target } = env();
  const subId = addSubscription(db, source, target);
  for (let index = 0; index < 3; index += 1) {
    const { id: itemId } = items.upsert(db, subId, {
      remoteKey: `k${index}`, path: `/relay/show/k${index}.mkv`, name: `k${index}.mkv`, size: 1,
    });
    downloads.create(db, {
      itemId, provider: "baidu", accountId: source, remotePath: `/relay/show/k${index}.mkv`,
    });
  }

  assert.equal(tools.listDownloads({ limit: -1 }).length, 1, "LIMIT -1 must not mean unlimited");
  assert.equal(tools.listDownloads({ limit: 0 }).length, 1);
  assert.equal(tools.listDownloads({ limit: 100000 }).length, 3);
  assert.equal(tools.listDownloads().length, 3);
  assert.equal(downloads.count(db, { state: ["queued", "running"] }), 3);
  assert.equal(relays.count(db, { state: "queued" }), 0);
});

test("asError collapses non-Hub errors that carry a code", () => {
  const sqlite = Object.assign(new Error("no such table: subscriptions"), {
    code: "ERR_SQLITE_ERROR", errcode: 1,
  });
  assert.deepEqual(JSON.parse(asError(sqlite).content[0].text), {
    error: "INTERNAL", message: "服务器内部错误",
  });

  const hub = JSON.parse(asError(new HubError("NOT_FOUND", "nope", 404)).content[0].text);
  assert.deepEqual(hub, { error: "NOT_FOUND", message: "nope" });
});

test("relay retry and cancel reset the job and mirror the item state", () => {
  const { db, tools, source, target } = env();
  const subId = addSubscription(db, source, target);
  const itemId = items.upsert(db, subId, {
    remoteKey: "k1", path: "/relay/show/k1.mkv", name: "k1.mkv", size: 10, isDir: false,
  }).id;
  const relayId = relays.create(db, {
    itemId,
    subscriptionId: subId,
    sourceProvider: "baidu",
    sourceAccountId: source,
    targetProvider: "quark",
    targetAccountId: target,
    sourcePath: "/relay/show/k1.mkv",
    targetPath: "/dst/show/k1.mkv",
    stagingPath: "/staging/k1.mkv",
  });
  relays.update(db, relayId, { state: "failed", attempts: 3, error: "boom", handle: "h-1" });

  tools.retryRelay({ id: relayId });
  const retried = relays.get(db, relayId);
  assert.equal(retried.state, "queued");
  assert.equal(retried.handle, null);
  assert.equal(retried.attempts, 0);
  assert.equal(retried.next_retry_at, null);
  assert.equal(retried.error, null);
  assert.equal(items.get(db, itemId).relay_status, "queued");
  assert.equal(items.get(db, itemId).save_status, "pending");

  tools.cancelRelay({ id: relayId });
  const canceled = relays.get(db, relayId);
  assert.equal(canceled.state, "canceled");
  assert.equal(canceled.handle, null);
  assert.equal(items.get(db, itemId).relay_status, "canceled");
  assert.equal(items.get(db, itemId).save_status, "skipped");
  assert.equal(items.get(db, itemId).save_error, "relay canceled");
});

test("MCP retry and cancel refuse a terminal download or relay row", () => {
  const { db, tools, source, target } = env();
  const subId = addSubscription(db, source, target);
  const itemId = items.upsert(db, subId, {
    remoteKey: "k1", path: "/relay/show/k1.mkv", name: "k1.mkv", size: 10, isDir: false,
  }).id;
  const downloadId = downloads.create(db, {
    itemId, provider: "baidu", accountId: source, remotePath: "/relay/show/k1.mkv",
  });
  downloads.update(db, downloadId, { state: "done" });

  for (const call of [() => tools.retryDownload({ id: downloadId }), () => tools.cancelDownload({ id: downloadId })]) {
    assert.throws(
      call,
      (error) => error.code === "TERMINAL_STATE" && error.status === 409,
      "a finished download is not reopened",
    );
  }
  assert.equal(downloads.get(db, downloadId).state, "done");
  assert.equal(items.get(db, itemId).download_status, "queued");

  const { id: relayItem } = items.upsert(db, subId, {
    remoteKey: "r1", path: "/relay/show/r1.mkv", name: "r1.mkv", size: 10,
  });
  items.updateSave(db, relayItem, { status: "saved", savedPath: "/dst/show/r1.mkv" });
  const relayId = relays.create(db, {
    itemId: relayItem,
    subscriptionId: subId,
    sourceProvider: "baidu",
    sourceAccountId: source,
    targetProvider: "quark",
    targetAccountId: target,
    sourcePath: "/relay/show/r1.mkv",
    targetPath: "/dst/show/r1.mkv",
    stagingPath: "/staging/r1.mkv",
  });
  relays.update(db, relayId, { state: "uploaded" });

  for (const call of [() => tools.retryRelay({ id: relayId }), () => tools.cancelRelay({ id: relayId })]) {
    assert.throws(
      call,
      (error) => error.code === "TERMINAL_STATE" && error.status === 409,
      "an uploaded relay is not reopened",
    );
  }
  assert.equal(relays.get(db, relayId).state, "uploaded");
  const saved = items.get(db, relayItem);
  assert.equal(saved.save_status, "saved", "a saved item is never flipped to canceled/skipped");
  assert.notEqual(saved.relay_status, "canceled");
});

test("download retry and cancel mirror the item state", () => {
  const { db, tools, source, target } = env();
  const subId = addSubscription(db, source, target);
  const itemId = items.upsert(db, subId, {
    remoteKey: "k1", path: "/relay/show/k1.mkv", name: "k1.mkv", size: 10, isDir: false,
  }).id;
  const downloadId = downloads.create(db, {
    itemId, provider: "baidu", accountId: source, remotePath: "/relay/show/k1.mkv",
  });
  downloads.update(db, downloadId, { state: "failed", attempts: 2, error: "boom" });

  tools.retryDownload({ id: downloadId });
  const retried = downloads.get(db, downloadId);
  assert.equal(retried.state, "queued");
  assert.equal(retried.attempts, 0);
  assert.equal(retried.error, null);
  assert.equal(items.get(db, itemId).download_status, "queued");

  tools.cancelDownload({ id: downloadId });
  assert.equal(downloads.get(db, downloadId).state, "canceled");
  assert.equal(downloads.get(db, downloadId).handle, null);
  assert.equal(items.get(db, itemId).download_status, "canceled");
});

test("every mutating tool writes an audit row that redacts credentials and pwd", async () => {
  const root = coreUploadDir();
  const uploadPath = addFile(root, "x.mkv");
  const { db, tools, calls, source, target } = env({ uploadRoots: [root] });
  const subId = addSubscription(db, source, target);
  const itemId = items.upsert(db, subId, {
    remoteKey: "k1", path: "/relay/show/k1.mkv", name: "k1.mkv", size: 10, isDir: false,
  }).id;
  const downloadId = downloads.create(db, {
    itemId, provider: "baidu", accountId: source, remotePath: "/relay/show/k1.mkv",
  });
  const relayId = relays.create(db, {
    itemId,
    subscriptionId: subId,
    sourceProvider: "baidu",
    sourceAccountId: source,
    targetProvider: "quark",
    targetAccountId: target,
    sourcePath: "/relay/show/k1.mkv",
    targetPath: "/dst/show/k1.mkv",
    stagingPath: "/staging/k1.mkv",
  });

  tools.updateSubscription({ id: subId, targetDir: "/dst/other" });
  await tools.runSubscriptionNow({ id: subId });
  tools.retryDownload({ id: downloadId });
  tools.cancelDownload({ id: downloadId });
  tools.retryRelay({ id: relayId });
  tools.cancelRelay({ id: relayId });
  await tools.mkdir({ provider: "baidu", accountId: source, path: "/new" });
  await tools.rename({ provider: "baidu", accountId: source, from: "/a", to: "/b", confirm: true });
  await tools.copy({ provider: "baidu", accountId: source, from: "/a", to: "/b", confirm: true });
  await tools.remove({ provider: "baidu", accountId: source, paths: ["/a"], confirm: "/a" });
  await tools.createShare({
    provider: "baidu", accountId: source, paths: ["/a"], password: "sharepw", confirm: true,
  });
  await tools.cancelShare({ provider: "baidu", accountId: source, shareIds: ["s1"], confirm: "s1" });
  await tools.restoreRecycle({ provider: "baidu", accountId: source, ids: ["k1"], confirm: true });
  // listRecycle 是只读，不写审计（原来那条 purge_recycle 已随假端点一起删掉）
  await tools.listRecycle({ provider: "baidu", accountId: source });
  await tools.uploadLocal({
    provider: "baidu", accountId: source, localPath: uploadPath, targetPath: "/dst/x.mkv", confirm: true,
  });
  tools.deleteSubscription({ id: subId, confirm: true });

  const rows = db.prepare("SELECT actor,action,payload_json,result FROM audit_log ORDER BY id").all();
  assert.equal(rows.length, 15);
  for (const row of rows) {
    assert.equal(row.actor, "pi", `${row.action} records the token label`);
    assert.ok(!row.payload_json.includes("cred-"), `${row.action} does not leak the credential`);
    assert.ok(!row.payload_json.includes("sharepw"), `${row.action} does not leak a password`);
    assert.ok(!row.payload_json.includes("BDUSS"), `${row.action} does not leak a cookie`);
  }
  const actions = new Set(rows.map((row) => row.action));
  for (const action of [
    "update_subscription", "run_subscription_now", "retry_download", "cancel_download",
    "retry_relay", "cancel_relay", "mkdir", "rename", "copy", "remove", "create_share",
    "cancel_share", "restore_recycle", "upload_local", "delete_subscription",
  ]) {
    assert.ok(actions.has(action), `missing audit for ${action}`);
  }
  // run_subscription_now records the run id it started, in the payload: the
  // result column carries an outcome (ok / denied / error), never an id.
  const runAudit = rows.find((row) => row.action === "run_subscription_now");
  assert.match(runAudit.payload_json, /"id":1/);
  assert.match(runAudit.payload_json, /"runId":77/);
  assert.equal(runAudit.result, "ok");

  // A create_subscription row is the seventeenth mutation and also audits.
  tools.createSubscription({
    sourceProvider: "baidu",
    sourceAccountId: source,
    targetProvider: "quark",
    targetAccountId: target,
    name: "show2",
    shareUrl: "u",
    targetDir: "/dst/show2",
    sourceSaveDir: "/relay/show2",
    transferMode: "relay",
  });
  assert.equal(lastAudit(db).action, "create_subscription");
});

test("get_health reports provider health and queue counts", () => {
  const { db, tools, source, target } = env();
  const subId = addSubscription(db, source, target);
  const itemId = items.upsert(db, subId, {
    remoteKey: "k1", path: "/relay/show/k1.mkv", name: "k1.mkv", size: 10, isDir: false,
  }).id;
  downloads.create(db, { itemId, provider: "baidu", accountId: source, remotePath: "/relay/show/k1.mkv" });

  const health = tools.getHealth();
  assert.equal(health.status, "ok");
  assert.equal(health.downloads.queued, 1);
  assert.equal(health.providers.ok, 2);
});

test("read-only tools never expose credentials", () => {
  const { db, tools, source } = env();
  const list = tools.listAccounts();
  assert.equal(list.length, 2);
  for (const account of list) {
    assert.ok(!("credential_enc" in account));
    assert.ok(!JSON.stringify(account).includes("enc-baidu"));
  }
  const one = tools.getAccount({ id: source });
  assert.equal(one.provider, "baidu");
  assert.ok(!JSON.stringify(one).includes("enc-baidu"));

  const provider = tools.getProvider({ provider: "baidu" });
  assert.deepEqual(provider.capabilities, CAPABILITIES);
  assert.equal(provider.available["own.list"], true);
  assert.equal(tools.listProviders().length, 2);
  assert.throws(() => tools.getProvider({ provider: "nope" }), (error) => error.code === "NOT_FOUND");
});

test("preview_subscription marks known keys and reads the adapter's items[]", async () => {
  const db = openDb({ path: join(mkdtempSync(join(tmpdir(), "mcp-preview-")), "hub.db") }).db;
  const account = accounts.create(db, { provider: "baidu", name: "main", credentialEnc: "enc" });
  const sub = subs.create(db, {
    sourceProvider: "baidu", sourceAccountId: account, targetProvider: "baidu", targetAccountId: account,
    name: "sampleShow", shareUrl: "https://pan.baidu.com/s/1abc", targetDir: "/我的转存",
    transferMode: "native", cron: "0 3 * * *",
  });
  db.prepare(`INSERT INTO items(subscription_id,remote_key,source_path,name,size,is_dir,first_seen_at,save_status)
    VALUES(?,?,?,?,?,?,?,?)`).run(sub, "111", "/c/old.pdf", "old.pdf", 10, 0, 1, "saved");

  const calls = [];
  const tools = createTools({
    db,
    actor: "tester",
    registry: {
      can: () => true,
      get: (provider) => ({
        provider,
        async call(method, path, body) {
          calls.push({ method, path, body });
          // The adapter answers a share probe with items[], own listings with entries[].
          return { ok: true, items: [
            { remote_key: "111", path: "/c/old.pdf", name: "old.pdf", size: 10, is_dir: false },
            { remote_key: "222", path: "/c/new.pdf", name: "new.pdf", size: 20, is_dir: false },
            { remote_key: "333", path: "/c/dir", name: "dir", size: 0, is_dir: true },
          ] };
        },
      }),
      list: () => [],
    },
    runner: { run: async () => ({ runId: 0 }) },
    config: { appSecret: SECRET },
    decryptCredential: (blob) => `decoded:${blob}`,
  });

  const preview = await tools.previewSubscription({ subscriptionId: sub });
  assert.equal(preview.total, 2, "directories are not counted as files");
  assert.equal(preview.known, 1);
  assert.equal(preview.new, 1);
  const fresh = preview.entries.find((entry) => entry.remote_key === "222");
  assert.equal(fresh.known, false);
  assert.equal(calls[0].path, "/v1/share/probe");
  assert.equal(calls[0].body.share_url, "https://pan.baidu.com/s/1abc");
  // The preview records what it saw (pending), so 最近更新 and the contents tree
  // are not blank for a subscription that was only previewed.
  const stored = db.prepare("SELECT remote_key, save_status FROM items WHERE subscription_id=? ORDER BY remote_key").all(sub);
  assert.deepEqual(stored.map((row) => row.remote_key), ["111", "222"]);
  assert.equal(stored[1].save_status, "pending");
  const row = db.prepare("SELECT last_checked_at FROM subscriptions WHERE id=?").get(sub);
  assert.ok(row.last_checked_at > 0, "the preview stamps last_checked_at");

  const transfer = await tools.transferShareItems({
    subscriptionId: sub, remoteKeys: ["222"], confirm: "222",
  });
  assert.equal(calls.at(-1).path, "/v1/share/transfer");
  assert.equal(calls.at(-1).body.target_dir, "/我的转存");
  assert.deepEqual(transfer.saved, []);
});

test("enqueue_download writes a manual row per path and audits it", async () => {
  const db = openDb({ path: join(mkdtempSync(join(tmpdir(), "mcp-enqueue-")), "hub.db") }).db;
  const account = accounts.create(db, { provider: "baidu", name: "main", credentialEnc: "enc" });
  const tools = createTools({
    db, actor: "tester", registry: { can: () => true, get: () => null, list: () => [] },
    runner: { run: async () => ({}) }, config: { appSecret: SECRET }, decryptCredential: (x) => x,
  });
  const queued = await tools.enqueueDownload({
    provider: "baidu", accountId: account, paths: ["/a.pdf", "/b.pdf"], confirm: "/a.pdf,/b.pdf",
  });
  assert.equal(queued.queued.length, 2);
  const rows = db.prepare("SELECT * FROM downloads ORDER BY id").all();
  assert.deepEqual(rows.map((row) => row.remote_path), ["/a.pdf", "/b.pdf"]);
  assert.equal(rows[0].item_id, null);
  const audit = db.prepare("SELECT * FROM audit_log WHERE action='enqueue_download'").get();
  assert.ok(audit, "the queue action is audited");
  await assert.rejects(
    () => tools.enqueueDownload({ provider: "baidu", accountId: account, paths: ["/a.pdf"], confirm: "nope" }),
    /confirm must be/,
  );
});
