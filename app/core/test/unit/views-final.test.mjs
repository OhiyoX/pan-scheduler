import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { filesPage } from "../../src/web/views/files.mjs";
import { searchPage } from "../../src/web/views/search.mjs";
import { feedbackBanner } from "../../src/web/feedback.mjs";
import { openDb } from "../../src/db/index.mjs";
import * as wakeTasksRepo from "../../src/db/repositories/wake-tasks.mjs";
import * as wakersRepo from "../../src/db/repositories/wakers.mjs";
import { createWakeRoutes } from "../../src/web/routes/wake.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cssPath = join(here, "../../src/web/assets/app.css");

const providers = [{ provider: "baidu", displayName: "百度网盘", status: "ok" }];
const accounts = [{ id: 1, provider: "baidu", name: "main", status: "ok" }];
const caps = { upload: true, mkdir: true, rename: true, copy: true, share: true, download: true, remove: true };

test("the highlighted file also marks its phone card", () => {
  const html = filesPage({
    providers, accounts, provider: "baidu", accountId: 1, path: "/",
    entries: [
      { name: "other.mkv", path: "/other.mkv", is_dir: false, size: 10, modified_at: 1_700_000_000_000 },
      { name: "later.mkv", path: "/later.mkv", is_dir: false, size: 20, modified_at: 1_700_000_000_000 },
    ],
    csrf: "c", caps, reasons: {}, highlight: "later.mkv",
  });
  const card = html.match(/<div class="mc file-row[^>]*data-path="\/later\.mkv"[^>]*>/)?.[0] ?? "";
  assert.ok(card, "the hit card exists");
  assert.match(card, /data-hit="1"/, "the card is a [data-hit] target for app.js");
  assert.doesNotMatch(card, /\sid="hl"/, "no duplicate id next to the desktop row");
  const other = html.match(/<div class="mc file-row[^>]*data-path="\/other\.mkv"[^>]*>/)?.[0] ?? "";
  assert.doesNotMatch(other, /data-hit/, "only the named row is marked");
  // One desktop row + one phone card; app.js picks the visible one.
  assert.equal((html.match(/data-hit="1"/g) ?? []).length, 2);
  assert.match(html, /<tr id="hl" data-hit="1"[^>]*data-path="\/later\.mkv"/, "the desktop row keeps its marker");
});

test("an info feedback banner wears the info tone and icon", () => {
  const html = feedbackBanner(new URLSearchParams("done=items.saved"));
  assert.match(html, /class="banner info"/);
  assert.match(html, /role="status"/);
  assert.match(html, /href="#i-info"/, "info icon, not the alert triangle");
  assert.doesNotMatch(html, /href="#i-alert"/);
  const ok = feedbackBanner(new URLSearchParams("done=remove"));
  assert.match(ok, /class="banner"/);
  assert.match(ok, /href="#i-checkc"/);
});

test("the stylesheet styles info banners, relay tabs wrapping and the card flash", () => {
  const css = readFileSync(cssPath, "utf8").replace(/\s+/g, " ");
  assert.match(css, /\.banner\.info\{[^}]*var\(--accent-bg\)/, "info banner has an accent surface");
  assert.match(css, /\.banner\.info \.i\{[^}]*var\(--accent-tx\)/, "info icon uses the accent ink");
  assert.match(css, /\.mc\.hit-flash\{[^}]*animation:row-hit/, "the named card replays the row flash");
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{[^}]*?\.mc\.hit-flash\{[^}]*animation:none/, "reduced motion disables the card flash");
  const wrapRule = css.split("}").find((rule) => rule.includes(`[data-tab-group="dl-state"]`)) ?? "";
  assert.ok(wrapRule.includes(`[data-tab-group="relay-state"]`), "relay-state joins the wrapping tab strips");
  assert.ok(wrapRule.includes("flex-wrap:wrap"), "the rule that names them is the one that wraps");
});

test("the search index defaults to 最近命中 while results keep their own default", () => {
  const hit = {
    path: "/a.mkv", name: "a.mkv", size: 10, isDir: false, mtime: 1_700_000_000_000,
    keyword: "a", last_seen_at: 1_700_100_000_000, recorded: false,
  };
  const base = {
    tab: "search", q: "a", provider: "baidu", accountId: "1", providers, accounts, csrf: "c",
    caps, reasons: {}, page: 1, pageCount: 1, hitsTotal: 1, stats: {},
  };
  const results = searchPage({ ...base, result: { keyword: "a", total: 1, truncated: false, hits: [hit] } });
  assert.match(results, /data-sort-default="3:desc"/, "结果表 still defaults to 3:desc");
  const index = searchPage({ ...base, tab: "index", q: "", result: null, index: { rows: [hit], total: 1 } });
  assert.match(index, /data-sort-default="6:desc"/, "索引表 defaults to 最新命中 (第 6 列)");
  assert.doesNotMatch(index, /data-sort-default="5:desc"/);
});

test("/wake renders valid structure: ids, buttons, drawer targets, no dead data-act", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "views-final-wake-"));
  const opened = openDb({ path: join(dir, "hub.db") });
  t.after(() => {
    opened.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const db = opened.db;
  const taskId = wakeTasksRepo.create(db, { name: "每日汇总", minItems: 2, subscriptionIds: [1] });
  const wakerId = wakersRepo.create(db, {
    name: "主目标", kind: "intercom", url: "https://example.test/hook", target: "pc", taskId,
  });
  wakersRepo.create(db, { name: "独立目标", kind: "generic", url: "http://127.0.0.1:9/x" });
  wakersRepo.recordDelivery(db, {
    wakerId, batchId: "batch-1", status: "sent", httpStatus: 200, durationMs: 42,
  });

  const route = createWakeRoutes().find((r) => r.method === "GET" && r.match("/wake"));
  let html = "";
  const res = {
    writeHead() {},
    end(chunk) { html += String(chunk ?? ""); },
    setHeader() {},
  };
  await route.handler({
    res, db, config: {}, csrf: "csrf-token",
    url: new URL("http://hub.invalid/wake"),
    session: { username: "admin" },
  });
  assert.ok(html.length > 1000, "wake page rendered");

  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids.filter((id, index) => ids.indexOf(id) !== index), [], "no duplicate ids");
  for (const m of html.matchAll(/<form[\s\S]*?<\/form>/g)) {
    for (const b of m[0].matchAll(/<button(?![^>]*\stype=)[^>]*>/g)) {
      assert.fail(`button without type inside a form: ${b[0].slice(0, 80)}`);
    }
  }
  for (const m of html.matchAll(/data-drawer-open="([^"]+)"/g)) {
    assert.match(html, new RegExp(`<template data-drawer="${m[1]}">`), `drawer template ${m[1]}`);
  }
  for (const m of html.matchAll(/data-(open-drawer|menu-for)="([^"]+)"/g)) {
    const attr = m[1] === "open-drawer" ? "data-drawer" : "data-menu";
    assert.match(html, new RegExp(`<template ${attr}="${m[2]}">`), `template for ${m[2]}`);
  }
  for (const m of html.matchAll(/data-act="([^"]+)"/g)) {
    assert.ok(["theme", "kbd", "dclose", "mcancel", "mok", "pwtoggle"].includes(m[1]), `data-act=${m[1]} has a handler`);
  }
  // Every wake form carries the CSRF field.
  for (const m of html.matchAll(/<form[\s\S]*?<\/form>/g)) {
    if (!/action="\/wake(\/tasks)?(\/\d+)?"/.test(m[0])) continue;
    assert.match(m[0], /name="csrf"/, "wake form carries csrf");
  }
});
