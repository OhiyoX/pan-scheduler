import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as items from "../../src/db/repositories/items.mjs";
import { createTools } from "../../src/mcp/tools.mjs";
import { asError } from "../../src/mcp/server.mjs";
import { NotFound } from "../../src/util/errors.mjs";

// list_items exists because a run's counters say "saved=1" and nothing more;
// the caller then had to reverse-look the file up in the drive by mtime.
function env() {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "mcp-items-")), "hub.db") });
  const source = accounts.create(db, { provider: "baidu", name: "src", credentialEnc: "enc" });
  const target = accounts.create(db, { provider: "quark", name: "dst", credentialEnc: "enc" });
  const subId = subs.create(db, {
    sourceProvider: "baidu",
    sourceAccountId: source,
    targetProvider: "quark",
    targetAccountId: target,
    name: "sample issue",
    shareUrl: "u",
    targetDir: "/dst",
    transferMode: "native",
    cron: "0 3 * * *",
  });
  const tools = createTools({ db, actor: "pi", registry: null, runner: null });
  return { db, subId, tools };
}

function addItem(db, subId, key, name, overrides = {}) {
  const row = items.upsert(db, subId, {
    remoteKey: key, path: `/share/${name}`, name, size: 1, isDir: false,
  });
  if (overrides.savedPath) items.updateSave(db, row.id, { status: "saved", savedPath: overrides.savedPath });
  if (overrides.saveFailed) items.updateSave(db, row.id, { status: "failed", error: "boom" });
  if (overrides.download) items.setDownload(db, row.id, overrides.download);
  return row.id;
}

test("list_items returns the saved path, which is what a run's counters omit", () => {
  const { db, subId, tools } = env();
  addItem(db, subId, "a", "open.pdf");
  addItem(db, subId, "b", "sample issue2026.12.pdf", {
    savedPath: "/示例资料库/示例资料库/sample issue/Sample issue2026年/sample issue2026.12.pdf",
  });

  const out = tools.listItems({ subscriptionId: subId, filter: "saved", limit: 5 });
  assert.equal(out.total, 1, "the filter narrowed the count, not just the page");
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].name, "sample issue2026.12.pdf");
  assert.equal(
    out.rows[0].saved_path,
    "/示例资料库/示例资料库/sample issue/Sample issue2026年/sample issue2026.12.pdf",
  );
  assert.equal(out.rows[0].path, "/share/sample issue2026.12.pdf", "path stays the share's own path");
  assert.equal(out.rows[0].save_status, "saved");
  assert.equal(out.rows[0].download_state, "disabled");
  assert.ok(Number(out.rows[0].discovered_at) > 0);
  assert.equal("saved_at" in out.rows[0], false, "no saved_at column exists: omit, never invent");
});

test("list_items honours every filter and reports a total per filter", () => {
  const { db, subId, tools } = env();
  addItem(db, subId, "a", "saved.mkv", { savedPath: "/dst/saved.mkv" });
  addItem(db, subId, "b", "pending.mkv");
  addItem(db, subId, "c", "done.mkv", { savedPath: "/dst/done.mkv", download: "done" });
  addItem(db, subId, "d", "failed.mkv", { saveFailed: true });

  const counts = (filter) => {
    const out = tools.listItems({ subscriptionId: subId, filter, limit: 100 });
    return [out.total, out.rows.map((row) => row.name)];
  };
  assert.deepEqual(counts("all"), [4, ["failed.mkv", "done.mkv", "pending.mkv", "saved.mkv"]]);
  assert.deepEqual(counts("discovered"), [4, ["failed.mkv", "done.mkv", "pending.mkv", "saved.mkv"]],
    "discovered is the whole items table");
  assert.deepEqual(counts("saved"), [2, ["done.mkv", "saved.mkv"]]);
  assert.deepEqual(counts("downloaded"), [1, ["done.mkv"]]);
  assert.deepEqual(counts("failed"), [1, ["failed.mkv"]]);
});

test("list_items clamps limit and offset instead of dumping the table", () => {
  const { db, subId, tools } = env();
  for (let index = 0; index < 5; index += 1) {
    addItem(db, subId, `k${index}`, `f${index}.mkv`);
  }

  const page = tools.listItems({ subscriptionId: subId, limit: 2, offset: 1 });
  assert.equal(page.limit, 2);
  assert.equal(page.offset, 1);
  assert.equal(page.rows.length, 2);
  assert.equal(page.total, 5, "total counts every row, not the page");

  const past = tools.listItems({ subscriptionId: subId, limit: 10, offset: 99 });
  assert.deepEqual(past.rows, []);
  assert.equal(past.total, 5);

  assert.equal(tools.listItems({ subscriptionId: subId, limit: 501 }).limit, 500);
  assert.equal(tools.listItems({ subscriptionId: subId, limit: 0 }).limit, 1);
  assert.equal(tools.listItems({ subscriptionId: subId, offset: -5 }).offset, 0);
  assert.equal(tools.listItems({ subscriptionId: subId, limit: "abc" }).limit, 100);
});

test("an unknown subscriptionId is a 404 error result, not an internal error", () => {
  const { tools } = env();
  assert.throws(
    () => tools.listItems({ subscriptionId: 9999 }),
    (error) => error.code === "NOT_FOUND" && error.status === 404,
  );
  // The MCP layer keeps that code: the caller reads NOT_FOUND, not INTERNAL.
  const payload = asError(new NotFound("subscription 9999 not found"));
  assert.equal(payload.isError, true);
  assert.match(payload.content[0].text, /NOT_FOUND/);
});
